// End-to-end test: node test/e2e.js   (starts its own server on :3111)
const { spawn } = require('child_process'), WebSocket = require('ws'), os = require('os'), path = require('path'), fs = require('fs');
const PORT = 3111, B = 'http://localhost:' + PORT, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-'));
let pass = 0, fail = 0;
const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function post(u, b) { const r = await fetch(B + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { s: r.status, j: await r.json() }; }
async function client(name) {
  const r = await post('/api/register', { email: name + '@t.io', password: 'password123' });
  const ws = new WebSocket('ws://localhost:' + PORT + '/live?token=' + r.j.token); let rid = 0; const pend = {}, nets = [];
  ws.on('message', raw => { const m = JSON.parse(raw); if (m.op === 'res' && pend[m.rid]) { pend[m.rid](m); delete pend[m.rid]; } if (m.op === 'net') nets.push(m.data); if (m.op === 'wallet') c.wallet = m; });
  await new Promise(res => ws.on('open', res));
  const req = o => new Promise(res => { o.rid = ++rid; pend[o.rid] = res; ws.send(JSON.stringify(o)); });
  const c = { uid: r.j.uid, ws, nets, raw: o => ws.send(JSON.stringify(o)),
    set: (p, d) => req({ op: 'set', path: p, data: d }), upd: (p, d) => req({ op: 'upd', path: p, data: d }), del: p => req({ op: 'del', path: p }),
    get: p => req({ op: 'get', path: p }), eco: (act, d) => req(Object.assign({ op: 'eco', act }, d || {})), acq: (p, d) => req({ op: 'acq', path: p, ttl: 2592000000, data: d }) };
  c.raw({ op: 'hello', nid: 'u' + c.uid }); return c;
}
(async () => {
  const srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT, DATA_DIR: dir, AUTH_SECRET: 'x'.repeat(40), VOTE_MS_OVERRIDE: '1500', DAY_MS_OVERRIDE: '3000', DATABASE_URL: '' }), stdio: 'pipe' });
  srv.stderr.on('data', d => process.stderr.write(d)); await sleep(800);
  const A = await client('a'), Bb = await client('b'), C = await client('c'), D = await client('d');
  const K = 'ironhold';
  // --- cheating attempts before any king exists
  ok(!(await A.set('members/' + A.uid, { name: 'A', kingdom: K, role: 'king' })).ok, 'cannot self-declare king without a claim');
  ok(!(await A.set('kingdoms/' + K, { king: A.uid, kingName: 'A' })).ok, 'cannot write kingdoms without the crown lock');
  ok(!(await A.set('crowns/' + K, { holder: A.uid, expires: 9e15 })).ok, 'cannot write crowns directly');
  ok(!(await A.set('kingdoms/madeup', { king: A.uid })).ok, 'cannot invent kingdoms');
  // --- legit claim chain (same calls the game makes)
  ok((await A.acq('crowns/' + K, { name: 'Ann' })).acquired === true, 'A acquires lock');
  ok((await Bb.acq('crowns/' + K, { name: 'Bob' })).acquired === false, 'B is refused the lock');
  ok((await A.set('kingdoms/' + K, { king: A.uid, kingName: 'Ann' })).ok, 'A sets kingdom');
  ok((await A.set('members/' + A.uid, { name: 'Ann', gender: 'f', kingdom: K, role: 'king', faction: null, chief: false, pending: null })).ok, 'A becomes king');
  ok((await Bb.acq('crowns/' + K, { name: 'Bob' })).acquired === false, 'B cannot take a held throne');
  // --- citizens
  ok((await Bb.set('members/' + Bb.uid, { name: 'Bob', kingdom: K, role: 'citizen', faction: null, pending: { type: 'faction', faction: 'guard' } })).ok, 'B joins with a faction request');
  ok(!(await C.set('members/' + C.uid, { name: 'Cy', kingdom: K, role: 'citizen', faction: 'guard' })).ok, 'cannot grab a faction directly when a king rules');
  const bm = (await Bb.get('members/' + Bb.uid)).data; ok(bm.faction === null && bm.pending && bm.pending.faction === 'guard', 'B has no faction until approved');
  ok(!(await Bb.upd('members/' + Bb.uid, { role: 'king' })).ok, 'B cannot promote self');
  ok(!(await Bb.upd('members/' + Bb.uid, { chief: true, faction: 'guard', pending: null })).ok, 'B cannot approve self');
  ok(!(await Bb.upd('members/' + A.uid, { role: 'citizen' })).ok, 'B cannot demote the king');
  ok(!(await Bb.set('kingdoms/' + K, { king: Bb.uid, kingName: 'Bob' })).ok, 'B cannot overwrite a crowned kingdom');
  ok(!(await Bb.upd('kingdoms/' + K, { king: Bb.uid })).ok, 'B cannot update king field');
  ok(!(await Bb.upd('kingdoms/' + K, { style: { tunic: 1 } })).ok, 'only the king may set style');
  ok((await A.upd('kingdoms/' + K, { style: { tunic: 1 } })).ok, 'king sets style');
  ok(!(await A.upd('members/' + Bb.uid, { faction: 'inn', pending: null })).ok, 'king cannot grant a faction nobody asked for');
  ok((await A.upd('members/' + Bb.uid, { faction: 'guard', pending: null })).ok, 'king approves the request');
  ok((await C.set('members/' + C.uid, { name: 'Cy', kingdom: K, role: 'citizen' })).ok, 'C joins');
  ok(!(await C.set('members/' + C.uid, { name: 'Cy', kingdom: 'ashford', role: 'citizen' })).ok, 'cannot re-sign-up elsewhere');
  ok((await D.set('members/' + D.uid, { name: 'Dee', kingdom: K, role: 'citizen' })).ok, 'D joins');
  // --- stalls
  ok((await Bb.set('stalls/' + Bb.uid, { kingdom: 'ashford', name: 'x', stock: 99, price: 99, earned: 999 })).ok, 'B opens stall (values normalised)');
  let st = (await Bb.get('stalls/' + Bb.uid)).data; ok(st.kingdom === K && st.stock === 0 && st.earned === 0 && st.price === 4, 'stall starts clean regardless of input');
  ok(!(await Bb.upd('stalls/' + Bb.uid, { stock: 5 })).ok, 'owner cannot conjure meals by editing stock (cooking costs coin)');
  ok(!(await Bb.upd('stalls/' + Bb.uid, { earned: 500 })).ok, 'owner cannot mint takings');
  ok(!(await C.upd('stalls/' + Bb.uid, { stock: 999, earned: 0 })).ok, 'buyer cannot rewrite stock');
  ok(!(await C.upd('stalls/' + Bb.uid, { stock: 4, earned: 0 })).ok, 'buyer cannot buy for free');
  ok(!(await C.upd('stalls/' + Bb.uid, { stock: 4, earned: 4 })).ok, 'buyers cannot edit a stall to take a meal; they must pay through the economy');
  ok((await Bb.upd('stalls/' + Bb.uid, { price: 4 })).ok, 'owner may still set the price');

  // --- economy: wallets, treasury, payday (one game day = 3 s in this test)
  const wsync = async c => { await c.eco('wallet'); await sleep(40); return c.wallet; };
  const nextTick = async () => { const d0 = Bb.wallet && Bb.wallet.last ? Bb.wallet.last.day : 0; for (let i = 0; i < 80; i++) { await sleep(100); if (Bb.wallet && Bb.wallet.last && Bb.wallet.last.day > d0) return; } };
  const kdoc = async seat => (await A.get('kingdoms/' + seat)).data;
  ok(!(await A.get('wallets/' + A.uid)).ok, 'wallets cannot be read through the doc store');
  ok(!(await A.set('wallets/' + A.uid, { coin: 99999 })).ok, 'wallets cannot be written through the doc store');
  ok((await wsync(C)).coin <= 250 && C.wallet.coin >= 0, 'a new wallet starts with a small purse');
  ok(!(await A.eco('earn', { reason: 'capture', amt: 5000 })).ok, 'cannot claim more than the cap for an activity');
  ok(!(await A.eco('earn', { reason: 'mint', amt: 5 })).ok, 'unknown reward reasons refused');
  ok(!(await A.eco('earn', { reason: 'capture', amt: 1.5 })).ok && !(await A.eco('earn', { reason: 'capture', amt: -5 })).ok, 'fractional and negative amounts refused');
  ok(!(await A.eco('spend', { reason: 'bogus', amt: 5 })).ok, 'unknown spend reasons refused');
  await nextTick();
  let w0 = (await wsync(C)).coin;
  ok((await C.eco('earn', { reason: 'capture', amt: 25 })).ok, 'C reports an activity reward'); await sleep(40);
  ok(C.wallet.coin === w0 + 25, 'the balance rose by exactly that amount');
  ok(!(await C.eco('earn', { reason: 'capture', amt: 25 })).ok, 'the same reward cannot be claimed again at once');
  w0 = C.wallet.coin; await C.eco('spend', { reason: 'build', amt: 10 }); await sleep(40);
  ok(C.wallet.coin === w0 - 10, 'spending takes coin from the server wallet');
  await nextTick(); w0 = (await wsync(C)).coin; const fed0 = C.wallet.fed;
  ok((await C.eco('meal')).ok, 'C eats at home'); await sleep(40);
  ok(C.wallet.coin === w0 - 3 && C.wallet.fed > fed0, 'a meal costs 3 coin and feeds the citizen');
  await nextTick(); const b0 = (await wsync(Bb)).coin, t0 = (await kdoc(K)).treasury || 0;
  ok((await Bb.eco('cook')).ok, 'B cooks 5 meals'); await sleep(40);
  ok(Bb.wallet.coin === b0 - 10, 'cooking costs 10 coin');
  st = (await Bb.get('stalls/' + Bb.uid)).data; ok(st.stock === 5, 'the server stocked the stall');
  ok(!(await Bb.eco('buy', { seller: Bb.uid })).ok, 'cannot buy from your own stall');
  const c0 = (await wsync(C)).coin; ok((await C.eco('buy', { seller: Bb.uid })).ok, 'C buys a meal'); await sleep(40);
  ok(C.wallet.coin === c0 - 4, 'the buyer paid the full price');
  st = (await Bb.get('stalls/' + Bb.uid)).data; ok(st.stock === 4 && st.earned === 3, 'the seller keeps the price less a 1 coin market tax');
  ok((await Bb.eco('collect')).ok, 'B collects takings'); await sleep(40);
  ok(Bb.wallet.coin === b0 - 10 + 3, 'takings land in the wallet'); ok(!(await Bb.eco('collect')).ok, 'nothing left to collect twice');
  ok((await kdoc(K)).treasury - t0 === 11, 'cooking and the market tax went to the treasury');
  ok(!(await C.eco('policy', { tax: 0 })).ok, 'a citizen cannot set taxes');
  ok(!(await A.eco('policy', { tax: 7 })).ok, 'an invalid tax level is refused');
  ok(!(await Bb.upd('kingdoms/' + K, { treasury: 99999 })).ok && !(await A.upd('kingdoms/' + K, { treasury: 99999 })).ok, 'nobody can write the treasury directly, not even the king');
  ok(!(await C.eco('withdraw', { amt: 1 })).ok, 'a citizen cannot draw from the treasury');
  const day0 = (await kdoc(K)).day || 0;
  ok((await A.eco('policy', { tax: 2, wage: 2 })).ok, 'the king sets high taxes and generous wages');
  let kk = await kdoc(K); ok(kk.taxLevel === 2 && kk.wageLevel === 2, 'policy is stored on the kingdom');
  const cap = Math.floor(kk.treasury * 0.25), a0 = (await wsync(A)).coin;
  ok(!(await A.eco('withdraw', { amt: cap + 1 })).ok, 'the king cannot draw more than a quarter of the treasury');
  ok((await A.eco('withdraw', { amt: cap })).ok, 'the king draws a quarter'); await sleep(40);
  ok(A.wallet.coin === a0 + cap && (await kdoc(K)).treasury === kk.treasury - cap, 'coin moved from the treasury to the king');
  ok(!(await A.eco('withdraw', { amt: 1 })).ok, 'only one draw per day');
  const d0 = (await wsync(D)).coin, t2 = (await kdoc(K)).treasury; ok((await D.eco('donate', { amt: 5 })).ok, 'D gives 5 coin to the treasury'); await sleep(40);
  ok(D.wallet.coin === d0 - 5 && (await kdoc(K)).treasury === t2 + 5, 'donation moves coin into the treasury');
  let rp; const grp = [Bb, C, D];
  for (const c of grp) await c.eco('meal'); // fed citizens earn full wages; the hungry get half
  for (let i = 0; i < 40; i++) { await sleep(200); rp = (await kdoc(K)); await Promise.all(grp.map(c => c.eco('wallet'))); await sleep(60); if (rp.day > day0 && rp.report && grp.every(c => c.wallet.last && c.wallet.last.day === rp.day)) break; }
  const sl = grp.map(c => c.wallet.last), sum = k => sl.reduce((a, x) => a + x[k], 0);
  ok(rp.report.n === 3 && rp.report.paid === sum('wage') && rp.report.due === sum('due') && rp.report.rents === sum('rent') && rp.report.taxes === sum('tax'), 'the payday report matches what each citizen was paid and charged');
  ok(Bb.wallet.last.due === 11 && C.wallet.last.due === 5, 'generous wages: guard 7 x1.5, labourer 3 x1.5');
  ok(sl.every(x => x.wage <= x.due && x.rent === 2), 'nobody is paid more than owed and everyone pays rent');
  ok(sl.every(x => x.tax === Math.round(x.wage * 0.35)), 'high tax takes 35% of the wage');
  const G = await client('g'), Hs = [await client('h1'), await client('h2'), await client('h3'), await client('h4')], Z = 'ashford';
  await nextTick();
  await G.acq('crowns/' + Z, { name: 'Gwen' }); await G.set('kingdoms/' + Z, { king: G.uid, kingName: 'Gwen' });
  await G.set('members/' + G.uid, { name: 'Gwen', gender: 'f', kingdom: Z, role: 'king' });
  await Promise.all(Hs.map((h, i) => h.set('members/' + h.uid, { name: 'H' + i, kingdom: Z, role: 'citizen', pending: { type: 'faction', faction: 'merchants' } })));
  await Promise.all(Hs.map(h => G.upd('members/' + h.uid, { faction: 'merchants', pending: null })));
  await G.eco('policy', { wage: 2, tax: 1 });
  let zr; for (let i = 0; i < 40; i++) { await sleep(200); zr = (await G.get('kingdoms/' + Z)).data; if (zr.report) break; }
  ok(zr.report.n === 4 && zr.report.due === 48 && zr.report.paid === 24, 'a young treasury (estate 16 + rent 8) pays only 24 of 48 wages due');
  await Promise.all(Hs.map(h => h.eco('wallet'))); await sleep(60);
  ok(Hs.filter(h => h.wallet.last && h.wallet.last.short).length === 2 && zr.treasury === 4, 'the last two in line went unpaid and the 20% tax refilled the treasury');
  const F = await client('f'); ok((await F.set('members/' + F.uid, { name: 'Fay', kingdom: K, role: 'citizen' })).ok, 'F joins');
  await F.eco('spend', { reason: 'loss', amt: 1000 }); await sleep(40);
  ok(!(await F.upd('kingdoms/' + K, { vote: { kind: 'election' } })).ok, 'a citizen with no coin cannot call an election');
  await Bb.eco('earn', { reason: 'relic', amt: 100 });
  // --- challenge: B challenges the king; C and D back B
  ok((await Bb.upd('kingdoms/' + K, { vote: { kind: 'challenge', ends: 1, by: C.uid } })).ok, 'B starts a challenge (client-supplied timing/by ignored)');
  const kd = (await A.get('kingdoms/' + K)).data; ok(kd.vote && kd.vote.by === Bb.uid && kd.vote.ends > Date.now() && kd.vote.byName === 'Bob', 'server fixed the vote timing and caller');
  ok(!(await C.upd('kingdoms/' + K, { vote: { kind: 'election' } })).ok, 'cannot start a second vote');
  ok(!(await Bb.upd('kingdoms/' + K, { vote: null })).ok, 'cannot cancel a vote');
  const E = await client('e'); ok((await E.set('members/' + E.uid, { name: 'Eve', kingdom: K, role: 'citizen' })).ok, 'E joins mid-vote');
  ok(!(await E.set('votes/' + K + '_' + E.uid, { round: kd.vote.ends, cand: Bb.uid })).ok, 'late joiner cannot vote');
  ok(!(await C.set('votes/' + K + '_' + C.uid, { round: kd.vote.ends - 1, cand: Bb.uid })).ok, 'wrong round rejected');
  ok(!(await C.set('votes/' + K + '_' + C.uid, { round: kd.vote.ends, cand: D.uid })).ok, 'cannot vote for a non-candidate');
  ok(!(await C.set('votes/' + K + '_' + D.uid, { round: kd.vote.ends, cand: Bb.uid })).ok, 'cannot vote as someone else');
  ok(!(await C.set('votes/' + K + '_spam1' + C.uid.slice(0, 8), { round: kd.vote.ends, cand: Bb.uid })).ok, 'no spam ballots');
  ok((await C.set('votes/' + K + '_' + C.uid, { round: kd.vote.ends, cand: Bb.uid })).ok, 'C votes B');
  ok((await D.set('votes/' + K + '_' + D.uid, { round: kd.vote.ends, cand: Bb.uid })).ok, 'D votes B');
  ok((await A.set('votes/' + K + '_' + A.uid, { round: kd.vote.ends, cand: A.uid })).ok, 'A votes self');
  await sleep(2800);
  const kd2 = (await A.get('kingdoms/' + K)).data, ma = (await A.get('members/' + A.uid)).data, mb = (await A.get('members/' + Bb.uid)).data;
  ok(kd2.king === Bb.uid && kd2.kingName === 'Bob' && !kd2.vote, 'server crowned B after the vote');
  ok(mb.role === 'king' && ma.role === 'citizen', 'member roles swapped by the server');
  ok(!(await A.upd('kingdoms/' + K, { style: { tunic: 2 } })).ok, 'deposed king can no longer set style');
  // --- election where tie keeps the king
  ok((await A.upd('kingdoms/' + K, { vote: { kind: 'election' } })).ok, 'a citizen can call an election');
  await sleep(2800);
  const kd3 = (await A.get('kingdoms/' + K)).data; ok(kd3.king === Bb.uid && !kd3.vote, 'no votes cast: tie keeps the king, vote closed');
  // --- websocket identity
  C.raw({ op: 'hello', nid: 'uSOMEONE-ELSE' }); C.raw({ op: 'net', data: { t: 'chat', id: 'uSOMEONE-ELSE', text: 'hi' } }); await sleep(300);
  ok(D.nets.some(n => n.t === 'chat' && n.id === 'u' + C.uid), 'relayed messages carry the real account id');
  // --- robustness
  const bad1 = await fetch(B + '/%'); ok(bad1.status === 400, 'malformed URL returns 400 instead of crashing');
  const bad2 = await fetch(B + '/..%2f..%2fserver.js'); ok(bad2.status >= 400, 'path traversal blocked');
  ok((await fetch(B + '/api/health')).status === 200, 'server still alive');
  let code = 0; for (let i = 0; i < 11; i++) code = (await post('/api/login', { email: 'a@t.io', password: 'wrongwrong' })).s;
  ok(code === 429, 'login locks after repeated failures');
  console.log('\n' + pass + ' passed, ' + fail + ' failed'); srv.kill(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
