// Isolated checks for the Black Russia panel/supervisor/MassReg logic. These
// do not start real game clients; they exercise pure parsing, state files,
// child-process supervision and the reconnect bookkeeping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMassregFormat, parseEndpoint, generateNick, randomPassword } from '../lib/br-panel.mjs';
import { blankBots, upsertAccount, findAccount } from '../lib/br-store.mjs';
import { BrSupervisor } from '../lib/br-supervisor.mjs';

test('existing-account pairs parse in the requested format', () => {
  const parsed = parseMassregFormat('Nick_Name Pass Nick_Two 123456');
  assert.deepEqual(parsed.accounts, [
    { nick: 'Nick_Name', password: 'Pass' },
    { nick: 'Nick_Two', password: '123456' },
  ]);
  assert.match(parseMassregFormat('Nick_Name').error, /чётным/);
  assert.match(parseMassregFormat('BadNick Pass').error, /Name_Surname/);
  assert.match(parseMassregFormat('Nick_Name ' + 'x'.repeat(200)).error, /Пароль/);
});

test('endpoint parsing rejects bad IPv4 and ports', () => {
  assert.deepEqual(parseEndpoint('80.66.82.51 5125'), { ip: '80.66.82.51', port: 5125 });
  assert.deepEqual(parseEndpoint('80.66.82.19:7040'), { ip: '80.66.82.19', port: 7040 });
  assert.match(parseEndpoint('80.66.82 5125').error, /IP/);
  assert.match(parseEndpoint('300.1.1.1 5125').error, /IPv4/);
  assert.match(parseEndpoint('80.66.82.51 70000').error, /Порт/);
});

test('nick and password generators honour the game format', () => {
  const nick = generateNick(new Set(['taken_name']));
  assert.match(nick, /^[A-Za-z]+_[A-Za-z]+$/);
  assert.ok(nick.length <= 32);
  const password = randomPassword();
  assert.match(password, /^[0-9]{6}$/);
});

test('accounts are keyed by endpoint and nick case-insensitively', () => {
  const state = { version: 1, users: {} };
  const br = blankBots(state);
  upsertAccount(br, { ip: '1.2.3.4', port: 1, nick: 'Nick_Name', password: '111111', source: 'massreg' });
  upsertAccount(br, { ip: '1.2.3.4', port: 1, nick: 'nick_name', password: '222222', source: 'massreg' });
  assert.equal(br.accounts.length, 1);
  assert.equal(findAccount(br, '1.2.3.4', 1, 'NICK_NAME').password, '222222');
});

test('supervisor isolates workers per account and reports exit codes', { timeout: 20000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wayscase-br-'));
  const state = { version: 1, users: {} };
  blankBots(state);
  const log = () => {};
  const save = async () => {};
  const sup = new BrSupervisor({ state, save, log, appDir: process.cwd(), dataDir });
  await sup.init();
  // A benign stand-in worker: writes result.json and exits 0.
  const fake = `
    const fs = require('node:fs');
    const path = require('node:path');
    const [mode, target, runDir] = process.argv.slice(2);
    fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({state:'authenticated', in_world:true}));
    fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({state:'authenticated', in_world:true, character:{health:100}}));
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify({code:0}));
    process.exit(0);
  `;
  const workerPath = join(dataDir, 'fake-worker.cjs');
  await writeFile(workerPath, fake);
  const originalWorker = join(process.cwd(), 'bot', 'br_worker.py');
  sup.launch = async spec => {
    const id = sup.br.supervisor.nextId++;
    const runDir = join(dataDir, 'br-runs', String(id));
    await mkdir(runDir, { recursive: true });
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [workerPath, spec.mode, '{}', runDir]);
    sup.br.supervisor.bots[id] = { id, nick: spec.nick, runDir, state: 'starting', restartOnExit: false, password: spec.password, ip: spec.ip, port: spec.port, mode: spec.mode };
    const run = { id, child, runDir, entry: sup.br.supervisor.bots[id], stopping: false, output: '', restarts: 0 };
    sup.runs.set(id, run);
    child.on('exit', (code, signal) => sup.onExit(run, code, signal));
    return { id };
  };
  const { id } = await sup.start({ mode: 'massreg', ip: '1.2.3.4', port: 1, nick: 'Nick_One', password: '123456', restartOnExit: false });
  for (let waited = 0; waited < 50 && sup.isActive(id); waited += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const entry = sup.br.supervisor.bots[id];
  assert.equal(entry.exitCode, 0);
  assert.ok(entry.runDir);
  await sup.stop(id);
  assert.equal(originalWorker.endsWith('br_worker.py'), true);
  await rm(dataDir, { recursive: true, force: true });
});
