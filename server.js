// Chat em tempo real com MySQL. Rode com: npm start
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {} // .env é opcional
const db = require('./db');

const PORT = process.env.PORT || 3000;
const INVITE_CODE = process.env.INVITE_CODE || ''; // se tiver valor, o cadastro exige esse código
const PAGE_SIZE = 50;       // mensagens por carregamento
const MAX_CHANNELS = 50;
const SESSION_DAYS = 30;
const COOKIE = 'dc_session';

const clients = new Map(); // conexão SSE -> { id, user }
const shares = new Map();  // canal -> { id, name } de quem transmite a tela
const voice = new Map();   // conexão -> { channel, muted, deafened } de quem está numa call
let voiceRev = 0;          // aumenta a cada mudança, para o navegador ignorar listas antigas

// STUN do Google sempre; TURN só se configurado (ajuda quem está em redes mais fechadas)
const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) {
  iceServers.push({
    urls: process.env.TURN_URL.split(',').map((url) => url.trim()),
    username: process.env.TURN_USERNAME,
    credential: process.env.TURN_CREDENTIAL,
  });
}

const scrypt = promisify(crypto.scrypt);
const clean = (value, max) => String(value ?? '').trim().slice(0, max);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const online = () => [...new Set([...clients.values()].map((c) => c.user.name))]
  .sort((a, b) => a.localeCompare(b, 'pt-BR'));

// ---- Senhas e sessões ----
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

async function checkPassword(password, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const test = await scrypt(password, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return '';
}

function sessionCookie(req, token, maxAge) {
  const https = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${https ? '; Secure' : ''}`;
}

async function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.createSession(sha256(token), user.id, SESSION_DAYS);
  res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_DAYS * 86400));
}

async function currentUser(req) {
  const token = readCookie(req, COOKIE);
  return token ? db.findSessionUser(sha256(token)) : null;
}

// Limita tentativas erradas de login: 10 a cada 15 minutos por endereço
const failures = new Map();
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
function blocked(ip) {
  const entry = failures.get(ip);
  if (entry && entry.until < Date.now()) failures.delete(ip);
  return (failures.get(ip)?.count || 0) >= 10;
}
function addFailure(ip) {
  const entry = failures.get(ip) || { count: 0, until: Date.now() + 15 * 60000 };
  entry.count++;
  failures.set(ip, entry);
}

// ---- SSE ----
function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients.keys()) send(res, event, data);
}
function findClient(id) {
  return [...clients].find(([, client]) => client.id === id);
}
// Quem está em qual call, com o nome e o estado do microfone
function voiceState() {
  const members = [...voice].map(([id, state]) => ({ id, userId: findClient(id)?.[1].user.id, name: findClient(id)?.[1].user.name, ...state }))
    .filter((member) => member.name);
  return { rev: voiceRev, members };
}
function voiceChanged() {
  voiceRev++;
  broadcast('voice', voiceState());
}
function leaveVoice(id) {
  if (voice.delete(id)) voiceChanged();
}
function endShares(id) {
  for (const [channel, share] of shares) {
    if (share.id !== id) continue;
    shares.delete(channel);
    broadcast('share', { channel, share: null });
  }
}

// ---- HTTP ----
function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  // Exigir JSON impede que outro site mande formulários para cá usando o cookie
  if (!String(req.headers['content-type']).startsWith('application/json')) {
    return Promise.reject(new Error('Envie JSON'));
  }
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 100000) {
        reject(new Error('Mensagem grande demais'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body) || {}); }
      catch { reject(new Error('JSON inválido')); }
    });
    req.on('error', reject);
  });
}

// ---- GIFs do Tenor e do Giphy ----
// O link de compartilhamento abre uma página; o GIF de verdade está na tag og:image dela.
const GIF_SITES = {
  'tenor.com': /^media\d*\.tenor\.com$/,
  'www.tenor.com': /^media\d*\.tenor\.com$/,
  'giphy.com': /^(media\d*|i)\.giphy\.com$/,
  'www.giphy.com': /^(media\d*|i)\.giphy\.com$/,
};
const embeds = new Map(); // link -> { image, width, height } ou null, para não buscar de novo

function metaContent(html, property) {
  const tag = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*>`, 'i'))?.[0];
  return tag?.match(/content=["']([^"']+)["']/i)?.[1];
}

async function findGif(link) {
  if (embeds.has(link)) return embeds.get(link);
  let result = null;
  try {
    const url = new URL(link);
    const mediaHost = url.protocol === 'https:' && GIF_SITES[url.hostname];
    if (mediaHost) {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 DeltaChat' }, signal: AbortSignal.timeout(6000) });
      const finalHost = new URL(res.url).hostname;
      if (res.ok && GIF_SITES[finalHost]) {
        const html = (await res.text()).slice(0, 2000000);
        const image = new URL(metaContent(html, 'og:image') || '');
        if (image.protocol === 'https:' && mediaHost.test(image.hostname)) {
          result = {
            image: image.href,
            width: Number(metaContent(html, 'og:image:width')) || null,
            height: Number(metaContent(html, 'og:image:height')) || null,
          };
        }
      }
    }
  } catch {
    return null; // site fora do ar ou demorou: tenta de novo na próxima vez
  }
  if (embeds.size > 1000) embeds.delete(embeds.keys().next().value);
  embeds.set(link, result);
  return result;
}

function validName(name) {
  return /^[\p{L}\p{N}_. -]{2,24}$/u.test(name);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }

  if (route === 'GET /me') {
    const user = await currentUser(req);
    if (!user) return reply(res, 401, { inviteRequired: Boolean(INVITE_CODE) });
    return reply(res, 200, { user });
  }

  if (route === 'POST /register') {
    const body = await readJson(req);
    const name = clean(body.name, 24).replace(/\s+/g, ' ');
    const password = String(body.password ?? '');
    if (INVITE_CODE && body.invite !== INVITE_CODE) return reply(res, 403, { error: 'Código de convite errado' });
    if (!validName(name)) return reply(res, 400, { error: 'Nome deve ter de 2 a 24 letras, números, espaço, ponto, - ou _' });
    if (password.length < 6 || password.length > 200) return reply(res, 400, { error: 'A senha precisa ter pelo menos 6 caracteres' });
    let user;
    try {
      user = await db.createUser(name, await hashPassword(password));
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return reply(res, 409, { error: 'Esse nome já está em uso' });
      throw error;
    }
    await startSession(req, res, user);
    broadcast('user', user);
    return reply(res, 201, { user });
  }

  if (route === 'POST /login') {
    const ip = clientIp(req);
    if (blocked(ip)) return reply(res, 429, { error: 'Muitas tentativas. Espere 15 minutos.' });
    const body = await readJson(req);
    const found = await db.findUserByName(clean(body.name, 24));
    if (!found || !await checkPassword(String(body.password ?? ''), found.password_hash)) {
      addFailure(ip);
      return reply(res, 401, { error: 'Nome ou senha incorretos' });
    }
    const user = { id: found.id, name: found.name };
    await startSession(req, res, user);
    return reply(res, 200, { user });
  }

  if (route === 'POST /logout') {
    const token = readCookie(req, COOKIE);
    if (token) await db.deleteSession(sha256(token));
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return reply(res, 200, {});
  }

  // Daqui para baixo, só quem fez login
  const user = await currentUser(req);
  if (!user) return reply(res, 401, { error: 'Faça login de novo' });

  // Conexão aberta por onde o servidor empurra as novidades (SSE)
  if (route === 'GET /events') {
    const [channels, users] = await Promise.all([db.listChannels(), db.listUsers()]);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    });
    const id = crypto.randomUUID();
    clients.set(res, { id, user });
    send(res, 'init', {
      id, user, channels, users, iceServers,
      shares: [...shares].map(([channel, share]) => ({ channel, share })),
      voice: voiceState(),
    });
    broadcast('online', online());
    res.on('close', () => {
      leaveVoice(id);
      clients.delete(res);
      endShares(id);
      broadcast('online', online());
    });
    return;
  }

  if (route === 'GET /embed') {
    return reply(res, 200, { embed: await findGif(clean(url.searchParams.get('url'), 2000)) });
  }

  if (route === 'GET /messages') {
    const channel = Number(url.searchParams.get('channel'));
    const before = Number(url.searchParams.get('before')) || 0;
    if (!Number.isInteger(channel) || channel < 1) return reply(res, 400, { error: 'Canal inválido' });
    const messages = await db.listMessages(channel, before, PAGE_SIZE);
    return reply(res, 200, { messages, complete: messages.length < PAGE_SIZE });
  }

  if (route === 'POST /messages') {
    const body = await readJson(req);
    const text = clean(body.text, 2000);
    const channel = (await db.listChannels()).find((c) => c.id === body.channel);
    if (!text || !channel) return reply(res, 400, { error: 'Mensagem inválida' });
    const message = await db.createMessage(channel.id, user, text);
    broadcast('message', message);
    return reply(res, 201, message);
  }

  if (route === 'POST /channels') {
    const body = await readJson(req);
    const type = body.type === 'voice' ? 'voice' : 'text';
    // Canal de texto vira "nome-assim"; canal de voz aceita espaços e maiúsculas
    const name = type === 'text'
      ? clean(body.name, 24).toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '')
      : clean(body.name, 24).replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} ._-]/gu, '').trim();
    if (!name) return reply(res, 400, { error: 'Nome de canal inválido' });
    const existing = (await db.listChannels()).find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (existing?.type === type) return reply(res, 200, existing);
    if (existing) return reply(res, 409, { error: 'Já existe um canal com esse nome' });
    if (await db.countChannels() >= MAX_CHANNELS) return reply(res, 400, { error: 'Limite de canais atingido' });
    try {
      const channel = await db.createChannel(name, type);
      broadcast('channel', channel);
      return reply(res, 201, channel);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return reply(res, 409, { error: 'Esse canal já existe' });
      throw error;
    }
  }

  // As ações abaixo vêm de uma aba específica: confere se a aba é mesmo deste usuário
  const body = ['POST /share', 'POST /signal', 'POST /voice'].includes(route) ? await readJson(req) : null;
  const client = body && findClient(body.from)?.[1];
  if (body && client?.user.id !== user.id) return reply(res, 400, { error: 'Conexão não encontrada. Recarregue a página.' });

  // Começar ou parar de transmitir a tela (uma transmissão por canal)
  if (route === 'POST /share') {
    if (!body.on) {
      endShares(client.id);
      return reply(res, 200, {});
    }
    if (!(await db.listChannels()).some((c) => c.id === body.channel)) return reply(res, 400, { error: 'Canal inválido' });
    // Na call, só quem está nela pode transmitir
    const target = (await db.listChannels()).find((c) => c.id === body.channel);
    if (target.type === 'voice' && voice.get(client.id)?.channel !== target.id) return reply(res, 400, { error: 'Entre na call para transmitir nela' });
    const current = shares.get(body.channel);
    if (current && current.id !== client.id) return reply(res, 409, { error: 'Já tem alguém transmitindo neste canal' });
    endShares(client.id);
    const share = { id: client.id, name: user.name };
    shares.set(body.channel, share);
    broadcast('share', { channel: body.channel, share });
    return reply(res, 201, {});
  }

  // Entrar, sair ou mudar o microfone numa call. channel: null sai da call.
  if (route === 'POST /voice') {
    if (body.channel == null) {
      leaveVoice(client.id);
      return reply(res, 200, { voice: voiceState() });
    }
    const target = (await db.listChannels()).find((c) => c.id === body.channel && c.type === 'voice');
    if (!target) return reply(res, 400, { error: 'Canal de voz inválido' });
    // A mesma pessoa só fica numa call por vez: tira as outras abas dela
    for (const [id] of voice) {
      if (id !== client.id && findClient(id)?.[1].user.id === user.id) voice.delete(id);
    }
    voice.set(client.id, { channel: target.id, muted: Boolean(body.muted), deafened: Boolean(body.deafened) });
    voiceChanged();
    return reply(res, 200, { voice: voiceState() });
  }

  // Só repassa o aperto de mão do WebRTC; o áudio e o vídeo não passam pelo servidor
  if (route === 'POST /signal') {
    const target = findClient(body.to)?.[0];
    if (!target) return reply(res, 404, { error: 'Usuário desconectado' });
    send(target, 'signal', { from: client.id, type: body.type, sdp: body.sdp });
    return reply(res, 200, {});
  }

  reply(res, 404, { error: 'Não encontrado' });
}

const server = http.createServer(async (req, res) => {
  try {
    await handle(req, res);
  } catch (error) {
    const known = ['Envie JSON', 'JSON inválido', 'Mensagem grande demais'].includes(error.message);
    if (!known) console.error(error);
    if (res.headersSent) return res.end();
    reply(res, known ? 400 : 500, { error: known ? error.message : 'Erro no servidor' });
  }
});

// Mantém as conexões vivas atrás de proxies
setInterval(() => {
  for (const res of clients.keys()) res.write(': ping\n\n');
}, 25000);

db.connect()
  .then(() => {
    db.deleteExpiredSessions().catch(console.error);
    setInterval(() => db.deleteExpiredSessions().catch(console.error), 86400000);
    server.listen(PORT, () => console.log(`DeltaChat rodando em http://localhost:${PORT}`));
  })
  .catch((error) => {
    console.error('Não consegui conectar ao MySQL. Confira DATABASE_URL ou DB_HOST, DB_USER, DB_PASSWORD e DB_NAME.');
    console.error(error.message);
    process.exit(1);
  });
