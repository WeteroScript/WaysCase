// Nickname and password generation shared by the panel and the supervisor.
// Kept in its own module so the supervisor does not import the panel.
import { randomBytes } from 'node:crypto';

export const NAMES = ['Alex', 'Mark', 'Daniel', 'Roman', 'Max', 'Ivan', 'Anton', 'Artem', 'Leon', 'David'];

export function generateNick(existing = new Set()) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const surname = randomBytes(8).toString('hex').replace(/[^a-z]/g, '').slice(0, 8) || 'player';
    const nick = `${NAMES[randomBytes(1)[0] % NAMES.length]}_${surname.charAt(0).toUpperCase()}${surname.slice(1)}`;
    if (nick.length <= 32 && !existing.has(nick.toLowerCase())) return nick;
  }
  return `Bot_${Date.now().toString(36)}`;
}

export function randomPassword() {
  return String(100000 + (randomBytes(4).readUInt32BE(0) % 900000));
}
