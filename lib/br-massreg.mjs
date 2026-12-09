// MassReg: register one account at a time, stop on demand, deliver JSON.
//
// Each account is its own worker in `massreg` mode, which exits as soon as
// the game server accepts the registration. A successful account is written
// into the database immediately; MassReg.json contains those same records.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const NAMES = ['Alex', 'Mark', 'Daniel', 'Roman', 'Max', 'Ivan', 'Anton', 'Artem', 'Leon', 'David'];
const MAX_CONSECUTIVE_FAILURES = 3;
const REGISTRATION_TIMEOUT_SECONDS = 300;

function randomNick(taken) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const letters = randomBytes(8).toString('hex').replace(/[^a-z]/g, '');
    const surname = letters.slice(0, 8);
    const nick = `${NAMES[randomBytes(1)[0] % NAMES.length]}_${surname.charAt(0).toUpperCase()}${surname.slice(1)}`;
    if (nick.length <= 32 && !taken.has(nick.toLowerCase())) return nick;
  }
  throw new Error('не удалось сгенерировать уникальный ник');
}

function randomPassword() {
  return String(100000 + (randomBytes(4).readUInt32BE(0) % 900000));
}

export class MassReg {
  constructor({ supervisor, db, save, log, upsertAccount }) {
    this.sup = supervisor;
    this.db = db;
    this.save = save;
    this.log = log;
    this.upsertAccount = upsertAccount;
    this.run = null;
    this.loopPromise = null;
    this.cleanup = null;
    // Live status: the panel registers a renderer and the loop re-draws the
    // MassReg message whenever attempts/created change.
    this.onProgress = null;
    this.lastTick = 0;
    this.statusTimer = null;
    this.statusHandler = null;
  }

  get br() {
    return this.db.br;
  }

  get state() {
    return this.br.massreg.run;
  }

  /** Called by the panel with the function that re-draws the MassReg screen. */
  attachStatusHandler(handler) {
    this.statusHandler = handler || null;
  }

  /** Re-draw the live message at most once every `minMs` milliseconds. */
  notify(force = false, minMs = 2000) {
    const handler = this.statusHandler;
    if (!handler) return;
    const now = Date.now();
    if (!force && now - this.lastTick < minMs) return;
    this.lastTick = now;
    Promise.resolve()
      .then(() => handler())
      .catch(error => this.log('warn', 'MassReg status update failed', error.message));
  }

  startStatusTicker(handler) {
    this.stopStatusTicker();
    this.statusHandler = handler || this.statusHandler;
    this.statusTimer = setInterval(() => this.notify(true, 0), 3000);
    if (typeof this.statusTimer.unref === 'function') this.statusTimer.unref();
  }

  stopStatusTicker() {
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
  }

  async start({ ip, port }) {
    if (this.run) return { error: 'уже запущено' };
    if (this.sup.activeCount() >= (this.br.settings.maxBots || 8)) {
      return { error: 'достигнут лимит одновременных ботов' };
    }
    const run = {
      id: randomBytes(4).toString('hex'),
      ip, port,
      startedAt: new Date().toISOString(),
      stoppedAt: null,
      created: 0,
      attempts: 0,
      consecutiveFailures: 0,
      active: true,
      lastNick: null,
      lastError: null,
      accounts: [],
    };
    this.br.massreg.run = run;
    this.br.massreg.stopRequested = false;
    this.run = run;
    await this.save();
    this.log('info', 'MassReg started', `endpoint=${ip}:${port}`);
    this.notify(true, 0);
    this.loopPromise = this.loop(run)
      .catch(error => {
        run.lastError = error.message;
        this.log('error', 'MassReg loop failed', error.stack || error.message);
      })
      .finally(async () => {
        run.active = false;
        run.stoppedAt = run.stoppedAt || new Date().toISOString();
        this.br.massreg.lastRun = run;
        this.run = null;
        await this.save();
        this.notify(true, 0);
      });
    return run;
  }

  async loop(run) {
    const taken = new Set(this.br.accounts.map(item => item.nick.toLowerCase()));
    while (run.active && !this.br.massreg.stopRequested) {
      if (this.sup.activeCount() >= (this.br.settings.maxBots || 8)) {
        run.lastError = 'лимит одновременных ботов достигнут';
        break;
      }
      const nick = randomNick(taken);
      const password = randomPassword();
      taken.add(nick.toLowerCase());
      run.attempts += 1;
      run.lastNick = nick;
      run.stage = 'запуск';
      await this.save();
      this.notify(true, 0);
      const { id } = await this.sup.start({
        mode: 'massreg', ip: run.ip, port: run.port, nick, password,
        label: 'MassReg', restartOnExit: false,
      });
      run.stage = 'регистрация';
      await this.save();
      this.notify(true, 0);
      const outcome = await this.waitFor(id);
      await this.sup.stop(id);
      if (!run.active) break;
      if (outcome.ok) {
        const record = {
          nick, password, ip: run.ip, port: run.port,
          createdAt: new Date().toISOString(), source: 'massreg',
        };
        this.upsertAccount(this.br, record);
        run.created += 1;
        run.consecutiveFailures = 0;
        run.lastError = null;
        run.accounts.push(record);
        this.log('info', 'MassReg account registered', `nick=${nick} total=${run.created}`);
        run.stage = 'готово';
      } else {
        run.consecutiveFailures += 1;
        run.lastError = outcome.error || 'воркер завершился без результата';
        this.log('warn', 'MassReg attempt failed', `nick=${nick} reason=${run.lastError}`);
        run.stage = 'неудача';
      }
      await this.save();
      this.notify(true, 0);
      if (run.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        run.lastError = `остановлено после ${MAX_CONSECUTIVE_FAILURES} неудач подряд`;
        break;
      }
    }
    run.active = false;
  }

  async waitFor(id) {
    const deadline = Date.now() + REGISTRATION_TIMEOUT_SECONDS * 1000;
    const entry = this.sup.br.supervisor.bots[id];
    while (Date.now() < deadline) {
      if (!this.sup.isActive(id)) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (!entry) return { ok: false, error: 'запись бота не найдена' };
    try {
      const result = JSON.parse(await readFile(path.join(entry.runDir, 'result.json'), 'utf8'));
      return result.code === 0
        ? { ok: true }
        : { ok: false, error: entry.lastError || `воркер вышел с кодом ${result.code}` };
    } catch {
      return { ok: false, error: entry.lastError || 'воркер не оставил результата (тайм-аут регистрации)' };
    }
  }

  async stop() {
    const run = this.br.massreg.run;
    if (!run || !run.active) return null;
    this.br.massreg.stopRequested = true;
    const ids = Object.keys(this.sup.br.supervisor.bots)
      .map(Number)
      .filter(id => this.sup.br.supervisor.bots[id]?.label === 'MassReg'
        && this.sup.br.supervisor.bots[id]?.state !== 'stopped');
    await Promise.all(ids.map(id => this.sup.stop(id)));
    if (this.loopPromise) await this.loopPromise;
    this.br.massreg.stopRequested = false;
    run.active = false;
    run.stoppedAt = run.stoppedAt || new Date().toISOString();
    this.br.massreg.lastRun = run;
    this.br.massreg.run = null;
    await this.save();
    this.notify(true, 0);
    return run;
  }

  status() {
    const run = this.br.massreg.run;
    const last = this.br.massreg.lastRun;
    return {
      running: Boolean(run?.active),
      created: run?.created || 0,
      attempts: run?.attempts || 0,
      lastNick: run?.lastNick || null,
      lastError: run?.lastError || null,
      startedAt: run?.startedAt || null,
      stage: run?.stage || null,
      ip: run?.ip || last?.ip || null,
      port: run?.port || last?.port || null,
      accounts: run?.accounts?.length || 0,
      last: last
        ? { created: last.created || 0, attempts: last.attempts || 0, stoppedAt: last.stoppedAt || null }
        : null,
    };
  }

  async write(rows, name, caption) {
    const dir = await mkdtemp(path.join(tmpdir(), 'wayscase-massreg-'));
    const file = path.join(dir, name);
    await writeFile(file, JSON.stringify(rows, null, 2), 'utf8');
    this.cleanup = async () => {
      await rm(dir, { recursive: true, force: true });
      this.cleanup = null;
    };
    return { file, caption, rows };
  }

  async deliver() {
    const finished = this.br.massreg.lastRun || this.state;
    const rows = (finished?.accounts || []).filter(item => !item.failed)
      .map(({ nick, password, ip, port }) => ({ nick, password, ip, port }));
    const caption = finished
      ? `MassReg ${finished.ip}:${finished.port}\nСоздано аккаунтов: ${finished.created}\nПопыток: ${finished.attempts}`
      : 'MassReg: данных пока нет';
    return this.write(rows, 'MassReg.json', caption);
  }

  async deliverAccounts() {
    const rows = this.br.accounts.map(({ nick, password, ip, port }) => ({ nick, password, ip, port }));
    return this.write(rows, 'accounts.json', `Аккаунты WaysCase: ${rows.length}`);
  }
}
