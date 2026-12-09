function isAdmin(from, chat, ownerId) {
  return /^[1-9]\d*$/.test(ownerId || '')
    && chat?.type === 'private'
    && String(from?.id) === ownerId
    && String(chat.id) === ownerId;
}

export function startKeyboard(message, webAppUrl, ownerId) {
  const inline_keyboard = [[{ text: 'Открыть WaysCase', web_app: { url: webAppUrl } }]];
  if (isAdmin(message.from, message.chat, ownerId)) {
    inline_keyboard.push([{ text: 'Админ-панель', callback_data: 'wc:admin:status' }]);
  }
  return { inline_keyboard };
}

export function adminCallbackView(query, webAppUrl, ownerId, status) {
  if (!['wc:admin:status', 'wc:admin:back'].includes(query.data)) return null;
  const message = query.message;
  if (!isAdmin(query.from, message?.chat, ownerId) || !Number.isSafeInteger(message.message_id)) {
    return { denied: true };
  }
  const back = query.data === 'wc:admin:back';
  return {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: back ? 'Кейсы и подарки за игровые Stars.'
      : `Админ-панель WaysCase\n\nСервис: работает\nTelegram: ${status.state}`,
    reply_markup: back ? startKeyboard({ from: query.from, chat: message.chat }, webAppUrl, ownerId)
      : { inline_keyboard: [
        [{ text: 'Обновить статус', callback_data: 'wc:admin:status' }],
        [{ text: 'Назад', callback_data: 'wc:admin:back' }],
      ] },
  };
}
