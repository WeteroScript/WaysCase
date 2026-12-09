// Black Russia accounts, bot registry and settings. Kept in the same JSON
// database as the Mini App so one file (and one write queue) owns all state.
// Accounts hold plaintext game passwords by user requirement; the file is
// written with mode 0600 and is never served to the Mini App.
export function blankBots(state) {
  state.br ||= {};
  const br = state.br;
  br.settings ||= {
    versionOverride: null,      // null = auto (brvercheck cbt2)
    maxBots: 8,
    walkIntervalSeconds: 600,
    autoTexts: [],
    autoTextInterval: 300,
  };
  br.accounts ||= [];            // [{nick,password,ip,port,createdAt,source}]
  br.supervisor ||= { bots: {}, nextId: 1, batch: null };
  br.massreg ||= { run: null, lastRun: null };
  return br;
}

export function accountKey(ip, port, nick) {
  return `${ip}:${port}:${String(nick).toLowerCase()}`;
}

export function findAccount(br, ip, port, nick) {
  const key = accountKey(ip, port, nick);
  return br.accounts.find(item => accountKey(item.ip, item.port, item.nick) === key) || null;
}

export function upsertAccount(br, { ip, port, nick, password, source }) {
  const key = accountKey(ip, port, nick);
  let entry = br.accounts.find(item => accountKey(item.ip, item.port, item.nick) === key);
  if (!entry) {
    entry = { nick, password, ip, port, createdAt: new Date().toISOString(), source };
    br.accounts.push(entry);
  } else {
    entry.password = password;
  }
  return entry;
}
