// MassReg against an unreachable endpoint: the worker reports failure, the
// loop records it, stop() finalises lastRun, and the JSON document contains
// exactly the successful accounts (none here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrSupervisor } from '../lib/br-supervisor.mjs';
import { MassReg } from '../lib/br-massreg.mjs';
import { blankBots, upsertAccount } from '../lib/br-store.mjs';

test('MassReg stop finalises lastRun and delivers only registered accounts', { timeout: 120000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wayscase-mr-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const state = { version: 1, users: {} };
  blankBots(state);
  const saves = [];
  const save = async () => { saves.push(JSON.stringify(state.br.settings)); };
  const sup = new BrSupervisor({ state, save, log: () => {}, appDir: process.cwd(), dataDir });
  await sup.init();
  const massreg = new MassReg({ supervisor: sup, db: state, save, log: () => {}, upsertAccount });

  const run = await massreg.start({ ip: '127.0.0.1', port: 1 });
  assert.ok(run?.id);
  // Wait until the first attempt has been recorded as failed.
  for (let tick = 0; tick < 60 && state.br.massreg.run?.consecutiveFailures < 1; tick += 1) {
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const live = massreg.status();
  // Live status plumbing: the panel renderer is invoked on progress changes.
  let renders = 0;
  massreg.attachStatusHandler(() => { renders += 1; });
  massreg.notify(true, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(renders, 1, 'progress hook invoked');
  massreg.notify(false, 60000); // throttled
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(renders, 1, 'throttle suppresses rapid repeats');
  massreg.startStatusTicker();
  assert.ok(massreg.statusTimer, 'ticker armed for the live message');
  massreg.stopStatusTicker();
  assert.equal(massreg.statusTimer, null, 'ticker disarmed');
  massreg.attachStatusHandler(null);

  assert.ok(live.attempts >= 1);
  const stopped = await massreg.stop();
  assert.equal(state.br.massreg.run, null);
  assert.ok(state.br.massreg.lastRun?.attempts >= 1);
  assert.ok(stopped === null || stopped.attempts >= 1);
  const delivered = await massreg.deliver();
  const rows = JSON.parse(await readFile(delivered.file, 'utf8'));
  assert.deepEqual(rows, []);
  assert.match(delivered.caption, /Создано аккаунтов: 0/);
  await massreg.cleanup?.();
  assert.ok(saves.length > 0);
});
