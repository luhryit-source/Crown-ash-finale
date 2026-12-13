'use strict';
// Crown & Ash server: static files, email/password accounts, per-account saves,
// a small realtime document store (members, kingdoms, stalls, votes, crowns) and a world chat/presence relay.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), { promisify } = require('util');
const { WebSocketServer } = require('ws');
const scrypt = promisify(crypto.scrypt);

const PORT = +process.env.PORT || 3000, ROOT = path.join(__dirname, 'public'), CORS = process.env.CORS_ORIGIN || '';
let SECRET = process.env.AUTH_SECRET;
if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); console.warn('WARNING: AUTH_SECRET is not set. Everyone is logged out on every restart. Set it in your environment.'); }

/* ---------- storage: everything lives in memory and is written through to Postgres (or a JSON file locally) ---------- */
const users = new Map(), byId = new Map(), docs = new Map(), saves = new Map();
let store;
async function openStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg'), url = process.env.DATABASE_URL;
    const local = /localhost|127\.0\.0\.1|railway\.internal/.test(url) || process.env.PGSSL === 'disable';
    const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } });
    await pool.query('create table if not exists users(id text primary key, email text unique not null, pass text not null, created bigint not null)');
    await pool.query('create table if not exists docs(path text primary key, data jsonb not null)');
    await pool.query('create table if not exists saves(uid text primary key, data text not null, updated bigint not null)');
    for (const r of (await pool.query('select * from users')).rows) { const u = { id: r.id, email: r.email, pass: r.pass, created: +r.created }; users.set(u.email, u); byId.set(u.id, u); }
    for (const r of (await pool.query('select * from docs')).rows) docs.set(r.path, r.data);
    for (const r of (await pool.query('select * from saves')).rows) saves.set(r.uid, { data: r.data, updated: +r.updated });
    const q = (sql, a) => pool.query(sql, a).catch(e => console.error('db error:', e.message));
    console.log('Storage: Postgres');
    return {
      putUser: u => q('insert into users(id,email,pass,created) values($1,$2,$3,$4)', [u.id, u.email, u.pass, u.created]),
      putDoc: (p, d) => q('insert into docs(path,data) values($1,$2) on conflict(path) do update set data=$2', [p, JSON.stringify(d)]),
      delDoc: p => q('delete from docs where path=$1', [p]),
      putSave: (id, d, t) => q('insert into saves(uid,data,updated) values($1,$2,$3) on conflict(uid) do update set data=$2, updated=$3', [id, d, t]),
      delSave: id => q('delete from saves where uid=$1', [id]), flush: async () => { await pool.end().catch(() => {}); }
    };
  }
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data'), file = path.join(dir, 'db.json');
  fs.mkdirSync(dir, { recursive: true });
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const u of o.users || []) { users.set(u.email, u); byId.set(u.id, u); }
    for (const [k, v] of Object.entries(o.docs || {})) docs.set(k, v);
    for (const [k, v] of Object.entries(o.saves || {})) saves.set(k, v);
  } catch (e) { /* first run */ }
  let t = null;
  const write = () => { t = null; const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ users: [...users.values()], docs: Object.fromEntries(docs), saves: Object.fromEntries(saves) })); fs.renameSync(tmp, file); };
  const later = () => { if (!t) t = setTimeout(write, 500); };
  console.log('Storage: JSON file ' + file + ' (set DATABASE_URL to use Postgres)');
  return { putUser: later, putDoc: later, delDoc: later, putSave: later, delSave: later, flush: async () => { if (t) { clearTimeout(t); write(); } } };
}

/* ---------- accounts ---------- */
const sign = uid => { const p = Buffer.from(JSON.stringify({ u: uid, e: Date.now() + 30 * 864e5 })).toString('base64url'); return p + '.' + crypto.createHmac('sha256', SECRET).update(p).digest('base64url'); };
function verify(tok) {
  if (typeof tok !== 'string') return null; const [p, s] = tok.split('.'); if (!p || !s) return null;
  const x = crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
  if (x.length !== s.length || !crypto.timingSafeEqual(Buffer.from(x), Buffer.from(s))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.e > Date.now() && byId.has(o.u) ? o.u : null; } catch (e) { return null; }
}
const hashPw = async pw => { const salt = crypto.randomBytes(16); return salt.toString('hex') + ':' + (await scrypt(pw, salt, 64)).toString('hex'); };
const checkPw = async (pw, st) => { const [s, h] = st.split(':'), x = await scrypt(pw, Buffer.from(s, 'hex'), 64); return crypto.timingSafeEqual(x, Buffer.from(h, 'hex')); };
const DUMMY = hashPw('dummy-password');
const tries = new Map();
function limited(ip) { const now = Date.now(), a = (tries.get(ip) || []).filter(t => now - t < 600000); a.push(now); tries.set(ip, a); return a.length > 20; }
const fails = new Map(); // email -> recent failed logins
const lockedOut = email => { const now = Date.now(), a = (fails.get(email) || []).filter(t => now - t < 600000); fails.set(email, a); return a.length >= 10; };
const noteFail = email => { const a = fails.get(email) || []; a.push(Date.now()); fails.set(email, a); };
setInterval(() => { const now = Date.now(); for (const [k, a] of tries) if (!a.some(t => now - t < 600000)) tries.delete(k); for (const [k, a] of fails) if (!a.some(t => now - t < 600000)) fails.delete(k); }, 600000).unref();

/* ---------- realtime document store ---------- */
// Server-authoritative rules. Clients never write who is king: the server decides claims, vote validity,
// the tally, and the hand-over of the crown. Everything a client may write is validated field by field.
const COLLS = new Set(['members', 'kingdoms', 'stalls', 'votes', 'crowns']);
const SEATS = new Set(['crownspire', 'ironhold', 'valenreach', 'ashford', 'oakhaven', 'blackfen']);
const FACS = new Set(['guard', 'merchants', 'farmers', 'healers', 'inn']);
const OVR = +process.env.VOTE_MS_OVERRIDE || 0; // tests only
const VOTE_MS = OVR ? { election: OVR, challenge: OVR } : { election: 240000, challenge: 150000 };
const VOTE_GAP = OVR ? 0 : 600000, CLAIM_TTL = 120000, CROWN_TTL = 2592000000;
const parsePath = p => { const m = /^([a-z]+)\/([A-Za-z0-9_-]{1,80})$/.exec(p || ''); return m && COLLS.has(m[1]) ? { coll: m[1], id: m[2] } : null; };
const bad = msg => { throw new Error(msg || 'denied'); };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
const int = (x, lo, hi) => Number.isInteger(x) && x >= lo && x <= hi;
const subsOf = new Map(); let dirty = new Set(), flushT = null;
function snap(coll) { const out = []; for (const [p, d] of docs) if (p.startsWith(coll + '/')) out.push({ id: p.slice(coll.length + 1), data: d }); return JSON.stringify({ op: 'snap', coll, docs: out }); }
function touch(coll) { dirty.add(coll); if (flushT) return; flushT = setTimeout(() => { flushT = null; const d = dirty; dirty = new Set(); for (const c of d) { const m = snap(c); for (const ws of wss.clients) if (ws.subs && ws.subs.has(c) && ws.readyState === 1) ws.send(m); } }, 80); }
function putDoc(p, d) { docs.set(p, d); store.putDoc(p, d); touch(p.split('/')[0]); }
function dropDoc(p) { if (docs.delete(p)) { store.delDoc(p); touch(p.split('/')[0]); } }
const memberOf = id => docs.get('members/' + id) || null;
const kingOf = seat => { const k = docs.get('kingdoms/' + seat); return (k && k.king) || null; };
const pendingOf = p => { // null, or a normalised {type, faction}
  if (p == null) return null;
  if (typeof p !== 'object' || (p.type !== 'faction' && p.type !== 'chief')) bad();
  if (p.faction != null && !FACS.has(p.faction)) bad();
  return { type: p.type, faction: p.faction == null ? null : p.faction };
};
// a voter counts only if they belonged to the kingdom before the vote opened (blocks sign-ups made to swing a vote)
const eligible = (id, seat, v) => { const m = memberOf(id); return !!m && m.kingdom === seat && (m.joined === undefined || m.joined < (v.start || Infinity)); };
function candidates(seat, kd, v, extra) {
  const king = kd.king, pre = 'votes/' + seat + '_';
  if (v.kind === 'challenge') { const m = memberOf(v.by); return m && m.kingdom === seat && v.by !== king ? [king, v.by] : [king]; }
  const st = [];
  for (const [p, b] of docs) if (p.startsWith(pre) && b.round === v.ends && b.stand) { const voter = p.slice(pre.length); if (voter !== king && eligible(voter, seat, v)) st.push({ voter, at: b.at || 0 }); }
  if (extra && extra !== king && !st.some(s => s.voter === extra)) st.push({ voter: extra, at: Date.now() });
  st.sort((a, b) => a.at - b.at || (a.voter < b.voter ? -1 : 1));
  return [king, ...st.map(s => s.voter)];
}


/* ---------- economy: server-held wallets, kingdom treasuries, daily rent / tax / wages ---------- */
// Coin lives only here. A client can ask for a change, never set a balance. Wallets are stored as docs under
// "wallets/<uid>" but are not in COLLS, so they are never sent to other players and cannot be written through /live docs.
const DAY_MS = +process.env.DAY_MS_OVERRIDE || 90000;            // one game day (tests shrink it)
const WAGE = { guard: 7, merchants: 8, farmers: 5, healers: 6, inn: 6, none: 3 }, CHIEF_BONUS = 4, RENT = 2;
const TAX = [0.10, 0.20, 0.35], WAGEX = [0.5, 1, 1.5];            // realm tax on wages (low/normal/high), wage policy
const ESTATE_BASE = 6, ESTATE_PER = 2, ESTATE_MAX = 12;           // crown lands: a small steady income, scaled by active subjects
const FED_MAX = 4 * DAY_MS, FED_MEAL = Math.round(1.6 * DAY_MS), MEAL_COST = 3, COOK_COST = 10, COOK_N = 5, START_COIN = 40;
const BUCKET_MAX = 600, BUCKET_RATE = 0.0005;                      // coin per ms the single-player activities may pay in total
// reason -> [largest single payout, minimum gap in ms]; the client reports an activity, the server only allows plausible amounts
const EARN = { capture: [60, 5000], relic: [120, 15000], errand: [90, 3000], loot: [100, 3000], wraith: [300, 5000], ally: [60, 3000], bounty: [40, 2000],
  ransom: [200, 3000], damages: [40, 3000], daily: [320, 6 * 3600e3], decree: [200, 3000], trade: [64, 20000], refund: [200, 300],
  market: [600, 400], caravan: [600, 20000] }; // goods sold at a castle market / a personal caravan returning (both still drawn from the shared allowance)
const SPEND = new Set(['build', 'troops', 'horse', 'fare', 'heal', 'fine', 'loss', 'goods', 'wagon']);
const wdirty = new Set(), seen = new Map();
const wkey = uid => 'wallets/' + uid;
function wallet(uid) {
  let w = docs.get(wkey(uid));
  if (!w) {
    let c = START_COIN; const sv = saves.get(uid); // carry a sane amount over from an old local save, never more than 250
    if (sv) try { const o = JSON.parse(sv.data); if (Number.isFinite(o.coin)) c = Math.max(START_COIN, Math.min(250, Math.floor(o.coin))); } catch (e) {}
    w = { coin: c, fed: Date.now() + 3 * DAY_MS, b: BUCKET_MAX, bt: Date.now(), g: {}, last: null, kb: false };
    docs.set(wkey(uid), w); wdirty.add(uid);
  }
  return w;
}
const walletMsg = uid => { const w = wallet(uid); return { op: 'wallet', coin: w.coin, fed: w.fed, fedMax: FED_MAX, dayMs: DAY_MS, last: w.last, now: Date.now() }; };
function pushWallet(uid) { const m = JSON.stringify(walletMsg(uid)); for (const ws of wss.clients) if (ws.uid === uid && ws.readyState === 1) ws.send(m); }
function flushWallets() { for (const uid of wdirty) { const w = docs.get(wkey(uid)); if (w) store.putDoc(wkey(uid), w); } wdirty.clear(); }
const credit = (uid, n) => { const w = wallet(uid); w.coin += n; wdirty.add(uid); };
function debit(uid, n) { const w = wallet(uid); if (!(w.coin >= n)) return false; w.coin -= n; wdirty.add(uid); return true; }
function treasuryAdd(seat, n) { const kd = docs.get('kingdoms/' + seat); if (!kd || !kd.king) return false; putDoc('kingdoms/' + seat, Object.assign({}, kd, { treasury: Math.max(0, (kd.treasury || 0) + n) })); return true; }
const isActive = (uid, now) => { for (const ws of wss.clients) if (ws.uid === uid && ws.readyState === 1) return true; return now - (seen.get(uid) || 0) < 300000; };

function econTick() { // one game day: rent and estate in, wages out, tax in; then everyone is told what happened
  const now = Date.now(), touched = new Set();
  for (const seat of SEATS) {
    const kd = docs.get('kingdoms/' + seat); if (!kd || !kd.king) continue;
    const ppl = [];
    for (const [p, m] of docs) if (p.startsWith('members/') && m.kingdom === seat && isActive(p.slice(8), now)) ppl.push({ id: p.slice(8), m });
    ppl.sort((a, b) => (a.m.joined || 0) - (b.m.joined || 0) || (a.id < b.id ? -1 : 1));
    const cit = ppl.filter(x => x.m.role !== 'king' && x.id !== kd.king), day = (kd.day || 0) + 1;
    const fx = kd.warFx && kd.warFx.until > now ? kd.warFx.kind : null, atWar = !!(battle && battle.sides[seat]); // war changes daily life
    const rate = TAX[kd.taxLevel ?? 1], wx = WAGEX[kd.wageLevel ?? 1] * (atWar ? 0.8 : 1) * (fx === 'lost' ? 0.6 : fx === 'won' ? 1.25 : 1), rentOn = fx !== 'won';
    let t = kd.treasury || 0, estate = Math.round((ESTATE_BASE + ESTATE_PER * Math.min(ESTATE_MAX, ppl.length)) * (atWar ? 0.5 : 1) * (fx === 'lost' ? 0.5 : fx === 'won' ? 1.5 : 1)), rents = 0, taxes = 0, paid = 0, due = 0;
    t += estate;
    const slip = new Map();
    for (const c of cit) { // 1. rent, paid from the citizen's own purse
      const w = wallet(c.id), r = Math.min(rentOn ? RENT : 0, w.coin); w.coin -= r; wdirty.add(c.id); t += r; rents += r;
      const base = (WAGE[c.m.faction] || WAGE.none) + (c.m.chief ? CHIEF_BONUS : 0), fed = w.fed > now, gross = Math.max(1, Math.round(base * wx)), owed = fed ? gross : Math.ceil(gross / 2);
      slip.set(c.id, { day, due: owed, wage: 0, rent: r, tax: 0, hungry: !fed, short: false });
    }
    for (const c of cit) { // 2. wages out of the treasury, in order of joining; when it runs dry the rest go unpaid
      const s = slip.get(c.id), pay = Math.min(s.due, t); t -= pay; s.wage = pay; s.short = pay < s.due; paid += pay; due += s.due; credit(c.id, pay);
    }
    for (const c of cit) { // 3. realm tax on the wage actually received
      const s = slip.get(c.id), w = wallet(c.id), x = Math.min(Math.round(s.wage * rate), w.coin); w.coin -= x; wdirty.add(c.id); t += x; taxes += x; s.tax = x; w.last = s; touched.add(c.id);
    }
    putDoc('kingdoms/' + seat, Object.assign({}, kd, { treasury: t, day, lastTick: now, report: { day, estate, rents, taxes, paid, due, n: cit.length, dayMs: DAY_MS } }));
  }
  for (const uid of touched) pushWallet(uid);
}

/* ---------- the Battleground: kings march their armies onto the field; the result changes daily life in their kingdoms ---------- */
const BG = { x0: -240, x1: -20, z0: -215, z1: -45 };            // must match the field in the game
const BATTLE_FEE = 15, MUSTER_MS = Math.round(1.3 * DAY_MS), FIGHT_MS = Math.max(4000, Math.round(0.4 * DAY_MS)), WAR_FX_MS = 3 * DAY_MS, BATTLE_GAP = DAY_MS;
let battle = null;
const bcast = o => { const s = JSON.stringify({ op: 'net', data: o }); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };
const wsOf = uid => { for (const c of wss.clients) if (c.uid === uid && c.readyState === 1) return c; return null; };
const inField = p => !!p && Date.now() - p.t < 8000 && p.x >= BG.x0 && p.x <= BG.x1 && p.z >= BG.z0 && p.z <= BG.z1;
const kName = s => (docs.get('kingdoms/' + s) || {}).kingName || 'King';
const battleMsg = () => battle && { t: 'battle', k: battle.state, sides: Object.keys(battle.sides).map(s => ({ s, king: kName(s), n: battle.sides[s].n })), ends: battle.state === 'muster' ? battle.musterEnds : battle.fightEnds, now: Date.now() };
function battleEnter(uid, seat, kd, create) {
  const ws = wsOf(uid), p = ws && ws.pos, now = Date.now();
  if (!inField(p)) bad('Lead your army onto the Battleground first.');
  if (!(p.a >= 1)) bad('You need an army to fight.');
  if ((kd.treasury || 0) < BATTLE_FEE) bad('The treasury cannot pay the ' + BATTLE_FEE + ' coin muster fee.');
  if (now - (kd.lastBattle || 0) < BATTLE_GAP) bad('Your kingdom is still recovering from its last battle.');
  if (create) { if (battle) bad('A battle is already under way.'); battle = { state: 'muster', sides: {}, musterEnds: now + MUSTER_MS }; }
  else { if (!battle || battle.state !== 'muster') bad('There is no battle to join.'); if (battle.sides[seat]) bad('You have already joined.'); }
  treasuryAdd(seat, -BATTLE_FEE); battle.sides[seat] = { uid, n: Math.min(36, p.a) };
  bcast(battleMsg());
}
function battleTick() {
  if (!battle) return; const now = Date.now();
  if (battle.state === 'muster' && now >= battle.musterEnds) {
    for (const s of Object.keys(battle.sides)) { const sd = battle.sides[s], p = (wsOf(sd.uid) || {}).pos; if (!inField(p) || !(p.a >= 1) || kingOf(s) !== sd.uid) delete battle.sides[s]; else sd.n = Math.min(36, p.a); }
    const seats = Object.keys(battle.sides);
    if (seats.length < 2) { bcast({ t: 'battle', k: 'cancel', text: 'No rival king answered the call in time. The field falls quiet.' }); battle = null; return; }
    let best = null, bp = -1;
    for (const s of seats) { const sd = battle.sides[s]; let levy = 0; for (const [pp, m] of docs) if (pp.startsWith('members/') && m.kingdom === s && m.role !== 'king' && isActive(pp.slice(8), now)) levy++;
      sd.power = sd.n * (8 + Math.random() * 4) + Math.min(12, levy) * 2; if (sd.power > bp) { bp = sd.power; best = s; } }
    battle.winner = best; battle.state = 'fight'; battle.fightEnds = now + FIGHT_MS; bcast(battleMsg()); return;
  }
  if (battle.state === 'fight' && now >= battle.fightEnds) resolveBattle();
}
function resolveBattle() { // the winner takes spoils from the losers' treasuries and purses; both realms live with the result for 3 game days
  const now = Date.now(), b = battle; battle = null; const win = b.winner, seats = Object.keys(b.sides), cas = {}; let spoils = 0;
  for (const s of seats) {
    const kd = docs.get('kingdoms/' + s); cas[s] = s === win ? 0.25 : 0.7; if (!kd || s === win) continue;
    const take = Math.min(250, Math.floor((kd.treasury || 0) * 0.3)); spoils += take;
    for (const [pp, m] of docs) if (pp.startsWith('members/') && m.kingdom === s && m.role !== 'king' && isActive(pp.slice(8), now)) { // looters take a little from every citizen and the larder runs low
      const id = pp.slice(8), w = wallet(id), x = Math.min(6, w.coin); w.coin -= x; spoils += x; w.fed = Math.max(now, w.fed - Math.round(DAY_MS / 2)); wdirty.add(id); pushWallet(id); }
    putDoc('kingdoms/' + s, Object.assign({}, docs.get('kingdoms/' + s), { treasury: Math.max(0, (kd.treasury || 0) - take), lastBattle: now, warFx: { kind: 'lost', until: now + WAR_FX_MS } }));
  }
  const wk = docs.get('kingdoms/' + win);
  if (wk) putDoc('kingdoms/' + win, Object.assign({}, wk, { treasury: (wk.treasury || 0) + spoils, lastBattle: now, warFx: { kind: 'won', until: now + WAR_FX_MS } }));
  bcast({ t: 'battle', k: 'end', winner: win, sides: seats.map(s => ({ s, king: kName(s), n: b.sides[s].n, cas: cas[s] })), spoils });
}

function ecoOp(uid, m) {
  const now = Date.now(), w = wallet(uid), me = memberOf(uid), act = m.act, amt = Number.isInteger(m.amt) ? m.amt : 0;
  if (act === 'wallet') return {};
  if (act === 'earn') { // a reported activity reward: capped per payout, spaced out, and limited by one shared allowance
    const r = EARN[m.reason]; if (!r || !int(amt, 1, r[0])) bad('refused');
    if (now - (w.g[m.reason] || 0) < r[1]) bad('too soon');
    w.b = Math.min(BUCKET_MAX, w.b + (now - w.bt) * BUCKET_RATE); w.bt = now; if (w.b < amt) bad('slow down');
    w.b -= amt; w.g[m.reason] = now; w.coin += amt; wdirty.add(uid); return {};
  }
  if (act === 'spend') { if (!SPEND.has(m.reason) || !int(amt, 1, 1000)) bad('refused'); const take = Math.min(amt, w.coin); w.coin -= take; wdirty.add(uid); return { short: take < amt }; }
  if (!me) bad('Join a kingdom first.');
  const seat = me.kingdom, king = kingOf(seat) === uid;
  if (act === 'meal') { if (!debit(uid, MEAL_COST)) bad('Not enough coin.'); treasuryAdd(seat, MEAL_COST); w.fed = Math.min(now + FED_MAX, Math.max(w.fed, now) + FED_MEAL); return {}; }
  if (act === 'buy') { // a meal from another citizen's stall: the buyer pays the seller, the market takes a small cut for the crown
    const sid = String(m.seller || ''), st = docs.get('stalls/' + sid);
    if (!st || sid === uid || st.kingdom !== seat) bad('No such stall.');
    if (!(st.stock >= 1)) bad('Sold out.'); if (!debit(uid, st.price)) bad('Not enough coin.');
    const cut = st.price >= 4 ? 1 : 0; treasuryAdd(seat, cut);
    putDoc('stalls/' + sid, Object.assign({}, st, { stock: st.stock - 1, earned: (st.earned || 0) + st.price - cut }));
    w.fed = Math.min(now + FED_MAX, Math.max(w.fed, now) + FED_MEAL); return { name: st.name, price: st.price };
  }
  if (act === 'cook' || act === 'collect') {
    const st = docs.get('stalls/' + uid); if (!st) bad('You have no stall.');
    if (act === 'cook') { if (st.stock + COOK_N > 30) bad('Stall is full.'); if (!debit(uid, COOK_COST)) bad('Not enough coin.'); treasuryAdd(seat, COOK_COST); putDoc('stalls/' + uid, Object.assign({}, st, { stock: st.stock + COOK_N })); return {}; }
    if (!(st.earned > 0)) bad('Nothing to collect.'); credit(uid, st.earned); putDoc('stalls/' + uid, Object.assign({}, st, { earned: 0 })); return { got: st.earned };
  }
  if (act === 'donate') { if (!int(amt, 1, 1000) || !debit(uid, amt)) bad('Not enough coin.'); treasuryAdd(seat, amt); return {}; }
  const kd = docs.get('kingdoms/' + seat);
  if (!king || !kd) bad('Only the king may do that.');
  if (act === 'battle_call' || act === 'battle_join') { battleEnter(uid, seat, kd, act === 'battle_call'); return {}; }
  if (act === 'policy') {
    const p = {}; if (m.tax !== undefined) { if (!int(m.tax, 0, 2)) bad(); p.taxLevel = m.tax; } if (m.wage !== undefined) { if (!int(m.wage, 0, 2)) bad(); p.wageLevel = m.wage; }
    if (!Object.keys(p).length) bad(); putDoc('kingdoms/' + seat, Object.assign({}, kd, p)); return {};
  }
  if (act === 'withdraw') { // the king may draw on the treasury, but only a quarter of it once per day
    const t = kd.treasury || 0, cap = Math.max(1, Math.floor(t * 0.25));
    if (now - (kd.lastDraw || 0) < DAY_MS) bad('You may draw from the treasury once a day.');
    if (!int(amt, 1, 100000) || amt > t || amt > cap) bad('You may draw at most ' + cap + ' coin.');
    credit(uid, amt); putDoc('kingdoms/' + seat, Object.assign({}, kd, { treasury: t - amt, lastDraw: now })); return {};
  }
  bad('unknown action');
}

function writeMember(uid, op, id, data, cur) {
  const self = id === uid;
  if (op === 'del') { if (!self || !cur || cur.role === 'king') bad(); return null; }
  if (self && op === 'set') { // sign-up: once, and the crown can only be claimed through the server's claim chain
    if (cur) bad();
    if (!SEATS.has(data.kingdom)) bad();
    const king = kingOf(data.kingdom), name = clean(data.name, 24); if (!name) bad();
    const d = { name, gender: data.gender === 'f' ? 'f' : 'm', kingdom: data.kingdom, role: 'citizen', faction: null, chief: false, pending: null, joined: Date.now() };
    if (data.role === 'king') { if (king !== uid) bad('You have not been crowned.'); d.role = 'king'; const kw = wallet(uid); if (!kw.kb) { kw.kb = true; kw.coin += 40; wdirty.add(uid); setTimeout(() => pushWallet(uid), 0); } }
    else {
      if (data.faction) { if (!FACS.has(data.faction) || king) bad(); d.faction = data.faction; }
      if (king) d.pending = pendingOf(data.pending);
    }
    return d;
  }
  if (op !== 'upd' || !cur) bad();
  const keys = Object.keys(data);
  if (self) { // you may only send or withdraw your own join request
    if (!keys.length || !keys.every(k => k === 'pending' || k === 'house') || cur.role === 'king') bad();
    const out = Object.assign({}, cur);
    if (keys.includes('pending')) out.pending = pendingOf(data.pending);
    if (keys.includes('house')) { const h = data.house; if (!h || !Number.isFinite(h.x) || !Number.isFinite(h.z) || Math.abs(h.x) > 5000 || Math.abs(h.z) > 5000) bad(); out.house = { x: Math.round(h.x), z: Math.round(h.z) }; }
    return out;
  }
  // the king of that kingdom answers a pending request, and nothing else
  if (kingOf(cur.kingdom) !== uid || !cur.pending || !keys.length || !keys.every(k => ['pending', 'faction', 'chief'].includes(k)) || data.pending !== null) bad();
  const p = { pending: null };
  if (data.faction !== undefined) { if (cur.pending.type !== 'faction' || data.faction !== cur.pending.faction) bad(); p.faction = data.faction; }
  if (data.chief !== undefined) { if (cur.pending.type !== 'chief' || data.chief !== true || !cur.faction) bad(); p.chief = true; }
  return Object.assign({}, cur, p);
}
function writeStall(uid, op, id, data, cur) {
  const keys = Object.keys(data);
  if (id === uid) {
    if (op === 'del') return null;
    const me = memberOf(uid); if (!me) bad();
    if (op === 'set') { if (cur) bad(); return { kingdom: me.kingdom, name: me.name, stock: 0, price: int(data.price, 1, 12) ? data.price : 4, earned: 0 }; }
    if (op !== 'upd' || !cur || keys.length !== 1 || keys[0] !== 'price' || !int(data.price, 1, 12)) bad(); // stock and takings move only through eco: cook / buy / collect
    return Object.assign({}, cur, { price: data.price });
  }
  bad(); // nobody else writes to your stall; buying goes through eco
}
function writeVote(uid, op, id, data) {
  if (op !== 'set') bad();
  const me = memberOf(uid); if (!me) bad();
  const seat = me.kingdom; if (id !== seat + '_' + uid) bad();
  const kd = docs.get('kingdoms/' + seat), v = kd && kd.vote;
  if (!v || !(v.ends > Date.now())) bad('No vote is open.');
  if (data.round !== v.ends || !eligible(uid, seat, v)) bad();
  const stand = data.stand === true;
  if (stand && (v.kind !== 'election' || kd.king === uid)) bad();
  const cand = data.cand == null ? null : String(data.cand);
  if (cand && !candidates(seat, kd, v, stand ? uid : null).includes(cand)) bad('Not a candidate.');
  const old = docs.get('votes/' + id);
  return { kingdom: seat, voter: uid, round: v.ends, stand, cand, at: old && old.round === v.ends && old.at ? old.at : Date.now() };
}
function writeKingdom(uid, op, id, data, cur) {
  if (!SEATS.has(id) || op === 'del') bad();
  const now = Date.now(), keys = Object.keys(data);
  if (op === 'set') { // first claim of an empty throne: needs the server-issued lock
    if (cur && cur.king) bad('That kingdom already has a king.');
    const lock = docs.get('crowns/' + id); if (!lock || lock.holder !== uid || !(lock.expires > now)) bad('Claim the crown first.');
    return Object.assign({}, cur || {}, { king: uid, kingName: clean(data.kingName, 24) || 'King', vote: null, lastEnd: 0, treasury: (cur && cur.treasury) || 0, day: (cur && cur.day) || 0 });
  }
  if (!cur) bad();
  if (keys.length === 1 && keys[0] === 'style') { if (cur.king !== uid || !data.style || typeof data.style !== 'object') bad(); return Object.assign({}, cur, { style: data.style }); }
  if (keys.length === 1 && keys[0] === 'vote') { // call an election / challenge; timing and names come from the server
    const v = data.vote, me = memberOf(uid);
    if (!v || !me || me.kingdom !== id || !cur.king || !VOTE_MS[v.kind]) bad();
    if (cur.vote) bad('A vote is already open.');
    if (v.kind === 'challenge' && cur.king === uid) bad();
    if (now - (cur.lastEnd || 0) < VOTE_GAP) bad('The last vote ended too recently.');
    const fee = v.kind === 'challenge' ? 30 : 15; if (!debit(uid, fee)) bad('Not enough coin.'); setTimeout(() => pushWallet(uid), 0);
    return Object.assign({}, cur, { treasury: (cur.treasury || 0) + fee, vote: { kind: v.kind, start: now, ends: now + VOTE_MS[v.kind], by: uid, byName: me.name } });
  }
  bad();
}
function resolveVote(seat) {
  const kd = docs.get('kingdoms/' + seat), v = kd && kd.vote; if (!v) return;
  const now = Date.now(), pre = 'votes/' + seat + '_', cands = candidates(seat, kd, v, null), t = {};
  for (const c of cands) t[c] = 0;
  for (const [p, b] of docs) if (p.startsWith(pre) && b.round === v.ends && b.cand && t[b.cand] !== undefined && eligible(p.slice(pre.length), seat, v)) t[b.cand]++;
  let w = kd.king, best = t[w] || 0; for (const c of cands) if (t[c] > best) { w = c; best = t[c]; } // a tie keeps the king
  const next = { vote: null, lastEnd: now };
  if (w !== kd.king) {
    const nw = memberOf(w), old = memberOf(kd.king);
    if (nw && nw.kingdom === seat) {
      const reset = { faction: null, chief: false, pending: null };
      putDoc('members/' + w, Object.assign({}, nw, reset, { role: 'king' }));
      if (old) putDoc('members/' + kd.king, Object.assign({}, old, reset, { role: 'citizen' }));
      putDoc('crowns/' + seat, { holder: w, expires: now + CROWN_TTL, data: { name: nw.name } });
      next.king = w; next.kingName = nw.name;
    }
  }
  putDoc('kingdoms/' + seat, Object.assign({}, kd, next));
  for (const p of [...docs.keys()]) if (p.startsWith(pre)) dropDoc(p);
}
function resolveDue() { const now = Date.now(); for (const [p, d] of [...docs]) if (p.startsWith('kingdoms/') && d && d.vote && d.vote.ends <= now) { try { resolveVote(p.slice(9)); } catch (e) { console.error('vote resolve failed:', e); } } }

function docOp(uid, m) {
  const pp = parsePath(m.path); if (!pp) bad('bad path'); const cur = docs.get(m.path);
  if (m.op === 'get') return { exists: cur !== undefined, data: cur === undefined ? null : cur };
  if (m.op === 'acq') { // the crown lock: only an empty throne can be claimed, and only briefly
    if (pp.coll !== 'crowns' || !SEATS.has(pp.id)) bad();
    const king = kingOf(pp.id), now = Date.now();
    if (king) return { acquired: king === uid };
    const me = memberOf(uid); if (me) return { acquired: false };
    if (cur && cur.expires > now && cur.holder !== uid) return { acquired: false };
    putDoc(m.path, { holder: uid, expires: now + CLAIM_TTL, data: { name: clean(m.data && m.data.name, 24) } });
    return { acquired: true };
  }
  if (pp.coll === 'crowns' || !['set', 'upd', 'del'].includes(m.op)) bad();
  const data = m.data && typeof m.data === 'object' && !Array.isArray(m.data) ? m.data : {};
  if (m.op !== 'del' && JSON.stringify(data).length > 8000) bad();
  const out = { members: writeMember, stalls: writeStall, votes: writeVote, kingdoms: writeKingdom }[pp.coll](uid, m.op, pp.id, data, cur);
  if (out === null) dropDoc(m.path); else putDoc(m.path, out);
  return {};
}

/* ---------- http ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain' };
const readBody = (req, max) => new Promise((res, rej) => { let n = 0; const c = []; req.on('data', b => { n += b.length; if (n > max) { rej(new Error('too large')); req.destroy(); } else c.push(b); }); req.on('end', () => { try { res(c.length ? JSON.parse(Buffer.concat(c).toString()) : {}); } catch (e) { rej(new Error('bad json')); } }); req.on('error', rej); });
const authUid = req => { const h = req.headers.authorization || ''; return verify(h.startsWith('Bearer ') ? h.slice(7) : ''); };
const emailOk = e => typeof e === 'string' && e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

async function api(req, res, url) {
  const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (url === '/api/health') return send(200, { ok: true, app: 'crown-ash', now: Date.now() });
  try {
    if (req.method === 'POST' && (url === '/api/register' || url === '/api/login')) {
      if (limited(ip)) return send(429, { error: 'Too many attempts. Wait a few minutes.' });
      const b = await readBody(req, 4096), email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
      if (!emailOk(email)) return send(400, { error: 'Enter a valid email address.' });
      if (url === '/api/register') {
        if (pw.length < 8 || pw.length > 200) return send(400, { error: 'Password must be at least 8 characters.' });
        if (users.has(email)) return send(409, { error: 'That email is already registered. Log in instead.' });
        const u = { id: crypto.randomUUID(), email, pass: await hashPw(pw), created: Date.now() };
        if (users.has(email)) return send(409, { error: 'That email is already registered. Log in instead.' });
        users.set(email, u); byId.set(u.id, u); store.putUser(u); return send(200, { token: sign(u.id), uid: u.id, email });
      }
      const u = users.get(email);
      if (!u) { await checkPw(pw, await DUMMY); return send(401, { error: 'Wrong email or password.' }); }
      if (lockedOut(email)) return send(429, { error: 'Too many failed logins for this account. Wait a few minutes.' });
      if (!(await checkPw(pw, u.pass))) { noteFail(email); return send(401, { error: 'Wrong email or password.' }); }
      fails.delete(email);
      return send(200, { token: sign(u.id), uid: u.id, email });
    }
    const uid = authUid(req); if (!uid) return send(401, { error: 'Please log in.' });
    if (url === '/api/me' && req.method === 'GET') return send(200, { uid, email: byId.get(uid).email });
    if (url === '/api/save') {
      if (req.method === 'GET') { const s = saves.get(uid); return send(200, { data: s ? s.data : null, updated: s ? s.updated : 0 }); }
      if (req.method === 'PUT') { const b = await readBody(req, 1.5e6); if (typeof b.data !== 'string' || b.data.length > 1e6) return send(400, { error: 'bad save' }); const t = Date.now(); saves.set(uid, { data: b.data, updated: t }); store.putSave(uid, b.data, t); return send(200, { ok: true }); }
      if (req.method === 'DELETE') { saves.delete(uid); store.delSave(uid); return send(200, { ok: true }); }
    }
    return send(404, { error: 'Not found' });
  } catch (e) { return send(400, { error: e.message || 'Bad request' }); }
}

const server = http.createServer((req, res) => {
  req.on('error', () => {});
  if (CORS) { res.setHeader('Access-Control-Allow-Origin', CORS); res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type'); res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS'); }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  let url, f;
  try {
    url = new URL(req.url, 'http://x').pathname;
    if (url.startsWith('/api/')) return api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    f = path.normalize(path.join(ROOT, url === '/' ? 'index.html' : decodeURIComponent(url)));
  } catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('Bad request'); }
  if (f.includes('\0') || !f.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(buf);
  });
});

/* ---------- websocket: /live ---------- */
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://x');
  const uid = u.pathname === '/live' ? verify(u.searchParams.get('token')) : null;
  if (!uid) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return sock.destroy(); }
  wss.handleUpgrade(req, sock, head, ws => { ws.uid = uid; wss.emit('connection', ws, req); });
});
wss.on('connection', ws => {
  ws.subs = new Set(); ws.nid = 'u' + ws.uid; ws.alive = true; let count = 0, netCount = 0; const tick = setInterval(() => { count = 0; netCount = 0; }, 1000);
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    if (++count > 80) return; let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const reply = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
    seen.set(ws.uid, Date.now());
    if (m.op === 'eco') { try { reply(Object.assign({ op: 'res', rid: m.rid, ok: true }, ecoOp(ws.uid, m))); } catch (e) { reply({ op: 'res', rid: m.rid, ok: false, err: e.message }); } pushWallet(ws.uid); return; }
    if (m.op === 'hello') { ws.nid = 'u' + ws.uid; pushWallet(ws.uid); if (battle) reply({ op: 'net', data: battleMsg() }); return; } // identity comes from the login token, never from the client
    if (m.op === 'sub') { if (COLLS.has(m.coll)) { ws.subs.add(m.coll); reply(JSON.parse(snap(m.coll))); } return; }
    if (m.op === 'net') {
      const d = m.data; if (!d || typeof d !== 'object' || typeof d.t !== 'string' || ++netCount > 40) return; if (JSON.stringify(d).length > 2000) return; d.id = 'u' + ws.uid; if (d.t === 'pos' && Number.isFinite(+d.x) && Number.isFinite(+d.z)) ws.pos = { x: +d.x, z: +d.z, a: Math.max(0, Math.min(36, d.a | 0)), t: Date.now() };
      const out = JSON.stringify({ op: 'net', data: d }); for (const o of wss.clients) if (o !== ws && o.readyState === 1) o.send(out); return;
    }
    if (['get', 'set', 'upd', 'del', 'acq'].includes(m.op)) {
      try { reply(Object.assign({ op: 'res', rid: m.rid, ok: true }, docOp(ws.uid, m))); } catch (e) { reply({ op: 'res', rid: m.rid, ok: false, err: e.message }); }
    }
  });
  ws.on('close', () => {
    clearInterval(tick); seen.set(ws.uid, Date.now());
    if (ws.nid && ![...wss.clients].some(o => o !== ws && o.nid === ws.nid)) { const out = JSON.stringify({ op: 'net', data: { t: 'leave', id: ws.nid } }); for (const o of wss.clients) if (o.readyState === 1) o.send(out); }
  });
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} } }, 30000).unref();

openStore().then(s => {
  store = s;
  resolveDue(); setInterval(resolveDue, 1000).unref();
  setInterval(econTick, DAY_MS).unref(); setInterval(battleTick, 1000).unref(); setInterval(flushWallets, 3000).unref(); // payday for every kingdom; wallets are written through in batches // the server, not a client, closes votes and hands over the crown
  server.listen(PORT, () => console.log('Crown & Ash listening on port ' + PORT));
  const bye = () => { flushWallets(); Promise.resolve(store.flush()).finally(() => process.exit(0)); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}).catch(e => { console.error('Could not open storage:', e); process.exit(1); });

process.on('unhandledRejection', e => console.error('unhandled rejection:', e));
