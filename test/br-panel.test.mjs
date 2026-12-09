// Owner panel end-to-end against a fake Telegram API: real server.mjs polling
// loop, real supervisor spawns, real worker boot. The game endpoint is
// unreachable on purpose; this proves the flow, not a login to the game.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const owner = 777;
const token = 'local-fixture';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('owner panel: /adm, MassReg start/stop, JSON delivery, settings limits', { timeout: 60000 }, async t => {
  const calls = [];
  let pending = [];
  let messageId = 500;
  const fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = new URL(req.url, 'http://x').pathname.split('/').pop();
    calls.push({ method, payload: body ? JSON.parse(body) : {} });
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (method === 'getMe') return reply({ id: 1, username: 'wayscase_bot' });
    if (method === 'getWebhookInfo') return reply({ url: '' });
    if (method === 'deleteWebhook') return reply(true);
    if (method === 'getUpdates') {
      const batch = pending;
      pending = [];
      if (!batch.length) await sleep(250);
      return reply(batch);
    }
    if (method === 'sendMessage' || method === 'editMessageText') return reply({ message_id: ++messageId });
    if (method === 'sendDocument') return reply({ message_id: ++messageId });
    return reply(true);
  });
  await new Promise(resolve => fake.listen(0, '0.0.0.0', resolve));
  const port = fake.address().port;
  t.after(() => fake.close());

  const dir = await mkdtemp(join(tmpdir(), 'wayscase-panel-'));
  // Six idle bots are seeded before the server starts, so «Остановить всех»
  // really stops several bots and triggers several database saves at once.
  const seedBots = {};
  for (let id = 90; id < 96; id += 1) {
    seedBots[id] = {
      id, nick: 'Stop_' + id, password: '123456', ip: '127.0.0.1', port: 1,
      mode: 'keepalive', state: 'stopped', pid: null, restarts: 0, runDir: null,
    };
  }
  await import('node:fs/promises').then(fs => fs.writeFile(join(dir, 'wayscase-state.json'), JSON.stringify({
    version: 1, users: {}, br: { supervisor: { bots: seedBots, nextId: 100, batch: null } },
  })));
  const preload = join(dir, 'preload.mjs');
  await import('node:fs/promises').then(fs => fs.writeFile(preload, `
    const real = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      const text = String(url);
      if (text.startsWith('https://api.telegram.org/')) {
        return real(text.replace('https://api.telegram.org', 'http://127.0.0.1:${port}'), init);
      }
      if (text.startsWith('https://api.github.com/')) {
        const data = JSON.parse(globalThis.__snapshot ?? '{}');
        data.date = new Date().toISOString().slice(0, 10);
        return Promise.resolve(Response.json(data));
      }
      return Promise.reject(new Error('offline: ' + text));
    };
    globalThis.__snapshot = (await import('node:fs')).readFileSync('lib/fragment-snapshot.json', 'utf8');
  `));
  const child = spawn(process.execPath, ['--import', preload, 'server.mjs'], {
    env: { ...process.env, PORT: '0', DATA_DIR: dir, BOT_TOKEN: token, BR_OWNER_ID: String(owner) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(async () => {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
    await rm(dir, { recursive: true, force: true });
  });
  let origin = null;
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.includes('server listening')) {
      origin = 'http://127.0.0.1:' + line.match(/port=(\d+)/)[1];
      break;
    }
  }
  assert.ok(origin, 'server started');

  const pushText = text => pending.push({ update_id: Date.now() % 1e9, message: {
    message_id: ++messageId, chat: { id: owner, type: 'private' }, from: { id: owner }, text } });
  const pushCallback = data => pending.push({ update_id: Date.now() % 1e9, callback_query: {
    id: 'cb' + Math.random(), from: { id: owner }, data, message: { chat: { id: owner, type: 'private' }, message_id: messageId } } });
  const lastText = () => [...calls].reverse().find(call => call.method === 'editMessageText' || call.method === 'sendMessage')?.payload.text || '';

  await sleep(500);
  pushText('/adm');
  await sleep(700);
  assert.match(lastText(), /Black Russia/);
  // A command must answer with a fresh message, never by rewriting an old one.
  const commandReply = [...calls].reverse().find(call => call.method === 'editMessageText' || call.method === 'sendMessage');
  assert.equal(commandReply.method, 'sendMessage', '/adm replies with a new message');
  const messagesAfterFirst = calls.filter(call => call.method === 'sendMessage').length;
  pushText('/start');
  await sleep(700);
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, messagesAfterFirst + 1,
    '/start sends another new message');
  assert.match(lastText(), /Black Russia/);

  pushCallback('br:accounts');
  await sleep(500);
  assert.match(lastText(), /Существующий/);

  pushCallback('br:massreg');
  await sleep(400);
  pushCallback('br:massreg:start');
  await sleep(400);
  pushText('127.0.0.1 1');
  await sleep(1200);
  assert.match(lastText(), /Идёт регистрация/);
  // The MassReg message must keep being edited while the run is going.
  const liveEditsStart = calls.filter(call => call.method === 'editMessageText'
    && String(call.payload.text).includes('MassReg')).length;
  await sleep(3500);
  const liveEditsEnd = calls.filter(call => call.method === 'editMessageText'
    && String(call.payload.text).includes('MassReg')).length;
  assert.ok(liveEditsEnd > liveEditsStart, `MassReg message refreshed (${liveEditsStart} -> ${liveEditsEnd})`);
  assert.match(lastText(), /Попыток: [1-9]/);

  let health = await (await fetch(origin + '/health')).json();
  assert.equal(health.blackRussia.massreg.running, true);
  assert.equal(health.blackRussia.running, 1);

  // The worker tries 127.0.0.1:1, reports no reply and exits; MassReg records
  // the failure and starts the next account.
  // Wait until MassReg recorded at least one attempt in the database.
  let db = null;
  for (let tick = 0; tick < 40; tick += 1) {
    db = JSON.parse(await readFile(join(dir, 'wayscase-state.json'), 'utf8'));
    if ((db.br.massreg.run?.attempts || 0) >= 1) break;
    await sleep(500);
  }
  assert.ok(db.br.massreg.run.attempts >= 1, 'MassReg recorded an attempt');
  pushCallback('br:massreg:stop');
  for (let tick = 0; tick < 40; tick += 1) {
    db = JSON.parse(await readFile(join(dir, 'wayscase-state.json'), 'utf8'));
    if (db.br.massreg.run === null) break;
    await sleep(500);
  }
  assert.equal(db.br.massreg.run, null);
  assert.ok(db.br.massreg.lastRun.attempts >= 1);
  assert.equal(db.br.massreg.lastRun.accounts.filter(item => !item.failed).length, db.br.massreg.lastRun.created);

  pushCallback('br:settings');
  await sleep(400);
  const before = JSON.parse(await readFile(join(dir, 'wayscase-state.json'), 'utf8')).br.settings.maxBots;
  pushCallback('br:set:max:1');
  await sleep(500);
  const after = JSON.parse(await readFile(join(dir, 'wayscase-state.json'), 'utf8')).br.settings.maxBots;
  assert.equal(after, before + 1);

  pushCallback('br:status');
  await sleep(500);
  assert.match(lastText(), /Статус ботов/);

  // «Остановить всех» with several bots: every stop saved the database at the
  // same time and used to fail with ENOENT on wayscase-state.json.tmp.
  const beforeStopAll = calls.length;
  pushCallback('br:stopall');
  await sleep(4000);
  const stopAllText = calls.slice(beforeStopAll)
    .filter(call => call.method === 'editMessageText' || call.method === 'sendMessage')
    .map(call => String(call.payload.text)).join('\n');
  assert.ok(!/Не удалось выполнить действие/.test(stopAllText), 'stop all reports no error: ' + stopAllText);
  assert.match(stopAllText, /Остановлено ботов/);
  const afterStopAll = JSON.parse(await readFile(join(dir, 'wayscase-state.json'), 'utf8'));
  assert.ok(Object.values(afterStopAll.br.supervisor.bots)
    .filter(entry => entry.id >= 90).every(entry => entry.state === 'stopped'), 'all bots stopped');

  // Non-owner updates never reach the panel.
  pending.push({ update_id: 2, message: { message_id: ++messageId, chat: { id: 999, type: 'private' }, from: { id: 999 }, text: '/adm' } });
  const beforeCalls = calls.length;
  await sleep(600);
  const afterCalls = calls.slice(beforeCalls).filter(call => call.method === 'sendMessage');
  assert.ok(afterCalls.every(call => !String(call.payload.text).includes('Black Russia')));
});
