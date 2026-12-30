// Acesso ao MySQL. As tabelas são criadas sozinhas na primeira vez que o servidor sobe.
const mysql = require('mysql2/promise');

let pool;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(24) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    avatar_url VARCHAR(500) NULL,
    created_at DATETIME(3) NOT NULL,
    UNIQUE KEY users_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    KEY sessions_user (user_id),
    CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS channels (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(24) NOT NULL,
    type ENUM('text', 'voice') NOT NULL DEFAULT 'text',
    category VARCHAR(40) NULL,
    position INT NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL,
    UNIQUE KEY channels_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS messages (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    channel_id INT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    text TEXT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    edited_at DATETIME(3) NULL,
    KEY messages_channel (channel_id, id),
    CONSTRAINT messages_channel_fk FOREIGN KEY (channel_id) REFERENCES channels (id) ON DELETE CASCADE,
    CONSTRAINT messages_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// Lê mysql://usuario:senha@host:porta/banco (a Hostinger cria a variável DATABASE_URL assim).
// Feito à mão para aceitar senha com #, $ ou ^ mesmo que não venha codificada.
function parseDatabaseUrl(url) {
  const rest = url.replace(/^mysql:\/\//i, '');
  const at = rest.lastIndexOf('@');
  if (at < 0) return {};
  const credentials = rest.slice(0, at);
  const [address, ...path] = rest.slice(at + 1).split('/');
  const colon = credentials.indexOf(':');
  const decode = (text) => { try { return decodeURIComponent(text); } catch { return text; } };
  const [host, port] = address.split(':');
  return {
    host: decode(host),
    port: port && Number(port),
    user: decode(colon < 0 ? credentials : credentials.slice(0, colon)),
    password: colon < 0 ? '' : decode(credentials.slice(colon + 1)),
    database: decode(path.join('/').split('?')[0]),
  };
}

// As variáveis DB_* têm prioridade; sem elas, usa DATABASE_URL
function settings() {
  const url = process.env.DATABASE_URL ? parseDatabaseUrl(process.env.DATABASE_URL) : {};
  const env = process.env;
  return {
    host: env.DB_HOST || url.host || 'localhost',
    port: Number(env.DB_PORT) || url.port || 3306,
    user: env.DB_USER || url.user,
    password: env.DB_PASSWORD || url.password,
    database: env.DB_NAME || url.database,
  };
}

async function connect() {
  pool = mysql.createPool({
    ...settings(),
    connectionLimit: 5,
    timezone: 'Z', // datas sempre em UTC
    charset: 'utf8mb4',
  });
  for (const sql of TABLES) await pool.query(sql);
  const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM channels');
  if (total === 0) {
    const now = new Date();
    await pool.query(
      'INSERT INTO channels (name, type, position, created_at) VALUES ?',
      [[['geral', 'text', 0, now], ['links', 'text', 1, now]]],
    );
  }
  // Bancos criados antes dos canais de voz ganham um
  const [[{ voices }]] = await pool.query("SELECT COUNT(*) AS voices FROM channels WHERE type = 'voice'");
  if (voices === 0) await createChannel('Bate-papo', 'voice');
}

const query = async (sql, params) => (await pool.query(sql, params))[0];

// ---- Usuários e sessões ----
async function createUser(name, passwordHash) {
  const result = await query(
    'INSERT INTO users (name, password_hash, created_at) VALUES (?, ?, ?)',
    [name, passwordHash, new Date()],
  );
  return { id: result.insertId, name };
}

async function findUserByName(name) {
  return (await query('SELECT id, name, password_hash FROM users WHERE name = ?', [name]))[0];
}

async function createSession(tokenHash, userId, days) {
  const now = new Date();
  const expires = new Date(now.getTime() + days * 86400000);
  await query(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    [tokenHash, userId, now, expires],
  );
}

async function findSessionUser(tokenHash) {
  return (await query(
    `SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    [tokenHash, new Date()],
  ))[0];
}

const deleteSession = (tokenHash) => query('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
const deleteExpiredSessions = () => query('DELETE FROM sessions WHERE expires_at <= ?', [new Date()]);

// ---- Canais e mensagens ----
const listChannels = () => query('SELECT id, name, type, category, position FROM channels ORDER BY position, id');

async function createChannel(name, type) {
  const [{ next }] = await query('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM channels');
  const result = await query(
    'INSERT INTO channels (name, type, position, created_at) VALUES (?, ?, ?, ?)',
    [name, type, next, new Date()],
  );
  return { id: result.insertId, name, type, category: null, position: next };
}

const listUsers = () => query('SELECT id, name FROM users ORDER BY name');

const countChannels = async () => (await query('SELECT COUNT(*) AS total FROM channels'))[0].total;

const toMessage = (row) => ({
  id: Number(row.id),
  channel: row.channel_id,
  userId: row.user_id,
  name: row.name,
  text: row.text,
  at: row.created_at.getTime(),
});

// As mensagens mais recentes do canal, ou as anteriores a "before" (para rolar para cima)
async function listMessages(channelId, before, limit) {
  const rows = await query(
    `SELECT m.id, m.channel_id, m.user_id, u.name, m.text, m.created_at
     FROM messages m JOIN users u ON u.id = m.user_id
     WHERE m.channel_id = ? ${before ? 'AND m.id < ?' : ''}
     ORDER BY m.id DESC LIMIT ?`,
    before ? [channelId, before, limit] : [channelId, limit],
  );
  return rows.reverse().map(toMessage);
}

async function createMessage(channelId, user, text) {
  const at = new Date();
  const result = await query(
    'INSERT INTO messages (channel_id, user_id, text, created_at) VALUES (?, ?, ?, ?)',
    [channelId, user.id, text, at],
  );
  return { id: Number(result.insertId), channel: channelId, userId: user.id, name: user.name, text, at: at.getTime() };
}

module.exports = {
  connect, createUser, findUserByName, createSession, findSessionUser, deleteSession,
  deleteExpiredSessions, listChannels, createChannel, listUsers, countChannels, listMessages, createMessage,
};
