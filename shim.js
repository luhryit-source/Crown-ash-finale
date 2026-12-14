/* Crown & Ash online bridge: email/password login, per-account saves on the server,
   and the db / user / room services the game expects, backed by this server. */
(function () {
  'use strict';
  var q = new URLSearchParams(location.search), SAVEKEY = 'crown-ash-3d', TK = 'ca-token';
  var BASE = (q.get('server') || localStorage.getItem('ca-server') || '').replace(/\/$/, '');
  if (q.get('server')) try { localStorage.setItem('ca-server', BASE); } catch (e) {}
  var token = localStorage.getItem(TK) || '', uid = null;
  var _set = Storage.prototype.setItem, _rm = Storage.prototype.removeItem;

  function api(method, url, body, keep) {
    var h = { 'Content-Type': 'application/json' }; if (token) h.Authorization = 'Bearer ' + token;
    return fetch(BASE + url, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined, keepalive: !!keep })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); });
  }
  function startGame() {
    var src = document.getElementById('game-src'); if (!src) return;
    var s = document.createElement('script'); s.textContent = src.textContent; document.body.appendChild(s);
  }

  /* ---- login screen ---- */
  function loginUI() {
    return new Promise(function (done) {
      var o = document.createElement('div'); o.style.cssText = 'position:fixed;inset:0;z-index:999;background:#1b1512;color:#f3e5c8;display:flex;align-items:center;justify-content:center;font-family:Georgia,serif;padding:18px';
      o.innerHTML = '<form style="width:min(340px,92vw);display:flex;flex-direction:column;gap:10px;text-align:center"><h2 style="margin:0;color:#f2cf82">Crown &amp; Ash</h2><div id="lm" style="font-size:13px;opacity:.85">Log in to enter the realm</div>' +
        '<input id="le" type="email" autocomplete="email" placeholder="Email" style="padding:12px;font-size:16px;border-radius:10px;border:1px solid #8a6a45;background:#2a211c;color:#fff">' +
        '<input id="lp" type="password" autocomplete="current-password" placeholder="Password (8+ characters)" style="padding:12px;font-size:16px;border-radius:10px;border:1px solid #8a6a45;background:#2a211c;color:#fff">' +
        '<div id="lerr" style="color:#e07b6a;font-size:13px;min-height:16px"></div>' +
        '<button id="lgo" type="submit" style="padding:12px;font-size:15px;border-radius:10px;border:2px solid #f2cf82;background:#e0742f;color:#26140a;font-weight:700">Log in</button>' +
        '<button id="lsw" type="button" style="padding:8px;font-size:13px;border:0;background:none;color:#f2cf82;text-decoration:underline">New here? Create an account</button></form>';
      document.body.appendChild(o);
      var mode = 'login', $ = function (id) { return o.querySelector('#' + id); };
      function paint() { $('lgo').textContent = mode === 'login' ? 'Log in' : 'Create account'; $('lsw').textContent = mode === 'login' ? 'New here? Create an account' : 'Have an account? Log in'; $('lm').textContent = mode === 'login' ? 'Log in to enter the realm' : 'Create your account'; $('lp').autocomplete = mode === 'login' ? 'current-password' : 'new-password'; $('lerr').textContent = ''; }
      $('lsw').onclick = function () { mode = mode === 'login' ? 'register' : 'login'; paint(); };
      o.querySelector('form').onsubmit = function (e) {
        e.preventDefault(); var b = $('lgo'); b.disabled = true; $('lerr').textContent = '';
        api('POST', mode === 'login' ? '/api/login' : '/api/register', { email: $('le').value, password: $('lp').value }).then(function (r) {
          b.disabled = false;
          if (!r.ok) { $('lerr').textContent = (r.j && r.j.error) || 'Something went wrong. Try again.'; return; }
          token = r.j.token; uid = r.j.uid; try { localStorage.setItem(TK, token); } catch (x) {} o.remove(); done();
        }).catch(function () { b.disabled = false; $('lerr').textContent = 'Cannot reach the server.'; });
      };
    });
  }

  /* ---- server-side saves: the game keeps using localStorage, we mirror it to the account ---- */
  var tmr = null, pending = null;
  function flush(keep) { if (pending == null) return; var d = pending; pending = null;
    api('PUT', '/api/save', { data: d }, keep).catch(function () { // connection dropped: keep the save and try again shortly
      if (pending == null) pending = d; clearTimeout(tmr); tmr = setTimeout(function () { flush(false); }, 8000); }); }
  function hookSaves() {
    Storage.prototype.setItem = function (k, v) { _set.call(this, k, v); if (this === localStorage && k === SAVEKEY) { pending = v; clearTimeout(tmr); tmr = setTimeout(function () { flush(false); }, 3000); } };
    Storage.prototype.removeItem = function (k) { _rm.call(this, k); if (this === localStorage && k === SAVEKEY) { pending = null; clearTimeout(tmr); api('DELETE', '/api/save', null, true); } };
    addEventListener('pagehide', function () { if (pending != null && pending.length < 60000) flush(true); });
    document.addEventListener('visibilitychange', function () { if (document.hidden) flush(false); });
  }
  function addLogout() {
    var m = document.getElementById('menu'); if (!m) return; var b = document.createElement('button'); b.textContent = 'Log out';
    b.onclick = function () { var d = pending; pending = null; clearTimeout(tmr); (d != null ? api('PUT', '/api/save', { data: d }) : Promise.resolve()).then(function () { _rm.call(localStorage, SAVEKEY); _rm.call(localStorage, TK); location.reload(); }); };
    m.appendChild(b);
  }

  /* ---- the db / user / room services (replaces the Claude artifact runtime) ---- */
  var ws = null, wsP = null, rid = 0, pend = {}, subs = {}, last = {}, netH = [], walletH = [], lastWallet = null, readyRes = null;
  function conn() {
    if (wsP) return wsP;
    wsP = new Promise(function (res, rej) {
      var u = (BASE || location.origin).replace(/^http/, 'ws') + '/live?token=' + encodeURIComponent(token), s = new WebSocket(u), opened = false; ws = s;
      s.onopen = function () { opened = true; s.send(JSON.stringify({ op: 'hello', nid: 'u' + uid })); for (var c in subs) s.send(JSON.stringify({ op: 'sub', coll: c })); res(s); };
      s.onmessage = function (e) {
        var m; try { m = JSON.parse(e.data); } catch (x) { return; }
        if (m.op === 'res') { var p = pend[m.rid]; if (p) { delete pend[m.rid]; m.ok ? p.res(m) : p.rej(new Error(m.err || 'failed')); } }
        else if (m.op === 'snap') { last[m.coll] = m; (subs[m.coll] || []).forEach(function (f) { f(mkSnap(m)); }); }
        else if (m.op === 'net') netH.forEach(function (f) { f({ data: m.data }); });
        else if (m.op === 'wallet') { lastWallet = m; if (readyRes) { readyRes(m); readyRes = null; } walletH.forEach(function (f) { try { f(m); } catch (x) {} }); }
      };
      s.onclose = function () {
        wsP = null; ws = null; if (!opened) rej(new Error('offline'));
        for (var k in pend) { pend[k].rej(new Error('offline')); } pend = {};
        setTimeout(function () { if (Object.keys(subs).length || netH.length) conn().catch(function () {}); }, 2500);
      };
    });
    return wsP;
  }
  function mkSnap(m) { return { docs: m.docs.map(function (d) { return { id: d.id, data: function () { return d.data; } }; }) }; }
  function req(o) {
    return conn().then(function (s) {
      return new Promise(function (res, rej) { var id = ++rid; o.rid = id; pend[id] = { res: res, rej: rej }; s.send(JSON.stringify(o)); setTimeout(function () { if (pend[id]) { delete pend[id]; rej(new Error('timeout')); } }, 10000); });
    });
  }
  var DB = {
    doc: function (p) { return {
      get: function () { return req({ op: 'get', path: p }).then(function (r) { return { exists: !!r.exists, data: function () { return r.data; } }; }); },
      set: function (v) { return req({ op: 'set', path: p, data: v }); },
      update: function (v) { return req({ op: 'upd', path: p, data: v }); },
      delete: function () { return req({ op: 'del', path: p }); },
      acquire: function (o) { return req({ op: 'acq', path: p, ttl: o && o.ttlMs, data: o && o.data }).then(function (r) { return { acquired: !!r.acquired }; }); } }; },
    collection: function (c) { return { onSnapshot: function (cb) {
      var first = !subs[c]; (subs[c] = subs[c] || []).push(cb); if (last[c]) cb(mkSnap(last[c]));
      if (first) conn().then(function (s) { s.send(JSON.stringify({ op: 'sub', coll: c })); }).catch(function () {});
      return function () { subs[c] = (subs[c] || []).filter(function (f) { return f !== cb; }); }; } }; }
  };
  // the economy service: coin lives on the server; the game can only ask for changes and listen for the balance
  var ECO = { ready: new Promise(function (r) { readyRes = r; }),
    call: function (act, d) { var o = { op: 'eco', act: act }; for (var k in (d || {})) o[k] = d[k]; return req(o); },
    onWallet: function (f) { walletH.push(f); if (lastWallet) f(lastWallet); conn().catch(function () {}); } };
  var ROOM = { emit: function (t, d) { conn().then(function (s) { s.send(JSON.stringify({ op: 'net', data: d })); }).catch(function () {}); },
    on: function (t, f) { netH.push(f); conn().catch(function () {}); } };
  function installClaude() {
    window.claude = { use: function (n) {
      if (n === 'user') return Promise.resolve({ id: function () { return Promise.resolve(uid); } });
      if (n === 'db') return Promise.resolve(DB);
      if (n === 'room') return Promise.resolve(ROOM);
      if (n === 'eco') return Promise.resolve(ECO);
      return Promise.resolve(null); } };
  }

  /* ---- boot ---- */
  function boot() {
    var t0 = Date.now();
    api('GET', '/api/health').then(function (h) { if (h && h.j && h.j.now) { var off = h.j.now + (Date.now() - t0) / 2 - Date.now(); window.CA_NOW = function () { return Date.now() + off; }; } return h && h.j && h.j.app === 'crown-ash'; }, function () { return false; }).then(function (online) {
      if (!online) { startGame(); return; } // no server here: the game runs solo on this device
      var chain = token ? api('GET', '/api/me').then(function (r) { if (r.ok) uid = r.j.uid; else { token = ''; try { _rm.call(localStorage, TK); } catch (e) {} } }) : Promise.resolve();
      chain.then(function () { return uid ? null : loginUI(); }).then(function () { return api('GET', '/api/save'); }).then(function (sv) {
        try { if (sv.ok && sv.j && sv.j.data) _set.call(localStorage, SAVEKEY, sv.j.data); else _rm.call(localStorage, SAVEKEY); _set.call(localStorage, 'ca-id', 'u' + uid); } catch (e) {}
        hookSaves(); installClaude(); addLogout(); startGame();
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
