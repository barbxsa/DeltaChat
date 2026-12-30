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

  `CREATE TABLE IF NOT EXISTS media (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    mime VARCHAR(20) NOT NULL,
    data MEDIUMBLOB NOT NULL,
    created_at DATETIME(3) NOT NULL,
    KEY media_user (user_id),
    CONSTRAINT media_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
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

  `CREATE TABLE IF NOT EXISTS reactions (
    message_id BIGINT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    reaction VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (message_id, user_id, reaction),
    KEY reactions_user (user_id),
    CONSTRAINT reactions_message_fk FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE,
    CONSTRAINT reactions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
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

async function addColumn(table, column, definition) {
  const [[{ found }]] = await pool.query(
    `SELECT COUNT(*) AS found FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
  if (!found) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

async function connect() {
  pool = mysql.createPool({
    ...settings(),
    connectionLimit: 5,
    timezone: 'Z', // datas sempre em UTC
    charset: 'utf8mb4',
  });
  for (const sql of TABLES) await pool.query(sql);
  // Colunas que vieram depois: criadas só se ainda não existirem
  await addColumn('users', 'is_admin', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumn('users', 'avatar_id', 'BIGINT UNSIGNED NULL');
  await addColumn('users', 'banner_id', 'BIGINT UNSIGNED NULL');
  await addColumn('users', 'color', 'CHAR(7) NULL');
  await addColumn('users', 'bio', 'VARCHAR(190) NULL');
  // Reações com GIF guardam o caminho do GIF: a coluna antiga cresce para 255
  const [[reactionColumn]] = await pool.query(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS size FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reactions' AND COLUMN_NAME = 'reaction'`,
  );
  if (reactionColumn && reactionColumn.size < 255) {
    await pool.query('ALTER TABLE reactions MODIFY reaction VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL');
  }
  await addColumn('users', 'status', "VARCHAR(10) NOT NULL DEFAULT 'online'");
  await addColumn('messages', 'attachments', 'TEXT NULL'); // JSON: [{ id, w, h }] das imagens da mensagem
  await addColumn('messages', 'reply_to', 'BIGINT UNSIGNED NULL'); // mensagem respondida (pode ter sido apagada)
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
// O que todo mundo pode ver de um usuário
const USER_FIELDS = 'u.id, u.name, u.is_admin, u.avatar_id, u.banner_id, u.color, u.bio, u.created_at, u.status';
const toUser = (row) => row && ({
  id: row.id,
  name: row.name,
  admin: Boolean(row.is_admin),
  avatar: row.avatar_id ? Number(row.avatar_id) : null,
  banner: row.banner_id ? Number(row.banner_id) : null,
  color: row.color,
  bio: row.bio || '',
  since: row.created_at.getTime(),
  status: row.status || 'online', // o escolhido; o servidor não mostra "invisível" para os outros
});

async function createUser(name, passwordHash) {
  const result = await query(
    'INSERT INTO users (name, password_hash, created_at) VALUES (?, ?, ?)',
    [name, passwordHash, new Date()],
  );
  return getUser(result.insertId);
}

const getUser = async (id) => toUser((await query(`SELECT ${USER_FIELDS} FROM users u WHERE u.id = ?`, [id]))[0]);

async function updateProfile(id, { name, bio, color }) {
  const fields = [], values = [];
  if (name !== undefined) { fields.push('name = ?'); values.push(name); }
  if (bio !== undefined) { fields.push('bio = ?'); values.push(bio || null); }
  if (color !== undefined) { fields.push('color = ?'); values.push(color || null); }
  if (fields.length) await query(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, [...values, id]);
  return getUser(id);
}

// Foto de perfil e capa: a imagem nova entra na tabela media e a antiga sai
async function setUserImage(userId, kind, mime, data) {
  const column = kind === 'banner' ? 'banner_id' : 'avatar_id';
  const [old] = await query(`SELECT ${column} AS media FROM users WHERE id = ?`, [userId]);
  let mediaId = null;
  if (data) {
    const result = await query(
      'INSERT INTO media (user_id, mime, data, created_at) VALUES (?, ?, ?, ?)',
      [userId, mime, data, new Date()],
    );
    mediaId = result.insertId;
  }
  await query(`UPDATE users SET ${column} = ? WHERE id = ?`, [mediaId, userId]);
  if (old?.media) await query('DELETE FROM media WHERE id = ?', [old.media]);
  return getUser(userId);
}

async function updateStatus(id, status) {
  await query('UPDATE users SET status = ? WHERE id = ?', [status, id]);
  return getUser(id);
}

const getMedia = async (id) => (await query('SELECT mime, data FROM media WHERE id = ?', [id]))[0];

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
  return toUser((await query(
    `SELECT ${USER_FIELDS} FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    [tokenHash, new Date()],
  ))[0]);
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

const renameChannel = (id, name) => query('UPDATE channels SET name = ? WHERE id = ?', [name, id]);

// Nova ordem dos canais: a posição de cada um é o lugar dele na lista
async function reorderChannels(ids) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const [position, id] of ids.entries()) {
      await conn.query('UPDATE channels SET position = ? WHERE id = ?', [position, id]);
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

const listUsers = async () => (await query(`SELECT ${USER_FIELDS} FROM users u ORDER BY u.name`)).map(toUser);
// Ids das imagens guardadas nas mensagens (para apagar junto com elas)
function attachmentIds(rows) {
  return rows.flatMap((row) => parseAttachments(row.attachments).map((a) => a.id));
}
async function deleteMedia(ids) {
  if (ids.length) await query('DELETE FROM media WHERE id IN (?)', [ids]);
}

async function deleteChannel(id) {
  const rows = await query('SELECT attachments FROM messages WHERE channel_id = ? AND attachments IS NOT NULL', [id]);
  await query('DELETE FROM channels WHERE id = ?', [id]);
  await deleteMedia(attachmentIds(rows));
}

// Imagem enviada no chat: entra na tabela media e a mensagem guarda o id
async function saveAttachment(userId, mime, data) {
  const result = await query(
    'INSERT INTO media (user_id, mime, data, created_at) VALUES (?, ?, ?, ?)',
    [userId, mime, data, new Date()],
  );
  return Number(result.insertId);
}

// Confere quais destas imagens são mesmo desta pessoa
async function ownedMedia(ids, userId) {
  if (!ids.length) return new Set();
  const rows = await query('SELECT id FROM media WHERE id IN (?) AND user_id = ?', [ids, userId]);
  return new Set(rows.map((row) => Number(row.id)));
}

const countChannels = async () => (await query('SELECT COUNT(*) AS total FROM channels'))[0].total;

function parseAttachments(value) {
  try { return value ? JSON.parse(value) : []; } catch { return []; }
}

const toMessage = (row) => ({
  id: Number(row.id),
  channel: row.channel_id,
  userId: row.user_id,
  name: row.name,
  text: row.text,
  at: row.created_at.getTime(),
  editedAt: row.edited_at ? row.edited_at.getTime() : null,
  attachments: parseAttachments(row.attachments),
  reactions: {}, // reação -> [ids de quem reagiu]
  reply: row.reply_to ? toReply(row) : null,
});

// Resumo da mensagem respondida: quem escreveu e o começo do texto
const REPLY_SNIPPET = 200;
function toReply(row) {
  if (!row.r_id) return { id: Number(row.reply_to), deleted: true };
  return {
    id: Number(row.r_id), userId: row.r_user, name: row.r_name,
    text: row.r_text.slice(0, REPLY_SNIPPET), image: Boolean(row.r_attachments),
  };
}
const REPLY_FIELDS = 'r.id AS r_id, r.user_id AS r_user, ru.name AS r_name, r.text AS r_text, r.attachments AS r_attachments';
const REPLY_JOIN = 'LEFT JOIN messages r ON r.id = m.reply_to LEFT JOIN users ru ON ru.id = r.user_id';

// As mensagens mais recentes do canal, ou as anteriores a "before" (para rolar para cima)
async function listMessages(channelId, before, limit) {
  const rows = await query(
    `SELECT m.id, m.channel_id, m.user_id, u.name, m.text, m.created_at, m.edited_at, m.attachments, m.reply_to,
       ${REPLY_FIELDS}
     FROM messages m JOIN users u ON u.id = m.user_id ${REPLY_JOIN}
     WHERE m.channel_id = ? ${before ? 'AND m.id < ?' : ''}
     ORDER BY m.id DESC LIMIT ?`,
    before ? [channelId, before, limit] : [channelId, limit],
  );
  const messages = rows.reverse().map(toMessage);
  if (messages.length) {
    const byId = new Map(messages.map((m) => [m.id, m]));
    const reactions = await query(
      'SELECT message_id, user_id, reaction FROM reactions WHERE message_id IN (?) ORDER BY created_at',
      [[...byId.keys()]],
    );
    for (const row of reactions) {
      const list = byId.get(Number(row.message_id)).reactions;
      (list[row.reaction] ||= []).push(row.user_id);
    }
  }
  return messages;
}

// Liga ou desliga a reação de uma pessoa numa mensagem
async function setReaction(messageId, userId, reaction, on) {
  if (on) {
    await query(
      'INSERT IGNORE INTO reactions (message_id, user_id, reaction, created_at) VALUES (?, ?, ?, ?)',
      [messageId, userId, reaction, new Date()],
    );
  } else {
    await query('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND reaction = ?', [messageId, userId, reaction]);
  }
}

async function countReactionKinds(messageId) {
  return (await query('SELECT COUNT(DISTINCT reaction) AS kinds FROM reactions WHERE message_id = ?', [messageId]))[0].kinds;
}

async function createMessage(channelId, user, text, attachments = [], reply = null) {
  const at = new Date();
  const result = await query(
    'INSERT INTO messages (channel_id, user_id, text, created_at, attachments, reply_to) VALUES (?, ?, ?, ?, ?, ?)',
    [channelId, user.id, text, at, attachments.length ? JSON.stringify(attachments) : null, reply?.id || null],
  );
  return {
    id: Number(result.insertId), channel: channelId, userId: user.id, name: user.name,
    text, at: at.getTime(), editedAt: null, attachments, reactions: {}, reply,
  };
}

// Resumo de uma mensagem para quem vai responder a ela (null se não existe)
async function replyTarget(id) {
  const row = (await query(
    `SELECT m.channel_id, m.id AS reply_to, ${REPLY_FIELDS}
     FROM messages m ${REPLY_JOIN.replace('r.id = m.reply_to', 'r.id = m.id')} WHERE m.id = ?`,
    [id],
  ))[0];
  return row && { channel: row.channel_id, reply: toReply(row) };
}

async function getMessage(id) {
  const row = (await query('SELECT id, channel_id, user_id, attachments FROM messages WHERE id = ?', [id]))[0];
  return row && { ...row, attachments: parseAttachments(row.attachments) };
}

async function editMessage(id, text) {
  const editedAt = new Date();
  await query('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?', [text, editedAt, id]);
  return editedAt.getTime();
}

async function deleteMessage(message) {
  await query('DELETE FROM messages WHERE id = ?', [message.id]);
  await deleteMedia(message.attachments.map((a) => a.id));
}

module.exports = {
  connect, createUser, getUser, updateProfile, updateStatus, setUserImage, getMedia, deleteChannel, renameChannel, reorderChannels,
  findUserByName, createSession, findSessionUser, deleteSession,
  deleteExpiredSessions, listChannels, createChannel, listUsers, countChannels, listMessages, createMessage, replyTarget, getMessage, editMessage, deleteMessage, saveAttachment, ownedMedia, setReaction, countReactionKinds,
};
