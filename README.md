# Crown & Ash Online

The 3D game plus a server: email/password accounts, saves stored per account, shared kingdoms/members/stalls/votes, and live chat and presence.

```
server.js        Node server (static files, /api accounts + saves, /live websocket)
public/index.html  the game (unchanged apart from two lines that load the bridge)
public/shim.js     login screen + connects the game to the server
```

## Run locally
```bash
npm install
cp .env.example .env      # optional; or just export AUTH_SECRET=...
AUTH_SECRET=anything-long npm start
# open http://localhost:3000
```
With no `DATABASE_URL` it stores data in `./data/db.json`, which is fine for testing.

## GitHub
```bash
git init && git add . && git commit -m "Crown & Ash online"
git branch -M main
git remote add origin https://github.com/YOU/crown-ash-online.git
git push -u origin main
```

## Railway (this is all you need)
1. New Project > Deploy from GitHub repo > pick the repo.
2. In the project, **+ New > Database > PostgreSQL**.
3. Open your web service > **Variables**:
   - `DATABASE_URL` = reference the Postgres variable (`${{Postgres.DATABASE_URL}}`)
   - `AUTH_SECRET` = a long random string (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
4. Settings > Networking > **Generate Domain**. Open it, create an account, play.

Tables are created automatically on first start. Railway runs `npm start`.

## Vercel (optional)
Vercel cannot host the websocket server, so Railway serves the game too and Vercel is not needed.
If you still want the page on Vercel, deploy the `public/` folder there, add `CORS_ORIGIN=https://your-app.vercel.app` on Railway, and open the Vercel page once with `?server=https://your-app.up.railway.app`.

## How it works
- Accounts: scrypt-hashed passwords, 30-day signed tokens, rate-limited login.
- The game keeps writing its save to the browser; the bridge mirrors it to your account (3 s after changes, and when you leave), and restores it on login from any device.
- One Railway instance only (data is cached in memory and written through to Postgres).

## Who decides what (server-authoritative)
The server, not the browser, decides:
- **Who is king.** Claiming an empty throne needs a short server-issued lock; `role:'king'` is only accepted for the player the server crowned. Nobody can edit another member's role, or a kingdom's `king`, `vote` or `lastEnd`.
- **Elections and challenges.** The server fixes the start/end times and the caller, validates every ballot (open vote, right round, real candidate, only your own ballot, only members who joined *before* the vote opened), tallies at the deadline and moves the crown. A tie keeps the king. It also resolves votes that ended while the server was down.
- **Join requests and stalls.** Only the king can approve a request, and only the request that was made. A stall purchase must be exactly one meal at exactly the price.
- **Identity on the live channel** comes from the login token, not from the client.

Run the checks with `npm test` (starts its own server, 99 assertions).

## The player economy
Coin is held by the server, in a wallet per account (`wallets/<uid>`, never sent to other players and not reachable through the doc store). The browser shows the balance it is told and can only *ask* for changes. Editing the save file or the page's memory does not change what the server says you have; the next wallet push overwrites it.

**Payday** happens on the server every game day (90 s). For each kingdom with a king, counting only citizens who are connected (or were in the last 5 minutes):
1. The crown lands pay the treasury `6 + 2 per active subject` (up to 12 subjects).
2. Each citizen pays **rent 2** from their own purse into the treasury.
3. Each citizen is paid their **wage out of the treasury**, in the order they joined. Guard 7, Merchants 8, Farmers 5, Healers 6, Inn 6, labourer 3, Chief +4. A citizen who has not eaten gets half. **If the treasury runs dry the rest go unpaid.**
4. Each citizen then pays **realm tax** on the wage actually received.

**The king's levers**, from the Kingdom menu (or the Taxes button in the shop):
- Tax: Low 10%, Normal 20%, High 35% of wages.
- Wages: Lean x0.5, Standard x1, Generous x1.5.
- Draw from the treasury: up to a quarter of it, once per game day.
Anyone can give coin to the treasury. Calling an election (15) or a challenge (30) costs coin that goes into the treasury. Cooking a batch of meals (10), eating at home (3) and the 1 coin market tax on stall sales also feed it. So the treasury is the prize of an election: whoever holds the crown sets the taxes and decides who gets paid.

**Meals and hunger.** Eating (home meal or a stall meal) keeps you fed for about 1.6 game days, up to 4. Fed citizens get full wages. The Hunger bar is the server's fed time.

**Stalls.** Stock and takings can only change through the server: *Cook* (10 coin for 5 meals), *Buy* (the buyer pays, the seller gets the price less 1 coin tax for prices of 4+), *Collect*. Owners may still set their price.

**Single-player rewards** (captures, relics, errands, decrees, bounties and so on) are still computed in the browser, so the server cannot know if they really happened. It limits them instead: each reason has a largest payout and a minimum gap, and all of them draw from one allowance of 600 coin that refills at 0.5 coin per second (about 1,800 an hour). Purchases and fines are subtracted from the server wallet. Inventory, buildings and troops stay in the player's own save.

## The Battleground
A big field west of the map centre (marked on the minimap). A king who stands on it with an army can **Call to battle** (15 coin from the treasury); rival kings who also bring an army onto the field can **Join** during the muster (about 2 game days). If at least two kings are present when the muster ends, the server decides the winner from army size (reported by each king's client, capped at 36), a little luck and the number of active citizens, and the armies fight on the field for about half a game day.
Effects on daily life, enforced on the server: while at war, wages are 20% lower and the crown lands pay half. The loser's treasury pays up to 30% (max 250) to the winner, each active loser citizen is looted of up to 6 coin and loses half a day of food, and for 3 game days the loser's wages are 40% lower and crown lands pay half. The winner's citizens get 25% higher wages, no rent and 50% more crown-land income for 3 game days. Armies lose 70% (loser) or 25% (winner) of their troops. A kingdom can fight once per game day. Army size is client-reported, like the rest of the troop data.

## Known limits (prototype)
- Coin, the treasury, wages, rent, tax, meals, stalls and the crown are server-held and validated. Soldiers, captured castles and buildings are still computed in the browser and kept in the player's save, so a player can edit those. A player who edits them can build for free locally, but cannot make coin. Single-player activity rewards are rate-limited, not verified (see above), so a cheater can claim at most the allowance.
- Existing accounts get a starting purse from their old save, capped at 250 coin. New accounts start with 40, kings get 40 more when crowned.
- Many accounts can still be made by one person. Sign-ups during a vote can't swing it, but accounts made *before* it can. Extra accounts also add a little to the crown lands income (capped at 12 subjects). Email verification or an account-age rule would close this.
- Login is limited per IP and per account (10 failures / 10 min). If the proxy lets clients forge `X-Forwarded-For`, the per-account limit is the one that holds.
- Tokens last 30 days and are not revoked on logout. There is no password reset.
- The relic, raid and trade timers are still computed on each client. A king's own army upkeep and domain income no longer touch coin when online (the treasury replaces them).
- One Railway instance only (data is cached in memory and written through to Postgres).

## Fishing, goods and personal caravans
River fishing, the five-good kingdom market and personal caravans are client features; the server only gained
the earn reasons `market` and `caravan` and the spend reasons `goods` and `wagon` (see `EARN` / `SPEND` in `server.js`).
Sales still draw on the shared per-player allowance, so very large sales can be refused with "slow down".
