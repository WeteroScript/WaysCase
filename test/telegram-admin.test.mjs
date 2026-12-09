import test from 'node:test';
import assert from 'node:assert/strict';
import { startKeyboard, adminCallbackView } from '../lib/telegram-admin.mjs';

const owner = '123';
const url = 'https://example.org/';
const chat = { id: 123, type: 'private' };
const message = { from: { id: 123 }, chat, message_id: 42 };
const query = { from: message.from, message, data: 'wc:admin:status' };
const status = { state: 'polling', lastError: 'private diagnostic' };

test('owner receives Mini App and inline admin buttons', () => {
  const keyboard = startKeyboard(message, url, owner);
  assert.equal(keyboard.inline_keyboard[0][0].web_app.url, url);
  assert.equal(keyboard.inline_keyboard[1][0].callback_data, 'wc:admin:status');
});

test('other users, group chats and missing or invalid configuration have no admin button', () => {
  for (const [msg, id] of [
    [{ ...message, from: { id: 456 } }, owner],
    [{ ...message, chat: { ...chat, type: 'group' } }, owner],
    [message, ''], [message, '123x'], [message, undefined],
  ]) assert.equal(startKeyboard(msg, url, id).inline_keyboard.length, 1);
});

test('owner can view status without exposing internal errors', () => {
  const view = adminCallbackView(query, url, owner, status);
  assert.equal(view.chat_id, 123);
  assert.equal(view.message_id, 42);
  assert.match(view.text, /polling/);
  assert.doesNotMatch(view.text, /private diagnostic/);
  assert.equal(view.reply_markup.inline_keyboard.length, 2);
});

test('forged, group, inline and unconfigured callbacks are denied', () => {
  for (const [q, id] of [
    [{ ...query, from: { id: 456 } }, owner],
    [{ ...query, message: { ...message, chat: { ...chat, type: 'group' } } }, owner],
    [{ ...query, message: undefined }, owner],
    [query, ''],
    [{ ...query, message: { ...message, message_id: undefined } }, owner],
  ]) assert.deepEqual(adminCallbackView(q, url, id, status), { denied: true });
});

test('back returns original menu and unknown callback is ignored', () => {
  const view = adminCallbackView({ ...query, data: 'wc:admin:back' }, url, owner, status);
  assert.deepEqual(view.reply_markup, startKeyboard(message, url, owner));
  assert.equal(adminCallbackView({ ...query, data: 'other' }, url, owner, status), null);
});
