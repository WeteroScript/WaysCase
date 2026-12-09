# Handoff — WaysCase Black Russia panel

## What was asked

Add to WaysCase (branch `arena/564c89b9-wayscase`, branched from main `f6d88cc`):

- `/start` command and an inline-button admin panel for Black Russia bots, ported
  from Bbot branch `arena/20fb4aa5-bbot`.
- Two account types: **Авто** (registers a new character, skips «дядя Слава») and
  **Существующий** (login by IP/port + `Nick_Name Pass` pairs, skips the tutorial
  when present, one 2–4 m step forward/back/left/right and a `!` in chat every
  10 minutes).
- Status and settings sections with full management; proxies removed from
  settings, everything else kept.
- Reconnect loop: an account that drops out is logged in again until it connects.
- **MassReg**: enter IP/port, register one account at a time, write each new
  account to JSON immediately, a running "created accounts" counter and a
  "Стоп" button that sends `MassReg.json` to the owner in Telegram.

## Baseline decision (please confirm)

`main` is **not** the newest branch: `arena/c0658dc8-wayscase` (commit `4b93d9d`,
2026-12-09) is 18 commits ahead and already contained a Telegram admin panel
that was reverted. This session is pinned to `arena/564c89b9-wayscase`, so that
newer history was fast-forward-merged into it before the work started.

## Measured facts

- Engine: PyRakBR fork, revision `2aa048da0219124e1c0c5b4cbb81805c45e28338`
  (the same pin Bbot uses), downloaded to `data/br/engine`.
- Registration protocol: `logic/registration.py` of that revision — `{'t':1,...}`
  password, `{'t':3}` gender, done when state is `submitted`. That is what
  MassReg treats as "account created".
- Tutorial skip: `/stopq` chat command, then the dialog
  «Прекратить обучение?» with buttons «Прекратить»/«Вернуться в обучение».
- Server list that checks the client version: 80.66.82.19:7040, 80.66.82.19:7030,
  185.169.134.21:5125, 185.169.134.20:5125 (from Bbot `brversion.py`).
- Stations and their coordinates: copied verbatim from Bbot `stations.py`.

## Built and tested (this session)

- `node --test` — 20/20 pass (includes 3 new Black Russia suites).
- `python3 -m unittest bot.br.test_br_pure` — 9/9 pass.
- Panel end-to-end against a fake Telegram API: `/adm`, section navigation,
  MassReg start with `127.0.0.1 1`, stop, JSON delivery, settings limits,
  non-owner isolation. Asserted in `test/br-panel.test.mjs`.
- Worker against the real engine and an unreachable endpoint: exits in ~20 s
  with `handshake_timeout`, `result.json` code 1.
- Not verified in-game: no real Black Russia login, no spawn, no tutorial walk,
  no MassReg registration against the live server.

## Next verifiable step

Set `BR_OWNER_ID` and `BOT_TOKEN` on Bothost, send `/adm`, start MassReg on a
real endpoint, confirm accounts appear in `MassReg.json`, then check one
account from «Существующий» reaches «🟢 В игре» and takes its walk.
