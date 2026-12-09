// «Авто» launches a counted batch: one account every 5 seconds, 1..500.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BrSupervisor } from '../lib/br-supervisor.mjs';
import { blankBots } from '../lib/br-store.mjs';

function makeSupervisor(dir) {
  const state = { version: 1, users: {} };
  blankBots(state);
  const sup = new BrSupervisor({ state, save: async () => {}, log: () => {}, appDir: process.cwd(), dataDir: dir });
  return sup;
}

test('batch validates the count', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wc-batch-'));
  try {
    const sup = makeSupervisor(dir);
    for (const bad of [0, -1, 501, 2.5, 'abc']) {
      const result = await sup.startBatch({ count: bad, ip: '127.0.0.1', port: 1 });
      assert.match(String(result?.error), /от 1 до 500/, `count ${bad} rejected`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('batch launches sequentially with a gap', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wc-batch-'));
  const sup = makeSupervisor(dir);
  const launched = [];
  sup.launch = async spec => {
    launched.push({ ...spec, at: Date.now() });
    return { id: launched.length };
  };
  try {
    const batch = await sup.startBatch({ count: 3, gapSeconds: 0.2, ip: '1.2.3.4', port: 5 });
    assert.ok(!batch.error);
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(launched.length, 3, 'three accounts launched');
    assert.equal(new Set(launched.map(item => item.nick)).size, 3, 'nicks are unique');
    assert.ok(launched.every(item => item.mode === 'auto' && item.port === 5));
    const gaps = launched.slice(1).map((item, index) => item.at - launched[index].at);
    assert.ok(gaps.every(gap => gap >= 150), 'a gap between launches: ' + gaps.join(','));
    assert.equal(sup.batchStatus().running, false, 'batch finished');
    assert.equal(sup.batchStatus().started, 3);
  } finally {
    sup.stopBatch();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stopBatch wins over a pending tick', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wc-batch-'));
  const sup = makeSupervisor(dir);
  let launched = 0;
  sup.launch = async () => ({ id: ++launched });
  try {
    await sup.startBatch({ count: 20, gapSeconds: 0.15, ip: '1.2.3.4', port: 5 });
    await new Promise(resolve => setTimeout(resolve, 200));
    sup.stopBatch();
    const frozen = launched;
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(launched, frozen, 'stopping the queue stops new launches');
    assert.equal(sup.batchStatus().running, false);
  } finally {
    sup.stopBatch();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a running batch can be stopped', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wc-batch-'));
  const sup = makeSupervisor(dir);
  let launched = 0;
  sup.launch = async () => ({ id: ++launched });
  try {
    await sup.startBatch({ count: 50, gapSeconds: 0.1, ip: '1.2.3.4', port: 5 });
    await new Promise(resolve => setTimeout(resolve, 250));
    const stopped = sup.stopBatch();
    const count = launched;
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.ok(stopped);
    assert.equal(launched, count, 'no launches after stop');
    assert.equal(sup.batchStatus().running, false);
  } finally {
    sup.stopBatch();
    await rm(dir, { recursive: true, force: true });
  }
});
