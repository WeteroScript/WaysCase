// Regression test for
//   ENOENT: no such file or directory, rename
//   '/app/data/wayscase-state.json.tmp' -> '/app/data/wayscase-state.json'
// "Остановить всех" stopped several bots at once, each stop saved the
// database, and every save wrote the same `.tmp` file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serializeWrites, writeFileAtomic } from '../lib/br-atomic.mjs';

test('concurrent saves never collide on the temp file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wc-atomic-'));
  const file = path.join(dir, 'wayscase-state.json');
  try {
    await Promise.all(Array.from({ length: 40 }, (_, index) => serializeWrites(
      () => writeFileAtomic(file, JSON.stringify({ index }), { mode: 0o600 }),
    )));
    const left = (await readdir(dir)).filter(name => name !== 'wayscase-state.json');
    assert.deepEqual(left, [], 'no temp files left behind');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.index, 39, 'last queued snapshot wins');

    // Unsynchronised writers still cannot clash: each uses its own temp name.
    await Promise.all(Array.from({ length: 25 }, (_, index) => writeFileAtomic(
      file, JSON.stringify({ index }), { mode: 0o600 },
    )));
    assert.deepEqual((await readdir(dir)).filter(name => name !== 'wayscase-state.json'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed write leaves the previous database intact', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wc-atomic-'));
  const file = path.join(dir, 'wayscase-state.json');
  try {
    await writeFile(file, JSON.stringify({ ok: true }));
    // A directory cannot be written as a file: the rename must never happen.
    await assert.rejects(writeFileAtomic(path.join(dir, 'missing-dir', 'x.json'), 'data'));
    assert.equal(await readFile(file, 'utf8'), JSON.stringify({ ok: true }));
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), [],
      'failed attempts clean up their temp file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
