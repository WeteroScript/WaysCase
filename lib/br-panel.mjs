// Owner-only Black Russia panel inside the WaysCase Telegram bot.
// All menus are inline keyboards; bots live in the supervisor and survive
// menu edits. Telegram polling belongs to the main server, this module only
// answers updates addressed to the owner.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { NAMES, generateNick, randomPassword } from './br-names.mjs';

export { generateNick, randomPassword };

const STATE_LABELS = {
  starting: 'запуск',
  connecting: 'подключение',
  submitted: 'регистрация отправлена, ждём игровые данные',
  authenticated: 'вход подтверждён протоколом',
  disconnected: 'соединение потеряно',
  connection_failed: 'не удалось подключиться',
  nickname_taken: 'ник уже занят',
  registration_required: 'сервер требует регистрацию',
  error: 'ошибка движка',
  stopped: 'остановлен',
  exited: 'процесс завершился',
  restarting: 'перезапуск',
  handshake_timeout: 'тайм-аут рукопожатия',
  transport_error: 'ошибка транспорта',
  server_timeout: 'сервер перестал отвечать',
  kicked: 'сервер разорвал соединение',
};

const STATIONS = {
  'Лыткарино': [-2422.01, 200.9, 26.13],
  'Нижегородск': [-2669.75, 2007.16, 11.24],
  'Южный Нижегородск': [-2155.85, 1559.76, 9.88],
  'Батырево': [1807.63, 2517.39, 13.79],
  'Южный': [2741.89, -2448.91, 21.81],
  'Арзамас': [843.65, 794.79, 12.47],
};

function kb(rows) {
  return {
    inline_keyboard: rows.filter(row => row && row.length)
      .map(row => row.map(([text, data]) => ({ text, callback_data: data }))),
  };
}

function esc(text) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function clip(value, limit = 3600) {
  return value.length > limit ? value.slice(0, limit) + '\n… [сокращено]' : value;
}

export function parseMassregFormat(text) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length % 2 !== 0) {
    return { error: 'Нужны пары: Nick_Name Pass Nick_Name Pass… Количество слов должно быть чётным.' };
  }
  const accounts = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const nick = tokens[i];
    const password = tokens[i + 1];
    if (!/^[A-Za-z]+_[A-Za-z]+$/.test(nick) || nick.length > 32) {
      return { error: `Ник «${nick}» не в формате Name_Surname (до 32 символов).` };
    }
    if (password.length < 1 || password.length > 128) {
      return { error: `Пароль для ${nick}: от 1 до 128 символов.` };
    }
    accounts.push({ nick, password });
  }
  return { accounts };
}

export function parseEndpoint(text) {
  const match = String(text || '').trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})[:\s]+(\d{1,5})$/);
  if (!match) return { error: 'Формат: IP и порт, например 80.66.82.51 5125.' };
  const octets = match[1].split('.').map(Number);
  if (octets.some(value => value > 255)) return { error: 'Некорректный IPv4-адрес.' };
  const port = Number(match[2]);
  if (!(port >= 1 && port <= 65535)) return { error: 'Порт должен быть от 1 до 65535.' };
  return { ip: match[1], port };
}

// The bot is in the game while the tutorial skip is still running; that is
// not a problem and must not look like one.
function isTutorialPending(status) {
  const stage = String(status?.tutorial || '');
  const trace = Array.isArray(status?.tutorial_trace) ? status.tutorial_trace.join(' ') : '';
  const skipped = /Пропуск: выбран пункт|прекращено|обучение пройдено/i.test(trace);
  return Boolean(stage) && stage !== 'idle' && !skipped;
}

function shortTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '');
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export class BrPanel {
  constructor({ botToken, ownerId, supervisor, massreg, db, save, log }) {
    this.token = botToken;
    this.ownerId = String(ownerId || '');
    this.sup = supervisor;
    this.massreg = massreg;
    this.db = db;
    this.save = save;
    this.log = log;
    this.session = new Map();
    this.lastMessage = new Map();
  }

  get enabled() {
    return Boolean(this.ownerId) && Boolean(this.token);
  }

  isOwner(user) {
    return this.enabled && Boolean(user) && String(user.id) === this.ownerId;
  }

  sessionFor(chatId) {
    const key = String(chatId);
    if (!this.session.has(key)) this.session.set(key, { step: null, data: {} });
    return this.session.get(key);
  }

  // -- Telegram transport ------------------------------------------------
  async api(method, payload) {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      const error = new Error(`${method}: ${data?.description || response.status}`);
      error.code = data?.error_code;
      throw error;
    }
    return data.result;
  }

  async send(chatId, text, markup, extra = {}) {
    const body = { ...extra, text };
    if (markup) body.reply_markup = markup;
    try {
      const sent = await this.api('sendMessage', { chat_id: chatId, disable_web_page_preview: true, ...body });
      if (sent?.message_id) this.lastMessage.set(String(chatId), sent.message_id);
      return sent;
    } catch (error) {
      this.log('error', 'Telegram send failed', error.message);
      return null;
    }
  }

  async sendScreen(chatId, payload) {
    return this.send(chatId, payload.text, payload.markup, { parse_mode: 'HTML' });
  }

  async edit(chatId, text, markup, extra = {}) {
    const previous = this.lastMessage.get(String(chatId));
    const body = { ...extra, text };
    if (markup) body.reply_markup = markup;
    if (previous) {
      try {
        await this.api('editMessageText', { chat_id: chatId, message_id: previous, ...body });
        return;
      } catch (error) {
        const reason = String(error.message).toLowerCase();
        if (reason.includes('message is not modified')) return;
      }
    }
    try {
      const sent = await this.api('sendMessage', { chat_id: chatId, disable_web_page_preview: true, ...body });
      if (sent?.message_id) this.lastMessage.set(String(chatId), sent.message_id);
    } catch (error) {
      this.log('error', 'Telegram send failed', error.message);
    }
  }

  async screen(chatId, payload) {
    await this.edit(chatId, payload.text, payload.markup, { parse_mode: 'HTML' });
  }

  async sendDocument(chatId, file, caption) {
    const data = await readFile(file);
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('caption', caption.slice(0, 1000));
    form.set('document', new Blob([data], { type: 'application/json' }), path.basename(file));
    const response = await fetch(`https://api.telegram.org/bot${this.token}/sendDocument`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(60000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok) {
      this.log('error', 'Telegram sendDocument failed', payload?.description || String(response.status));
      return false;
    }
    return true;
  }

  // -- screens -----------------------------------------------------------
  renderMain() {
    return {
      text: '🤖 <b>Black Russia</b>\n\n'
        + '👤 Аккаунты — Авто и Существующий вход\n'
        + '📥 MassReg — регистрация по IP и порту\n'
        + '📊 Статус — боты, управление, логи\n'
        + '⚙️ Настройки — ветка Bbot без прокси',
      markup: kb([
        [['👤 Аккаунты', 'br:accounts'], ['🧾 Мои аккаунты', 'br:my']],
        [['📥 MassReg', 'br:massreg']],
        [['📊 Статус', 'br:status'], ['⚙️ Настройки', 'br:settings']],
        [['🛑 Остановить всех', 'br:stopall']],
      ]),
    };
  }

  renderAccounts() {
    return {
      text: '👤 <b>Аккаунты</b>\n\n'
        + '🤖 <b>Авто</b> — новый аккаунт: ник и шестизначный пароль генерируются, '
        + 'регистрация в игре, затем пропуск обучения «дяди Славы».\n\n'
        + '👤 <b>Существующий</b> — вход по нику и паролю (пары <code>Nick_Name Pass Nick_Name Pass</code>), '
        + 'пропуск обучения, если оно есть, и случайные 5 шагов каждые 10 минут.',
      markup: kb([
        [['🤖 Авто', 'br:auto']],
        [['👤 Существующий', 'br:existing']],
        [['↩ Назад', 'br:menu']],
      ]),
    };
  }

  async renderStatus(page = 0) {
    const views = await this.sup.views();
    const active = views.filter(item => item.running);
    const inWorld = views.filter(item => item.inWorld);
    const perPage = 20;
    const lastPage = Math.max(0, Math.ceil(views.length / perPage) - 1);
    const safePage = Math.min(Math.max(0, page), lastPage);
    const slice = views.slice(safePage * perPage, (safePage + 1) * perPage);
    const rows = slice.map(item => {
      const icon = item.inWorld ? '🟢' : item.running ? '🟡' : '🔴';
      return [[`${icon} #${item.id} — ${item.nick}`, `br:bot:${item.id}:status`]];
    });
    const nav = [];
    if (safePage > 0) nav.push(['◀', `br:status:${safePage - 1}`]);
    if (safePage < lastPage) nav.push(['▶', `br:status:${safePage + 1}`]);
    if (nav.length) rows.push(nav);
    rows.push([['🔄 Обновить', `br:status:${safePage}`], ['↩ Назад', 'br:menu']]);
    const lines = [
      '📊 <b>Статус ботов</b>', '',
      `Запущено процессов: ${active.length}`,
      `🟢 В игре (получены игровые данные): ${inWorld.length}`,
      `Ожидают входа: ${active.length - inWorld.length}`,
      `Всего записей: ${views.length}`,
    ];
    if (!views.length) lines.push('', 'Боты ещё не запускались.');
    if (lastPage) lines.push(`Страница ${safePage + 1}/${lastPage + 1}`);
    return { text: lines.join('\n'), markup: kb(rows) };
  }

  nearestStation(coords) {
    let best = null;
    for (const [name, point] of Object.entries(STATIONS)) {
      const distance = Math.hypot(coords[0] - point[0], coords[1] - point[1]);
      if (!best || distance < best[1]) best = [name, distance];
    }
    if (!best) return null;
    return best[1] <= 500
      ? `${best[0]} (~${Math.round(best[1])} м)`
      : `вне вокзалов (ближайший — ${best[0]}, ${Math.round(best[1])} м)`;
  }

  async renderBot(id) {
    const view = await this.sup.view(id);
    if (!view) return { text: 'Бот не найден.', markup: kb([[['↩ Статус', 'br:status']]]) };
    const status = view.status || {};
    const character = status.character || {};
    const coords = Array.isArray(character.position) ? character.position : status.position;
    const station = Array.isArray(coords) && coords.length === 3 ? this.nearestStation(coords) : null;
    const lines = [
      `🤖 <b>Бот #${view.id}</b>`,
      `Ник: <code>${esc(view.nick)}</code>`,
      `Пароль: <tg-spoiler>${esc(view.password)}</tg-spoiler>`,
      `Сервер: ${esc(view.ip)}:${view.port}`,
      `Режим: ${view.mode}`,
      '',
      '🌐 Подключение',
      view.inWorld
        ? '🟢 В игре — сервер присылает игровые данные'
        : view.running
          ? `🟡 ${STATE_LABELS[status.state || view.state] || status.state || view.state}`
          : `🔴 ${STATE_LABELS[view.state] || view.state}`,
      ...(view.inWorld && isTutorialPending(status)
        ? [`🎓 Пропуск обучения: ${esc(status.tutorial || 'в работе')}`
          + (status.tutorial_task ? ` — «${esc(status.tutorial_task)}»` : '')]
        : []),
      `Перезапусков: ${view.restarts || 0}`,
      `RAM (RSS): ${view.rssKib ? (view.rssKib / 1024).toFixed(1) + ' МиБ' : 'нет данных'}`,
    ];
    const cbt2 = status.cbt2;
    if (cbt2?.enabled) {
      lines.push(`🎯 CBT2: версия ${cbt2.version ?? '—'} (${esc(cbt2.source || 'авто')}), `
        + `профиль «${esc(cbt2.variant || '—')}»`
        + (cbt2.whitelist ? `, whitelist ${esc(cbt2.whitelist)}` : '')
        + (cbt2.rejections ? `, отказов версии: ${cbt2.rejections}` : ''));
    } else if (cbt2 && cbt2.enabled === false) {
      lines.push('🎯 CBT2: не нужен для этого сервера');
    }
    if (station) lines.push(`Вокзал: ${station}`);
    if (character.health !== undefined && character.health !== null) {
      lines.push(`Здоровье: ${character.health}, баланс: ${character.money}`);
    }
    const shuffle = status.shuffle;
    const mode = status.mode || view.mode;
    if (mode === 'keepalive' || mode === 'existing') {
      lines.push('', '🚶 Шаги и «!»');
      if (shuffle) {
        lines.push(`Каждые ${Math.round(shuffle.every)} с, следующий через ${shuffle.next_in} с`);
        const last = shuffle.last;
        if (last && typeof last === 'object') {
          const parts = [last.result];
          if (last.direction) parts.push(`${last.direction} ${last.distance} м`);
          if (last.chat) parts.push(`«${last.chat}» в чат`);
          lines.push(`Последний: ${esc(parts.join(', '))}`);
        }
      } else {
        lines.push('данных пока нет');
      }
    }
    if (status.repeat_debug) {
      const debug = status.repeat_debug;
      lines.push('', `🔁 Повтор текста: ${status.repeat_target || 'выкл'}`,
        `видел ${debug.seen}, сопоставил ${debug.matched}, отправил ${debug.sent}`);
    }
    const failures = [];
    if (status.failure) failures.push(`${status.failure.stage || status.failure.code}: ${status.failure.reason}`);
    if (view.lastError) failures.push(view.lastError);
    if (failures.length) lines.push('', failures.slice(-3).map(item => '⚠️ ' + esc(item)).join('\n'));
    const events = (status.events || []).slice(-5);
    if (events.length) lines.push('', events.map(item => '📋 ' + esc(item)).join('\n'));
    const rows = [[['🔄 Обновить', `br:bot:${view.id}:status`], ['📋 Логи', `br:bot:${view.id}:logs`]]];
    if (view.running) {
      rows.push([['🎮 Управление', `br:bot:${view.id}:control`]]);
      rows.push([['⏹ Остановить', `br:bot:${view.id}:stop`], ['⏹ Все', 'br:stopall']]);
      if (Array.isArray(status.spawn_options)) {
        for (const option of status.spawn_options.slice(0, 6)) {
          if (Number.isInteger(option)) rows.push([[`Спавн ${option}`, `br:bot:${view.id}:spawn:${option}`]]);
        }
      }
    }
    rows.push([['↩ Статус', 'br:status'], ['↩ Меню', 'br:menu']]);
    return { text: lines.join('\n'), markup: kb(rows) };
  }

  async renderBotLogs(id) {
    const view = await this.sup.view(id);
    if (!view) return { text: 'Бот не найден.', markup: kb([[['↩ Статус', 'br:status']]]) };
    const status = view.status || {};
    const body = [
      (status.events || []).join('\n') || 'Событий пока нет.',
      '',
      '— журнал движка —',
      (status.engine_log || []).join('\n') || 'нет строк',
    ].join('\n');
    return {
      text: `📋 <b>Логи #${id} ${esc(view.nick)}</b>\n<pre>${esc(clip(body))}</pre>`,
      markup: kb([[['↩ К боту', `br:bot:${id}:status`], ['↩ Статус', 'br:status']]]),
    };
  }

  renderControl(id) {
    return {
      text: `🎮 <b>Управление #${id}</b>\nДействие ставится в очередь; результат — в логах бота.`,
      markup: kb([
        [['💬 Чат / команды', `br:bot:${id}:chat`], ['🚶 Ходьба', `br:bot:${id}:walk`]],
        [['🛑 Стоп движения', `br:bot:${id}:halt`], ['📍 Координаты', `br:bot:${id}:coords`]],
        [['📋 Диалоги', `br:bot:${id}:dialog`], ['👤 Персонаж', `br:bot:${id}:character`]],
        [['👥 Игроки', `br:bot:${id}:players`], ['🎒 Инвентарь', `br:bot:${id}:inventory`]],
        [['🚶 Идти за ником', `br:bot:${id}:follow`], ['🔁 Повтор текста', `br:bot:${id}:repeat`]],
        [['↩ К боту', `br:bot:${id}:status`], ['↩ Меню', 'br:menu']],
      ]),
    };
  }

  renderSettings() {
    const settings = this.db.br.settings;
    const texts = Array.isArray(settings.autoTexts) ? settings.autoTexts : [];
    return {
      text: [
        '⚙️ <b>Настройки</b>', '',
        'Прокси: убраны из панели — боты идут напрямую.',
        `Лимит одновременных ботов: ${settings.maxBots}`,
        `Шаг и «!» каждые: ${settings.walkIntervalSeconds} с`,
        `Автотекст: ${texts.length ? `${texts.length} шт., каждые ${settings.autoTextInterval} с` : 'выключен'}`,
        `Версия клиента (4 сервера): ${settings.versionOverride ? 'вручную ' + settings.versionOverride : 'авто (brvercheck cbt2)'}`,
        '',
        'Изменения применяются к следующему запуску, текущие подключения не меняются.',
      ].join('\n'),
      markup: kb([
        [['➖ Лимит', 'br:set:max:-1'], [`Лимит: ${settings.maxBots}`, 'br:set:noop'], ['➕ Лимит', 'br:set:max:1']],
        [['⏱ Шаг и «!»', 'br:set:walk'], ['🧩 Версия клиента', 'br:set:version']],
        [['📝 Автотексты', 'br:set:texts'], ['🗑 Очистить тексты', 'br:set:texts:clear']],
        [['↩ Назад', 'br:menu']],
      ]),
    };
  }

  attachMassregLive(chatId) {
    this.massregChatId = chatId;
    this.massreg.attachStatusHandler(async () => {
      // A finished run must not keep editing the message every few seconds.
      if (!this.massreg.state) this.massreg.stopStatusTicker();
      await this.screen(chatId, this.renderMassreg());
    });
    this.massreg.startStatusTicker();
  }

  renderAuto() {
    const batch = this.sup.batchStatus();
    const views = this.autoViews || [];
    const running = Boolean(batch?.running);
    const lines = ['🤖 <b>Авто — пакетный запуск</b>', ''];
    if (!batch) {
      lines.push('⚪ Не запущено');
    } else {
      lines.push(
        `Сервер: <code>${esc(`${batch.ip}:${batch.port}`)}</code>`,
        `Запущено аккаунтов: <b>${batch.started}</b> из ${batch.total}`,
        `Осталось: ${Math.max(0, batch.total - batch.started)}`,
        `Интервал: ${batch.gapSeconds} с на аккаунт`,
        running ? '🟢 Идёт запуск' : `⚪ Завершено${batch.stoppedAt ? ' ' + esc(shortTime(batch.stoppedAt)) : ''}`,
      );
      const inWorld = views.filter(item => item.inWorld).length;
      const tutorial = views.filter(item => item.running && !item.inWorld
        && String(item.status?.tutorial || '') !== '').length;
      if (views.length) {
        lines.push('', `В игре: ${inWorld}, подключились: ${views.filter(item => item.running).length}, `
          + `в обучении: ${tutorial}`);
      }
      const failed = views.filter(item => item.lastError);
      if (failed.length) {
        const last = failed.slice(-1)[0];
        lines.push('', `⚠️ Ошибка у #${last.id}: ${esc(String(last.lastError).slice(0, 160))}`);
      }
    }
    const rows = running
      ? [[['🔄 Обновить', 'br:auto:status']], [['⏹ Остановить всех', 'br:stopall']], [['↩ Меню', 'br:menu']]]
      : [[['▶ Запустить ещё', 'br:auto']], [['📊 Статус ботов', 'br:status']], [['↩ Меню', 'br:menu']]];
    return { text: lines.join('\n'), markup: kb(rows) };
  }

  async refreshAuto(chatId) {
    const batch = this.sup.batchStatus();
    if (batch?.running) {
      this.autoViews = (await this.sup.views()).filter(item => batch.ids.includes(item.id));
    } else if (this.autoTicker) {
      clearInterval(this.autoTicker);
      this.autoTicker = null;
    }
    try {
      await this.screen(chatId, this.renderAuto());
    } catch (error) {
      this.log('warn', 'Авто status update failed', error.message);
    }
  }

  renderMassreg() {
    const status = this.massreg.status();
    const lines = ['📥 <b>MassReg</b>', ''];
    if (status.running) {
      const stage = status.stage ? ` (${esc(status.stage)})` : '';
      lines.push(
        '🟢 <b>Идёт регистрация</b>',
        `Сервер: <code>${esc(`${status.ip || '—'}:${status.port || '—'}`)}</code>`,
        `Создано аккаунтов: <b>${status.created}</b>`,
        `Попыток: ${status.attempts}`,
        `Сейчас: ${esc(status.lastNick || '—')}${stage}`,
        `Записей в JSON: ${status.accounts}`,
      );
      if (status.startedAt) lines.push(`Начало: ${esc(shortTime(status.startedAt))}`);
      lines.push('', 'Обновляется автоматически. После каждого аккаунта бот выходит из игры и пишет JSON.');
    } else {
      lines.push(
        '⚪ Не запущено',
        '',
        'Создаёт аккаунты по одному: новый ник и пароль, регистрация в игре, выход сразу после '
          + 'принятия регистрации и запись в базу. Следующий аккаунт — только после завершения предыдущего.',
      );
      if (status.last) {
        lines.push(
          '',
          `Прошлый запуск: создано <b>${status.last.created}</b>, попыток ${status.last.attempts}`
            + (status.last.stoppedAt ? `, остановлен ${esc(shortTime(status.last.stoppedAt))}` : ''),
        );
      }
    }
    if (status.lastError) lines.push('', `⚠️ ${esc(status.lastError)}`);
    const rows = status.running
      ? [
        [['⏹ Остановить и прислать JSON', 'br:massreg:stop']],
        [['🔄 Обновить', 'br:massreg']],
        [['↩ Назад', 'br:menu']],
      ]
      : [
        [['▶ Запустить', 'br:massreg:start']],
        [['📄 Последний MassReg.json', 'br:massreg:last']],
        [['↩ Назад', 'br:menu']],
      ];
    return { text: lines.join('\n'), markup: kb(rows) };
  }

  renderMyAccounts(page = 0) {
    const accounts = this.db.br.accounts.slice().reverse();
    const perPage = 80;
    const lastPage = Math.max(0, Math.ceil(accounts.length / perPage) - 1);
    const safePage = Math.min(Math.max(0, page), lastPage);
    const slice = accounts.slice(safePage * perPage, (safePage + 1) * perPage);
    const body = slice.map(item => `${item.nick} ${item.password}`).join('\n');
    const rows = [];
    const nav = [];
    if (safePage > 0) nav.push(['◀', `br:my:${safePage - 1}`]);
    if (safePage < lastPage) nav.push(['▶', `br:my:${safePage + 1}`]);
    if (nav.length) rows.push(nav);
    rows.push([['📄 Полный JSON', 'br:my:json'], ['↩ Назад', 'br:menu']]);
    return {
      text: `🧾 <b>Аккаунты (${accounts.length})</b>\n<pre>${body ? esc(clip(body)) : 'пока пусто'}</pre>`,
      markup: kb(rows),
    };
  }

  // -- update routing ----------------------------------------------------
  async handleUpdate(update) {
    if (!this.enabled) return false;
    if (update.message) {
      const message = update.message;
      if (!this.isOwner(message.from) || message.chat?.type !== 'private') return false;
      await this.onMessage(message);
      return true;
    }
    if (update.callback_query) {
      const query = update.callback_query;
      const action = String(query.data || '');
      if (!action.startsWith('br:')) return false;
      if (!this.isOwner(query.from)) {
        await this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Нет доступа.' }).catch(() => {});
        return false;
      }
      await this.onCallback(query);
      return true;
    }
    return false;
  }

  async onMessage(message) {
    const chatId = message.chat.id;
    const text = message.text || '';
    const session = this.sessionFor(chatId);
    if (/^\/(start|adm)(?:@\w+)?$/.test(text.trim())) {
      session.step = null;
      // A command gets its own message; the panel only edits messages that it
      // sent for the current screen (button navigation edits in place).
      await this.sendScreen(chatId, this.renderMain());
      return;
    }
    if (/^\/(status|stop|logs|spawn)(@\w+)?(\s|$)/.test(text.trim())) {
      await this.onCommand(chatId, text.trim());
      return;
    }
    if (session.step?.startsWith('control:')) {
      const accepted = await this.handleControlInput(chatId, session, text);
      if (!accepted) {
        await this.edit(chatId, 'Некорректный ввод. Повторите или вернитесь в управление.',
          kb([[['↩ Управление', 'br:bot:' + session.step.split(':')[1] + ':control']]]));
        return;
      }
      const id = session.step.split(':')[1];
      session.step = null;
      const view = await this.sup.view(Number(id));
      await this.screen(chatId, await this.renderBot(Number(id)));
      if (view) this.log('info', 'Control accepted', `bot=${id} action=${session.lastAction || ''}`);
      return;
    }
    if (session.step === 'massreg_endpoint') {
      const parsed = parseEndpoint(text);
      if (parsed.error) {
        await this.edit(chatId, `${parsed.error}\nПопробуйте ещё раз:`, kb([[['↩ Отмена', 'br:massreg']]]));
        return;
      }
      session.step = null;
      const result = await this.massreg.start(parsed);
      if (result.error) {
        await this.edit(chatId, `Запуск невозможен: ${result.error}`, kb([[['↩ Назад', 'br:massreg']]]));
        return;
      }
      this.attachMassregLive(chatId);
      await this.screen(chatId, this.renderMassreg());
      return;
    }
    if (session.step === 'auto_count_custom') {
      const count = Number.parseInt(text.trim(), 10);
      if (!Number.isInteger(count) || count < 1 || count > 500) {
        await this.edit(chatId, 'Количество должно быть целым числом от 1 до 500. Попробуйте ещё раз:',
          kb([[['↩ Отмена', 'br:menu']]]));
        return;
      }
      session.data = { count };
      session.step = 'auto';
      await this.edit(chatId,
        `Ботов: <b>${count}</b>\n\nВведите IP и порт сервера, например: <code>80.66.82.51 5125</code>`,
        kb([[['↩ Отмена', 'br:menu']]]));
      return;
    }
    if (session.step === 'auto') {
      const parsed = parseEndpoint(text);
      if (parsed.error) {
        await this.edit(chatId, `${parsed.error}\nПопробуйте ещё раз:`, kb([[['↩ Отмена', 'br:menu']]]));
        return;
      }
      const count = session.data?.count || 1;
      session.step = null;
      const result = await this.sup.startBatch({
        count, gapSeconds: 5, ip: parsed.ip, port: parsed.port,
        log: () => { this.refreshAuto(chatId); },
      });
      if (result?.error) {
        await this.edit(chatId, 'Запуск невозможен: ' + esc(result.error), kb([[['↩ Назад', 'br:menu']]]));
        return;
      }
      this.autoChatId = chatId;
      this.autoTicker = setInterval(() => this.refreshAuto(chatId), 3000);
      this.autoTicker.unref?.();
      await this.screen(chatId, this.renderAuto());
      return;
    }
    if (session.step === 'existing') {
      const parsed = parseEndpoint(text);
      if (parsed.error) {
        await this.edit(chatId, `${parsed.error}\nПопробуйте ещё раз:`, kb([[['↩ Отмена', 'br:menu']]]));
        return;
      }
      session.data = parsed;
      session.step = 'existing_pairs';
      await this.edit(chatId, 'Пришлите пары: <code>Nick_Name Pass Nick_Name Pass</code>.',
        kb([[['↩ Отмена', 'br:menu']]]));
      return;
    }
    if (session.step === 'existing_pairs') {
      const parsed = parseMassregFormat(text);
      if (parsed.error) {
        await this.edit(chatId, `${parsed.error}\nПопробуйте ещё раз:`, kb([[['↩ Отмена', 'br:menu']]]));
        return;
      }
      session.step = null;
      const { ip, port } = session.data;
      const ids = [];
      for (const account of parsed.accounts) {
        const { id } = await this.sup.start({
          mode: 'keepalive', nick: account.nick, password: account.password, ip, port, manual: true,
        });
        ids.push(id);
      }
      await this.screen(chatId, await this.renderBot(ids[0]));
      return;
    }
    if (session.step === 'version') {
      session.step = null;
      const value = text.trim().toLowerCase();
      if (value === 'auto' || value === 'авто') {
        this.db.br.settings.versionOverride = null;
      } else {
        const number = Number.parseInt(value, 10);
        if (!Number.isInteger(number) || number < 1000 || number > 999999) {
          await this.edit(chatId, 'Нужно число 1000–999999 или «auto».', kb([[['↩ Настройки', 'br:settings']]]));
          return;
        }
        this.db.br.settings.versionOverride = number;
      }
      await this.save();
      await this.screen(chatId, this.renderSettings());
      return;
    }
    if (session.step === 'texts') {
      session.step = null;
      const texts = text.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 20);
      if (texts.some(line => line.startsWith('/') || Buffer.byteLength(line) > 240)) {
        await this.edit(chatId, 'До 20 обычных текстов, каждый до 240 байт.', kb([[['↩ Настройки', 'br:settings']]]));
        return;
      }
      this.db.br.settings.autoTexts = texts;
      await this.save();
      await this.screen(chatId, this.renderSettings());
      return;
    }
    if (session.step === 'walk_interval') {
      session.step = null;
      const seconds = Number.parseInt(text.trim(), 10);
      if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86400) {
        await this.edit(chatId, 'Интервал от 60 до 86400 секунд.', kb([[['↩ Настройки', 'br:settings']]]));
        return;
      }
      this.db.br.settings.walkIntervalSeconds = seconds;
      await this.save();
      await this.screen(chatId, this.renderSettings());
      return;
    }
    if (session.step) {
      await this.screen(chatId, this.renderMain());
      return;
    }
    if (!text.startsWith('/')) await this.sendScreen(chatId, this.renderMain());
  }

  async handleControlInput(chatId, session, text) {
    const [, idRaw, what] = session.step.split(':');
    const id = Number(idRaw);
    if (what === 'chat') {
      const value = text.trim().replace(/^>\s*/, '');
      if (!value || Buffer.byteLength(value) > 240) return false;
      session.lastAction = 'chat';
      return this.sup.control(id, { action: 'chat', value });
    }
    if (what === 'walk') {
      const parts = text.replace(/,/g, ' ').split(/\s+/).filter(Boolean).map(Number);
      if (parts.length !== 3 || !parts.every(Number.isFinite)) return false;
      session.lastAction = 'walk';
      return this.sup.control(id, { action: 'walk', value: parts });
    }
    if (what === 'follow' || what === 'repeat') {
      const value = text.trim().toLowerCase() === 'стоп' ? null : text.trim();
      session.lastAction = what;
      return this.sup.control(id, { action: what, value });
    }
    return false;
  }

  async onCommand(chatId, text) {
    const parts = text.split(/\s+/);
    const command = parts[0].replace(/@.*$/, '');
    const id = Number.parseInt(parts[1], 10);
    const known = Number.isInteger(id) ? this.sup.br.supervisor.bots[id] : null;
    // Commands answer with their own message instead of rewriting the panel.
    if (command === '/status') {
      await this.sendScreen(chatId, known ? await this.renderBot(id) : await this.renderStatus());
      return;
    }
    if (command === '/stop') {
      if (known) {
        await this.sup.stop(id);
        await this.sendScreen(chatId, await this.renderBot(id));
      } else {
        const count = await this.sup.stopAll();
        if (this.massreg.state) await this.massreg.stop();
        this.sup.stopBatch();
        this.massreg.stopStatusTicker();
        if (this.autoTicker) { clearInterval(this.autoTicker); this.autoTicker = null; }
        await this.send(chatId, `Остановлено ботов: ${count}.`, kb([[['↩ Меню', 'br:menu']]]));
      }
      return;
    }
    if (command === '/logs') {
      if (!known) {
        await this.send(chatId, 'Укажите /logs НОМЕР. Номера — в /status.', kb([[['↩ Меню', 'br:menu']]]));
        return;
      }
      await this.sendScreen(chatId, await this.renderBotLogs(id));
      return;
    }
    if (command === '/spawn') {
      const spawnId = Number.parseInt(parts[2], 10);
      if (!known || !Number.isInteger(spawnId) || spawnId < 0 || spawnId > 999999999) {
        await this.send(chatId, 'Укажите /spawn НОМЕР ID. Меню спавна видно в /status.',
          kb([[['↩ Меню', 'br:menu']]]));
        return;
      }
      await this.sup.spawnSelect(id, spawnId);
      await this.sendScreen(chatId, await this.renderBot(id));
    }
  }

  async onCallback(query) {
    const chatId = query.message?.chat?.id;
    const action = String(query.data || '');
    await this.api('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
    if (!chatId) return;
    const session = this.sessionFor(chatId);
    // Buttons belong to their own message: reply there, not in whatever
    // message happened to be sent last.
    if (query.message?.message_id) this.lastMessage.set(String(chatId), query.message.message_id);
    const bot = action.match(/^br:bot:(\d+):(\w+)(?::(\w+))?$/);
    // The live MassReg message only exists while its screen is on display.
    if (!action.startsWith('br:massreg')) {
      this.massreg.stopStatusTicker();
      this.massreg.attachStatusHandler(null);
    }
    if (!action.startsWith('br:auto') && this.autoTicker) {
      clearInterval(this.autoTicker);
      this.autoTicker = null;
    }
    try {
      if (action === 'br:menu') {
        session.step = null;
        await this.screen(chatId, this.renderMain());
      } else if (action === 'br:auto:status') {
        await this.refreshAuto(chatId);
      } else if (action === 'br:auto:custom') {
        session.step = 'auto_count_custom';
        await this.edit(chatId, 'Введите количество ботов от 1 до 500:', kb([[['↩ Отмена', 'br:menu']]]));
      } else if (/^br:auto:n:(\d+)$/.test(action)) {
        const count = Number.parseInt(action.split(':')[3], 10);
        session.data = { count };
        session.step = 'auto';
        await this.edit(chatId,
          `Ботов: <b>${count}</b>\n\nВведите IP и порт сервера, например: <code>80.66.82.51 5125</code>`,
          kb([[['↩ Отмена', 'br:menu']]]));
      } else if (action === 'br:accounts') {
        await this.screen(chatId, this.renderAccounts());
      } else if (action === 'br:auto') {
        session.step = 'auto_count';
        session.data = {};
        await this.edit(chatId,
          '🤖 <b>Авто</b>\n\nСколько ботов запустить? От 1 до 500.\n'
          + 'Запуск идёт по одному аккаунту каждые 5 секунд — сервер не получит залпом '
          + '500 регистраций.',
          kb([[['1', 'br:auto:n:1'], ['5', 'br:auto:n:5']],
            [['10', 'br:auto:n:10'], ['25', 'br:auto:n:25']],
            [['50', 'br:auto:n:50'], ['100', 'br:auto:n:100']],
            [['✏️ Своё число', 'br:auto:custom']],
            [['↩ Отмена', 'br:menu']]]));
      } else if (action === 'br:existing') {
        session.step = 'existing';
        await this.edit(chatId, '👤 Существующий\n\nВведите IP и порт сервера, например: <code>80.66.82.51 5125</code>',
          kb([[['↩ Отмена', 'br:menu']]]));
      } else if (action === 'br:status' || action.startsWith('br:status:')) {
        const page = Number.parseInt(action.split(':')[2] || '0', 10);
        await this.screen(chatId, await this.renderStatus(Number.isFinite(page) ? page : 0));
      } else if (action === 'br:settings') {
        await this.screen(chatId, this.renderSettings());
      } else if (action === 'br:set:max:-1' || action === 'br:set:max:1') {
        const delta = action.endsWith('-1') ? -1 : 1;
        this.db.br.settings.maxBots = Math.min(32, Math.max(1, this.db.br.settings.maxBots + delta));
        await this.save();
        await this.screen(chatId, this.renderSettings());
      } else if (action === 'br:set:noop') {
        await this.screen(chatId, this.renderSettings());
      } else if (action === 'br:set:walk') {
        session.step = 'walk_interval';
        await this.edit(chatId, `Интервал шага и «!», секунд (сейчас ${this.db.br.settings.walkIntervalSeconds}):`,
          kb([[['↩ Назад', 'br:settings']]]));
      } else if (action === 'br:set:version') {
        session.step = 'version';
        const current = this.db.br.settings.versionOverride;
        await this.edit(chatId,
          `🧩 Версия клиента для CBT2\nСейчас: ${current ? 'вручную ' + current : 'авто (brvercheck cbt2)'}\n\n`
          + 'Введите число (например 1630) или «auto»:', kb([[['↩ Назад', 'br:settings']]]));
      } else if (action === 'br:set:texts') {
        session.step = 'texts';
        await this.edit(chatId, 'Пришлите автотексты: каждый с новой строки, до 20 штук, до 240 байт каждый.',
          kb([[['↩ Назад', 'br:settings']]]));
      } else if (action === 'br:set:texts:clear') {
        this.db.br.settings.autoTexts = [];
        await this.save();
        await this.screen(chatId, this.renderSettings());
      } else if (action === 'br:massreg') {
        session.step = null;
        if (this.massreg.state) this.attachMassregLive(chatId);
        await this.screen(chatId, this.renderMassreg());
      } else if (action === 'br:massreg:start') {
        session.step = 'massreg_endpoint';
        await this.edit(chatId, '📥 MassReg\n\nВведите IP и порт сервера, например: <code>80.66.82.51 5125</code>',
          kb([[['↩ Отмена', 'br:massreg']]]));
      } else if (action === 'br:massreg:stop') {
        const run = await this.massreg.stop();
        this.massreg.stopStatusTicker();
        await this.screen(chatId, this.renderMassreg());
        if (run || this.db.br.massreg.lastRun) await this.deliverMassreg(chatId);
      } else if (action === 'br:massreg:last') {
        await this.deliverMassreg(chatId);
        await this.screen(chatId, this.renderMassreg());
      } else if (action === 'br:my' || action.startsWith('br:my:')) {
        if (action === 'br:my:json') {
          const delivered = await this.massreg.deliverAccounts();
          await this.sendDocument(chatId, delivered.file, delivered.caption);
          await this.massreg.cleanup?.();
          await this.screen(chatId, this.renderMyAccounts());
        } else {
          const page = Number.parseInt(action.split(':')[2] || '0', 10);
          await this.screen(chatId, this.renderMyAccounts(Number.isFinite(page) ? page : 0));
        }
      } else if (action === 'br:stopall') {
        // Stop the queue first: otherwise «Авто» spawns the next account
        // while the running ones are still being killed.
        this.sup.stopBatch();
        const count = await this.sup.stopAll();
        if (this.massreg.state) await this.massreg.stop();
        this.massreg.stopStatusTicker();
        if (this.autoTicker) { clearInterval(this.autoTicker); this.autoTicker = null; }
        await this.edit(chatId, `Остановлено ботов: ${count}.`, kb([[['↩ Меню', 'br:menu']]]));
      } else if (bot) {
        await this.onBotAction(chatId, session, Number(bot[1]), bot[2], bot[3]);
      }
    } catch (error) {
      this.log('error', 'Panel action failed', `${action}: ${error.message}`);
      await this.edit(chatId, 'Не удалось выполнить действие: ' + esc(error.message).slice(0, 300),
        kb([[['↩ Меню', 'br:menu']]]));
    }
  }

  async onBotAction(chatId, session, id, what, arg) {
    if (what === 'status') {
      session.step = null;
      await this.screen(chatId, await this.renderBot(id));
      return;
    }
    if (what === 'logs') {
      await this.screen(chatId, await this.renderBotLogs(id));
      return;
    }
    if (what === 'control') {
      await this.screen(chatId, this.renderControl(id));
      return;
    }
    if (what === 'stop') {
      await this.sup.stop(id);
      await this.screen(chatId, await this.renderBot(id));
      return;
    }
    if (what === 'spawn') {
      await this.sup.spawnSelect(id, Number.parseInt(arg, 10));
      await this.screen(chatId, await this.renderBot(id));
      return;
    }
    if (what === 'halt') {
      await this.sup.control(id, { action: 'halt' });
      await this.screen(chatId, await this.renderBot(id));
      return;
    }
    if (['players', 'inventory', 'coords', 'character', 'dialog'].includes(what)) {
      if (what === 'players' || what === 'inventory') await this.sup.control(id, { action: what });
      const view = await this.sup.view(id);
      const status = view?.status || {};
      const character = status.character || {};
      let values;
      if (what === 'coords') {
        values = {
          'Позиция движка': character.position, 'Позиция от сервера': status.position,
          'Цель движения': character.target, 'Checkpoint': status.checkpoint,
          'Метки карты': status.map_icons, '3D-надписи': status.nearby_labels,
          'Режим': character.sync, 'Управление заблокировано': status.frozen,
        };
      } else if (what === 'character') {
        values = {
          ID: character.id, Здоровье: character.health, Броня: character.armour,
          Баланс: character.money, Скин: character.skin, Интерьер: character.interior,
          Состояние: character.sync,
        };
      } else if (what === 'dialog') {
        const lines = (status.screen_text || []).filter(line => line.startsWith('Диалог') || line.startsWith('NPC'));
        values = { Диалог: lines.length ? lines.join('\n') : null };
      } else {
        values = { Игроки: status.players_view, Инвентарь: status.inventory };
      }
      const body = Object.entries(values)
        .map(([key, value]) => `${key}: ${value === undefined || value === null ? 'нет данных'
          : typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join('\n');
      await this.screen(chatId, {
        text: `🎮 <b>#${id} ${what}</b>\n<pre>${esc(clip(body))}</pre>`,
        markup: kb([[['↩ Управление', `br:bot:${id}:control`]]]),
      });
      return;
    }
    if (['chat', 'walk', 'follow', 'repeat'].includes(what)) {
      session.step = `control:${id}:${what}`;
      const prompt = {
        chat: 'Введите сообщение. Команда игры: начните с >, например > /help.',
        walk: 'Введите X Y Z через пробел, например 2742.06 -2445.18 21.81.',
        follow: 'Введите ник персонажа, за которым идти, или «стоп».',
        repeat: 'Введите ник своего персонажа, чьи сообщения повторять, или «стоп».',
      }[what];
      await this.edit(chatId, prompt, kb([[['↩ Отмена', `br:bot:${id}:control`]]]));
      return;
    }
    await this.screen(chatId, await this.renderBot(id));
  }

  async deliverMassreg(chatId) {
    const delivered = await this.massreg.deliver();
    if (delivered.rows.length) await this.sendDocument(chatId, delivered.file, delivered.caption);
    else await this.edit(chatId, 'MassReg: аккаунтов пока нет.', kb([[['↩ MassReg', 'br:massreg']]]));
    await this.massreg.cleanup?.();
  }
}
