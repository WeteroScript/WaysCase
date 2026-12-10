# WaysCase

Telegram Mini App with twenty fixed-price gift cases. Balances and inventory are internal game records; there are no purchases, transfers or withdrawals.

## Cases

Cases use daily **collection floors on Fragment**, not Telegram issue prices or appraisals of individual serial numbers/models. The Gifts tab shows all 124 collectible collections in the bundled catalogue. The i-panel and roulette show the same dated quotes. Prices are fixed in game Stars, independent of the market. The 15 standard editions use named pools. The five premium editions cost 45,000–100,000 Stars and each include one market-priced 500–900 Star gift alongside the prizes in their respective 30,000–1,000,000 Star brackets. A premium edition cannot open if either tier has no eligible quote. Missing/stale premium quotes cannot be used to charge a player. Within each pool the server calibrates decreasing integer ticket weights toward a mean resale value of 90% of admission when supported by its prices. The modal’s break-even percentage is the actual sum of the tickets covering admission, not a promised return.

### Prices and settlement

Source: [Telegram gifts floor prices, Baltic Assets](https://balticassets.eu/en/crypto/telegram-gifts/) ([dataset](https://github.com/Atlannn/telegram-gifts-floor-price), CC BY 4.0). `lib/market.mjs` reads their daily Fragment feed via GitHub, refreshing at most hourly (5-minute retry on error). The included `lib/fragment-snapshot.json` is a subset of the 2026-11-25 dataset for offline startup. `floor_gram` is the lowest listed price including auctions, in the coin labelled TON in the app, **not** a guaranteed buy-now offer. Internal Stars are an estimate: `floor(floorTON × daily USD rate / 0.013)`. There is no exchange, marketplace purchase or external NFT transfer. A failed refresh keeps the last dated snapshot in memory. Missing listings are unpriced; quotes older than 72 hours cannot be traded.

Each opening accepts 1–5 draws of the same case. The server validates the total cost, debits it and saves every independent result in one mutation. A retried request with the same ID cannot award the batch again. The reveal automatically keeps the gift if dismissed. For multiple draws, the results are read-only cards. The summary compares their total market value with the opening cost. Keep the batch or sell the entire opening atomically; individual items can still be managed in Inventory. Sale credits internal Stars only. Upgrades consume one owned item and only allow targets for which the source-to-target TON floor ratio is at most 75% (checked before rounding); the server samples a uniform ticket in `[0, 1000000)` and wins below `floor(1000000 × sourceTON / targetTON)`. The ring animates to this ticket. Trades verify ownership and quote version and commit as one database mutation. Spent rows are hidden but retained as receipts, so retries cannot sell twice, resurrect a draw or reroll an upgrade.

WebP previews: [sendboc/Gifts-Assets](https://github.com/sendboc/Gifts-Assets/tree/b17b2072f0d760b29aba2ce5b6ad502e0a4ac44b). Original model TGS animations and the matching Compass, Honey Gold, Cozy Galaxy and Diamond posters: [TelegramGiftsAssests](https://github.com/ssamy2/TelegramGiftsAssests/tree/1eb0666fff81b63f9002004084ff0ee3a9eed10f/models). The local Lottie Web Canvas light player v5.13.0 (MIT, `public/vendor/lottie-LICENSE.md`) plays them without an external CDN; reduced-motion mode uses the poster.

Cases are typographic tickets without covers. Old inventory records are resolved by gift ID and model name at the API boundary (`lib/gift-art.mjs`), never by a retired image URL. Unbundled variants keep their original identity and use a labelled collection preview rather than another model’s animation.

## Catalogue coverage

The 124 rows in `lib/gifts.json` correspond to the [Telegram StarGifts production snapshot](https://github.com/Dev-Angel-7553/tg-prod/blob/9f820093e978032c23831b459d39508afffed01d/data/gifts/prod/catalog.json) with `upgrade_stars != null` or positive `upgrade_variants`. Each row retains its Telegram ID as a **string**, collection title and one local preview model. Names and model assets were joined by Telegram ID, not by title. The floor snapshot covers the same 124 collection slugs. This is a bundled collection list, not a live Telegram API query; only market prices refresh at runtime.

## Run

Use Node 20+, `node --test`, then `BOT_TOKEN=… WEBAPP_URL=https://… DATA_DIR=./data node server.mjs`. Open the Mini App via the bot; personal routes verify Telegram initData. The default port is 3000. Docker includes the bot and server in one process. Mount persistent storage at `/data`; run a single server process per database. Do not commit tokens or state files.

### Bothost

Use the repository root as the build context, not `bot/`. The included Dockerfile starts `node server.mjs` directly. For a generated Node.js container, use Node 20 or later, `npm ci --omit=dev` to install and `npm start` to launch. There are no npm dependencies or frontend compilation steps; keep both `package.json` and `package-lock.json` in the deployment. A successful start serves `/health` on `PORT` (default `3000`).

`GET /health`, `GET /api/catalog` are public. Authenticated routes: `GET /api/me`, `POST /api/claim-starter-stars`, `POST /api/open` (`caseId`, UUID `requestId`, market `version`, optional integer `quantity` from 1 to 5, default 1), `POST /api/sell` (`itemId`, `version`), `POST /api/sell-batch` (opening `requestId`, `version`), `POST /api/upgrade` (`itemId`, `targetId`, `version`). Replaying an opening, sale or upgrade does not charge or credit twice.

## Black Russia panel (owner-only)

The same bot answers the owner with an admin panel: `/start` shows an extra
"🤖 Black Russia" button, `/adm` opens it directly. Set `BR_OWNER_ID` to the
owner's numeric Telegram id; without it the panel is disabled and all other
users keep the case Mini App only.

Structure: `lib/br-panel.mjs` (menus, Telegram calls), `lib/br-supervisor.mjs`
(one child process per account, reconnect loop), `lib/br-massreg.mjs`
(sequential registration and JSON delivery), `lib/br-store.mjs` (accounts and
settings inside `wayscase-state.json`), `bot/br_worker.py` (one game client)
and `bot/br/engine.py` (pinned PyRakBR revision, build-version patch).

Panel sections:

- **Аккаунты → Авто**: asks for IP and port, generates a nick and a six-digit
  password, registers the character, then skips the "Дядя Слава" tutorial
  (same `/stopq` + "Прекратить обучение?" confirmation as Bbot).
- **Аккаунты → Существующий**: IP and port, then pairs
  `Nick_Name Pass Nick_Name Pass`; each account logs in, skips the tutorial if
  it is present, and every 10 minutes takes one small 2–4 m step in the
  character's own forward/back/left/right direction and writes `!` to chat.
- **Database writes** are serialised through `lib/br-atomic.mjs`: one writer at
  a time, a unique temp file per write and an atomic rename, so parallel saves
  (for example «Остановить всех» stopping several bots) cannot collide.
- **Авто**: asks how many bots to start (1–500), then the endpoint. Accounts
  start one every 5 seconds, so the server never receives 500 registrations at
  once; the message shows «Запущено N из M» and can be stopped at any time.
  Each account registers itself and skips the tutorial: `/stopq`, then the
  «Управление заданием» list → «Прервать задание». Rows are matched by meaning,
  so a Portuguese client («Gerenciamento da tarefa» → «Interromper conclusão»)
  works too.
- **MassReg**: IP and port, then registers accounts one at a time. Each
  worker exits as soon as the server accepts the registration; the account is
  saved immediately and the next one starts only after that. The message
  re-draws itself every few seconds (`Создано аккаунтов`, `Попыток`, current
  nick), so progress is visible without pressing anything. "Остановить и
  прислать JSON" stops the queue and sends `MassReg.json` with the created
  accounts.
- **CBT2 entrance** (ported from Bbot `arena/7889ebbc-bbot`): for the test
  servers (`80.66.82.19:7030|7040`, `185.169.134.20|21:5125` and any
  non-standard port) the worker sends the HTTP Anti-DDoS whitelist
  (`GET /` with `Host: <server>.blackrussia.online`) before RakNet, packs the
  exact 10-byte `RPC_CLIENT_JOIN` header (`challenge = server_challenge ^ 0xFE1`,
  `platform = 1`, build 1630 from brvercheck with a 1630 fallback) and answers
  the server's `screenId=99` with deterministic per-account Android telemetry
  (`t: 9`). A version kick (1/3/10) switches the join profile
  (platform 1 → platform 2) on the next reconnect. The bot card shows
  `🎯 CBT2: версия … профиль … whitelist …`.
- **Статус**: per-bot state, character, random-walk timer, events, logs, chat,
  walking, halt, follow, text repeat, spawn menu and stop.
- **Настройки**: concurrency limit, step/`!` interval, auto-chat texts and
  the manual client version for the four version-checking servers. Proxies are
  intentionally absent; every client connects directly.

Bots that lose the connection are relaunched with the same account until the
owner stops them. There is no automatic reconnect for MassReg workers.

The panel relies on the pinned PyRakBR fork
(`bot/br/engine.py`, revision `2aa048da`), downloaded into `data/br/engine` on
first use; the container needs GitHub access once. Until a game build is
actually logged in from this deployment, every offset in the engine is only
"as in the pinned revision", not re-verified on today's Black Russia build.

### Environment for the panel

- `BR_OWNER_ID`: numeric Telegram id allowed to open the panel.

### Docker

Use `docker/Dockerfile`: it installs `python3` next to Node and copies `bot/`.
The repository-root `Dockerfile` is the Mini App only and has no Python, so the
panel will start but every worker exits immediately with "python3: not found".
