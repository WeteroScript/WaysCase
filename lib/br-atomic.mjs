// Atomic JSON writes for the shared state file.
//
// Every save goes through one queue and one temp file per process, so two
// concurrent saves (e.g. «Остановить всех» stopping several bots at once) can
// never race on the same `.tmp` name or rename a half-written file.
import { rename, rm, writeFile } from 'node:fs/promises';

let queue = Promise.resolve();
let counter = 0;

export function serializeWrites(task) {
  const next = queue.then(task, task);
  queue = next.then(() => {}, () => {});
  return next;
}

export async function writeFileAtomic(file, data, options = {}) {
  counter += 1;
  const temp = `${file}.${process.pid}.${counter}.tmp`;
  try {
    await writeFile(temp, data, options);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
