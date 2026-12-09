function isAdmin(from, chat, ownerId) {
  return /^[1-9]\d*$/.test(ownerId || '')
    && chat?.type === 'private'
    && String(from?.id) === ownerId
    && String(chat.id) === ownerId;
}

export function startKeyboard(message, webAppUrl, ownerId) {
  const inline_keyboard = [[{ text: 'Открыть WaysCase', web_app: { url: webAppUrl } }]];
  if (isAdmin(message.from, message.chat, ownerId)) {
    inline_keyboard.push([{ text: 'Админ-панель', callback_data: 'wc:admin:menu' }]);
  }
  return { inline_keyboard };
}

export function adminCallbackView(query, webAppUrl, ownerId, status, runtime = {}) {
  const action = query.data;
  if (!['wc:admin:menu', 'wc:admin:status', 'wc:admin:settings', 'wc:admin:back'].includes(action)) return null;
  const message = query.message;
  if (!isAdmin(query.from, message?.chat, ownerId) || !Number.isSafeInteger(message.message_id)) {
    return { denied: true };
  }
  const view = { chat_id: message.chat.id, message_id: message.message_id };
  const button = (text, callback_data) => [{ text, callback_data }];
  if (action === 'wc:admin:back') {
    return { ...view, text: 'Кейсы и подарки за игровые Stars.',
      reply_markup: startKeyboard({ from: query.from, chat: message.chat }, webAppUrl, ownerId) };
  }
  const back = button('Назад', 'wc:admin:menu');
  if (action === 'wc:admin:status') {
    return { ...view,
      text: `Статус WaysCase\n\nСервис: работает\nTelegram: ${status.state}\nВремя работы: ${runtime.uptimeSeconds ?? '—'} сек.\nПамять процесса: ${runtime.memoryMiB ?? '—'} МиБ`,
      reply_markup: { inline_keyboard: [button('Обновить статус', action), back] } };
  }
  if (action === 'wc:admin:settings') {
    return { ...view,
      text: `Настройки WaysCase\n\nПорт HTTP: ${runtime.port ?? '—'}\nMini App: ${new URL(webAppUrl).hostname}\nTelegram: ${status.enabled ? 'токен настроен' : 'токен не настроен'}\n\nИзменение параметров: через переменные окружения Bothost.`,
      reply_markup: { inline_keyboard: [back] } };
  }
  return { ...view, text: 'Админ-панель WaysCase', reply_markup: { inline_keyboard: [
    button('Статус', 'wc:admin:status'),
    button('Настройки', 'wc:admin:settings'),
    button('Назад', 'wc:admin:back'),
  ] } };
}
