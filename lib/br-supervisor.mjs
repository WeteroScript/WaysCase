// One child process per Black Russia account. The supervisor owns spawn,
// stop, per-bot reconnect loops and reads the worker's state/status files.
import { spawn } from 'node:child_process';
import { generateNick, randomPassword } from './br-names.mjs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const RECONNECT_BASE_SECONDS = 20;
const RECONNECT_MAX_SECONDS = 300;

async function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function processRssKib(pid) {
  try {
    const text = await readFile(`/proc/${pid}/status`, 'utf8');
    const match = text.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

export const AUTO_BATCH_LIMIT = 500;
export const AUTO_BATCH_GAP_SECONDS = 5;

export class BrSupervisor {
  constructor({ state, save, log, appDir, dataDir }) {
    this.db = state;
    this.save = save;
    this.log = log;
    this.appDir = appDir;
    this.dataDir = dataDir;
    this.runs = new Map();   // id -> { child, runDir, entry, stopping, manualStop, restarts, timer, output }
    this.queues = new Map(); // endpoint -> promise
    this.batch = null;       // sequential «Авто» launcher
    this.batchTimer = null;
  }

  get br() {
    return this.db.br;
  }

  async init() {
    await mkdir(path.join(this.dataDir, 'br-runs'), { recursive: true, mode: 0o700 });
    await this.reapOrphans();
  }

  async reapOrphans() {
    const bots = this.br.supervisor.bots;
    for (const [id, entry] of Object.entries(bots)) {
      if (entry.runDir) await rm(entry.runDir, { recursive: true, force: true }).catch(() => {});
      entry.state = 'stopped';
      entry.pid = null;
    }
    await this.save();
  }

  async saveState() {
    this.br.supervisor.updatedAt = new Date().toISOString();
    await this.save();
  }

  // One client per server endpoint at a time, like Bbot's sequential queue.
  async withEndpoint(ip, port, fn) {
    const key = `${ip}:${port}`;
    const previous = this.queues.get(key) || Promise.resolve();
    const next = previous.then(fn, fn);
    this.queues.set(key, next.catch(() => {}));
    try {
      return await next;
    } finally {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }
  }

  async allocateId() {
    const id = this.br.supervisor.nextId || 1;
    this.br.supervisor.nextId = id + 1;
    return id;
  }

  // spec: { mode, ip, port, nick, password, label?, restartOnExit?, reuseId? }
  async start(spec) {
    return this.launch(spec);
  }

  async launch(spec) {
    const id = spec.reuseId || await this.allocateId();
    const runDir = path.join(this.dataDir, 'br-runs', String(id));
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    for (const file of ['state.json', 'status.json', 'result.json', 'control_request.json', 'spawn_request.json']) {
      await rm(path.join(runDir, file), { force: true }).catch(() => {});
    }
    const worker = path.join(this.appDir, 'bot', 'br_worker.py');
    const target = JSON.stringify({ ip: spec.ip, port: spec.port, nick: spec.nick, password: spec.password });
    const env = {
      ...process.env,
      DATA_DIR: this.dataDir,
      BR_KEEPALIVE_SECONDS: String(this.br.settings.walkIntervalSeconds || 600),
      PYTHONUNBUFFERED: '1',
    };
    delete env.BOT_TOKEN;
    delete env.TELEGRAM_BOT_TOKEN;
    const child = spawn('python3', [worker, spec.mode, target, runDir], {
      cwd: this.appDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entry = {
      id,
      mode: spec.mode,
      nick: spec.nick,
      password: spec.password,
      ip: spec.ip,
      port: spec.port,
      label: spec.label || null,
      runDir,
      pid: child.pid || null,
      state: 'starting',
      inWorld: false,
      startedAt: new Date().toISOString(),
      stoppedAt: null,
      exitAt: null,
      restarts: 0,
      lastError: null,
      restartOnExit: spec.restartOnExit !== false,
    };
    this.br.supervisor.bots[id] = entry;
    const run = {
      id, child, runDir, entry, stopping: false, manualStop: false,
      restarts: entry.restarts || 0, timer: null, output: '',
    };
    this.runs.set(id, run);
    const collect = chunk => { run.output = (run.output + chunk.toString('utf8')).slice(-4000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', (code, signal) => this.onExit(run, code, signal));
    child.on('error', error => {
      entry.lastError = 'spawn: ' + error.message;
      this.log('error', 'Worker spawn failed', `bot=${id} ${error.message}`);
    });
    this.log('info', 'Worker started', `bot=${id} mode=${spec.mode} nick=${spec.nick} pid=${child.pid}`);
    await this.saveState();
    return { id, entry };
  }

  async onExit(run, code, signal) {
    const { entry, id } = run;
    this.runs.delete(id);
    entry.state = 'exited';
    entry.pid = null;
    entry.exitCode = code;
    entry.signal = signal || null;
    entry.exitAt = new Date().toISOString();
    const result = await readJson(path.join(run.runDir, 'result.json'));
    if (result) entry.lastResult = result.code;
    if (code !== 0 && run.output.trim()) entry.lastError = run.output.trim().split('\n').slice(-3).join(' | ');
    if (run.manualStop || !entry.restartOnExit) {
      entry.state = 'stopped';
      await this.saveState();
      return;
    }
    run.restarts += 1;
    entry.restarts = run.restarts;
    entry.state = 'restarting';
    const delay = Math.min(RECONNECT_MAX_SECONDS, RECONNECT_BASE_SECONDS * Math.min(run.restarts, 8));
    this.log('warn', 'Worker exited; reconnect scheduled', `bot=${id} code=${code} delay=${delay}s`);
    await this.saveState();
    run.timer = setTimeout(() => {
      this.withEndpoint(entry.ip, entry.port, async () => {
        if (this.runs.has(id) || entry.state === 'stopped') return;
        await this.launch({
          mode: entry.mode, ip: entry.ip, port: entry.port, nick: entry.nick,
          password: entry.password, label: entry.label, restartOnExit: true, reuseId: id,
        });
        this.br.supervisor.bots[id].restarts = run.restarts;
      });
    }, delay * 1000);
    run.timer.unref?.();
  }

  async stop(id, { manual = true } = {}) {
    const entry = this.br.supervisor.bots[id];
    if (!entry) return false;
    const run = this.runs.get(id);
    entry.restartOnExit = false;
    entry.stoppedAt = new Date().toISOString();
    if (run) {
      run.manualStop = manual;
      if (run.timer) clearTimeout(run.timer);
      if (!run.stopping) {
        run.stopping = true;
        run.child.kill('SIGTERM');
        setTimeout(() => {
          if (run.child.exitCode === null) run.child.kill('SIGKILL');
        }, 8000).unref?.();
      }
    }
    entry.state = 'stopped';
    await this.saveState();
    return true;
  }

  async stopAll() {
    const ids = Object.keys(this.br.supervisor.bots).map(Number);
    await Promise.all(ids.map(id => this.stop(id)));
    return ids.length;
  }

  async view(id) {
    const entry = this.br.supervisor.bots[id];
    if (!entry) return null;
    const run = this.runs.get(id);
    const status = entry.runDir ? await readJson(path.join(entry.runDir, 'status.json')) : null;
    const state = entry.runDir ? await readJson(path.join(entry.runDir, 'state.json')) : null;
    const running = Boolean(run && run.child.exitCode === null);
    return {
      ...entry,
      running,
      rssKib: running && entry.pid ? await processRssKib(entry.pid) : null,
      state: state?.state || (running ? 'starting' : entry.state),
      inWorld: Boolean(state?.in_world),
      status,
    };
  }

  async views() {
    const ids = Object.keys(this.br.supervisor.bots).map(Number).sort((a, b) => a - b);
    return Promise.all(ids.map(id => this.view(id)));
  }

  async control(id, job) {
    const entry = this.br.supervisor.bots[id];
    if (!entry || !this.runs.has(id)) return false;
    await writeAtomic(path.join(entry.runDir, 'control_request.json'), JSON.stringify({ ...job, time: Date.now() / 1000 }));
    return true;
  }

  async spawnSelect(id, spawnId) {
    const entry = this.br.supervisor.bots[id];
    if (!entry || !this.runs.has(id)) return false;
    await writeAtomic(path.join(entry.runDir, 'spawn_request.json'), JSON.stringify({ id: spawnId }));
    return true;
  }

  // One account every `gapSeconds`, starting immediately: «Авто» asks for a
  // count, never for a flood of simultaneous registrations.
  async startBatch({ count, gapSeconds = AUTO_BATCH_GAP_SECONDS, ip, port, maxConcurrent = 4, log }) {
    const taken = new Set((this.br.accounts || []).map(item => String(item.nick).toLowerCase()));
    if (this.batch) return { error: 'уже запущено' };
    const total = Number(count);
    if (!Number.isInteger(total) || total < 1 || total > AUTO_BATCH_LIMIT) {
      return { error: 'количество должно быть от 1 до 500' };
    }
    const batch = {
      total, gapSeconds, ip, port, maxConcurrent,
      started: 0, ids: [], startedAt: new Date().toISOString(),
      stoppedAt: null, running: true, nextAt: Date.now(),
    };
    this.batch = batch;
    this.br.supervisor.batch = batch;
    const tick = async () => {
      if (!this.batch || this.batch !== batch || !batch.running) return;
      if (batch.started >= batch.total) {
        batch.running = false;
        batch.stoppedAt = new Date().toISOString();
        this.log('info', 'Batch finished', `started=${batch.started}`);
        await this.saveState();
        return;
      }
      if (this.activeCount() < batch.maxConcurrent) {
        batch.started += 1;
        try {
          const nick = generateNick(taken);
          taken.add(nick.toLowerCase());
          const { id } = await this.launch({
            mode: 'auto', ip: batch.ip, port: batch.port,
            nick, password: randomPassword(), manual: true,
          });
          batch.ids.push(id);
        } catch (error) {
          this.log('warn', 'Batch launch failed', error.message);
        }
        await this.saveState();
        if (typeof log === 'function') log(batch);
      }
      this.batchTimer = setTimeout(() => { void tick(); }, batch.gapSeconds * 1000);
      this.batchTimer.unref?.();
    };
    void tick();
    return batch;
  }

  stopBatch() {
    if (!this.batch) return null;
    this.batch.running = false;
    this.batch.stoppedAt = new Date().toISOString();
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = null;
    const done = { ...this.batch };
    this.batch = null;
    this.br.supervisor.batch = { ...done, running: false };
    return done;
  }

  batchStatus() {
    return this.br.supervisor.batch || null;
  }

  // True while a process is alive or a reconnect is scheduled.
  isActive(id) {
    const entry = this.br.supervisor.bots[id];
    return Boolean(this.runs.get(id) || entry?.state === 'restarting');
  }

  activeCount() {
    return this.runs.size;
  }
}
