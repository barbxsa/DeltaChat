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
// Quem está online e com qual status: [{ id, status }]. Invisível não aparece.
// "Online" vira "Ausente" quando todas as abas da pessoa estão paradas há um tempo.
const STATUSES = new Set(['online', 'idle', 'dnd', 'invisible']);
function online() {
  const byUser = new Map();
  for (const client of clients.values()) {
    const entry = byUser.get(client.user.id) || { status: client.user.status, idle: true };
    entry.idle &&= Boolean(client.idle);
    byUser.set(client.user.id, entry);
  }
  return [...byUser].filter(([, e]) => e.status !== 'invisible')
    .map(([id, e]) => ({ id, status: e.status === 'online' && e.idle ? 'idle' : e.status }));
}

// O que os outros veem de um usuário: sem o status escolhido (que pode ser "invisível")
const publicUser = ({ status, ...user }) => user;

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
const typingAt = new Map(); // "usuário:canal" -> último aviso de digitando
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

// Corpo cru (imagens), com limite de tamanho
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Imagem grande demais'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Confere pelos primeiros bytes se é mesmo uma imagem, sem confiar no que o navegador diz
function imageType(data) {
  if (data.length < 12) return null;
  const head = data.toString('latin1', 0, 12);
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (data[0] === 0x89 && head.slice(1, 4) === 'PNG') return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Reações aceitas (os ícones ficam no navegador; aqui só os nomes)
const REACTIONS = new Set(['like', 'heart', 'laugh', 'wow', 'sad', 'angry', 'fire', 'clap', 'star', 'trophy',
  'crown', 'check', 'xmark', 'dislike', 'eye', 'skull', 'ghost', 'brain', 'gamepad', 'question']);

// Reação com GIF: "gif:" + servidor e caminho do GIF pequeno (só servidores de GIF conhecidos)
const GIF_REACTION = /^gif:(static\d*\.klipy\.com|media\d*\.tenor\.com)\/(?!.*\.\.)[A-Za-z0-9_.\/-]{1,200}$/;
const validReaction = (key) => REACTIONS.has(key) || GIF_REACTION.test(key);

const MAX_IMAGE = 8 * 1024 * 1024; // 8 MB por imagem (dá para GIF de perfil)

// Atualiza o usuário em todas as abas abertas e avisa todo mundo
function userChanged(user) {
  for (const client of clients.values()) if (client.user.id === user.id) client.user = user;
  broadcast('user', publicUser(user));
  if (voice.size) voiceChanged(); // a lista da call leva o nome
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

// ---- Busca de GIFs (API da KLIPY, no formato da antiga API do Tenor, que o Google desligou).
// A chave fica só aqui no servidor. ----
const GIF_API = process.env.KLIPY_URL || 'https://api.klipy.com/v2';
const GIF_MEDIA = /^https:\/\/(static\d*\.klipy\.com|media\d*\.tenor\.com)\//;
const gifSearches = new Map(); // busca -> { at, data }, por 10 minutos

async function searchGifs(term, pos) {
  const cacheKey = term + '|' + pos;
  const cached = gifSearches.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60000) return cached.data;
  const params = new URLSearchParams({
    key: process.env.KLIPY_API_KEY, limit: '24',
    media_filter: 'gif,tinygif', contentfilter: 'medium', locale: 'pt_BR', country: 'BR',
  });
  if (term) params.set('q', term);
  if (pos) params.set('pos', pos);
  const res = await fetch(`${GIF_API}/${term ? 'search' : 'featured'}?${params}`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('KLIPY respondeu ' + res.status);
  const body = await res.json();
  const results = (body.results || []).map((item) => {
    const gif = item.media_formats?.gif, tiny = item.media_formats?.tinygif || gif;
    if (!GIF_MEDIA.test(gif?.url) || !GIF_MEDIA.test(tiny?.url)) return null;
    return {
      id: String(item.id), title: String(item.content_description || '').slice(0, 120),
      url: gif.url, w: gif.dims?.[0] || null, h: gif.dims?.[1] || null,
      preview: tiny.url, pw: tiny.dims?.[0] || null, ph: tiny.dims?.[1] || null,
    };
  }).filter(Boolean);
  const data = { results, next: String(body.next || '') };
  if (gifSearches.size > 300) gifSearches.delete(gifSearches.keys().next().value);
  gifSearches.set(cacheKey, { at: Date.now(), data });
  return data;
}

// Canal de texto vira "nome-assim"; canal de voz aceita espaços e maiúsculas
function channelName(type, raw) {
  return type === 'text'
    ? clean(raw, 24).toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '')
    : clean(raw, 24).replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} ._-]/gu, '').trim();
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
    broadcast('user', publicUser(user));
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
    const user = await db.getUser(found.id);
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
      id, user, channels, users: users.map(publicUser), iceServers,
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

  // Fotos de perfil e capas. O id muda a cada imagem nova, então pode guardar em cache para sempre.
  const media = url.pathname.match(/^\/media\/(\d+)$/);
  if (req.method === 'GET' && media) {
    const file = await db.getMedia(Number(media[1]));
    if (!file) return reply(res, 404, { error: 'Imagem não encontrada' });
    res.writeHead(200, {
      'Content-Type': file.mime,
      'Content-Length': file.data.length,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(file.data);
  }

  // Status escolhido: online, ausente, não perturbe ou invisível
  if (route === 'POST /status') {
    const body = await readJson(req);
    if (!STATUSES.has(body.status)) return reply(res, 400, { error: 'Status inválido' });
    const updated = await db.updateStatus(user.id, body.status);
    for (const client of clients.values()) if (client.user.id === user.id) client.user = updated;
    broadcast('online', online());
    return reply(res, 200, { user: updated });
  }

  // Nome, "sobre mim", cor do perfil e remover foto ou capa
  if (route === 'POST /profile') {
    const body = await readJson(req);
    const changes = {};
    if (body.name !== undefined) {
      const name = clean(body.name, 24).replace(/\s+/g, ' ');
      if (!validName(name)) return reply(res, 400, { error: 'Nome deve ter de 2 a 24 letras, números, espaço, ponto, - ou _' });
      changes.name = name;
    }
    if (body.bio !== undefined) changes.bio = clean(body.bio, 190);
    if (body.color !== undefined) {
      if (body.color && !/^#[0-9a-f]{6}$/i.test(body.color)) return reply(res, 400, { error: 'Cor inválida' });
      changes.color = body.color || null;
    }
    let updated;
    try {
      updated = await db.updateProfile(user.id, changes);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return reply(res, 409, { error: 'Esse nome já está em uso' });
      throw error;
    }
    if (body.avatar === null) updated = await db.setUserImage(user.id, 'avatar', null, null);
    if (body.banner === null) updated = await db.setUserImage(user.id, 'banner', null, null);
    userChanged(updated);
    return reply(res, 200, { user: updated });
  }

  // Envio de foto de perfil ou capa: o corpo é a própria imagem (GIF, PNG, JPG ou WEBP)
  const upload = url.pathname.match(/^\/profile\/(avatar|banner)$/);
  if (req.method === 'POST' && upload) {
    if (!String(req.headers['content-type']).startsWith('image/')) return reply(res, 400, { error: 'Envie uma imagem' });
    const data = await readBody(req, MAX_IMAGE);
    const mime = imageType(data);
    if (!mime) return reply(res, 400, { error: 'Use uma imagem GIF, PNG, JPG ou WEBP' });
    const updated = await db.setUserImage(user.id, upload[1], mime, data);
    userChanged(updated);
    return reply(res, 200, { user: updated });
  }

  // Só admin: excluir canal (as mensagens dele vão junto)
  if (route === 'POST /channels/delete') {
    if (!user.admin) return reply(res, 403, { error: 'Só admin pode excluir canais' });
    const body = await readJson(req);
    const channels = await db.listChannels();
    const target = channels.find((c) => c.id === body.id);
    if (!target) return reply(res, 404, { error: 'Canal não encontrado' });
    if (target.type === 'text' && channels.filter((c) => c.type === 'text').length === 1) {
      return reply(res, 400, { error: 'Precisa sobrar pelo menos um canal de texto' });
    }
    await db.deleteChannel(target.id);
    let voiceTouched = false;
    for (const [id, state] of voice) if (state.channel === target.id) { voice.delete(id); voiceTouched = true; }
    if (shares.has(target.id)) {
      shares.delete(target.id);
      broadcast('share', { channel: target.id, share: null });
    }
    broadcast('channel-deleted', { id: target.id });
    if (voiceTouched) voiceChanged();
    return reply(res, 200, {});
  }

  // Só admin: renomear canal
  if (route === 'POST /channels/rename') {
    if (!user.admin) return reply(res, 403, { error: 'Só admin pode renomear canais' });
    const body = await readJson(req);
    const channels = await db.listChannels();
    const target = channels.find((c) => c.id === body.id);
    if (!target) return reply(res, 404, { error: 'Canal não encontrado' });
    const name = channelName(target.type, body.name);
    if (!name) return reply(res, 400, { error: 'Nome de canal inválido' });
    if (name === target.name) return reply(res, 200, target);
    if (channels.some((c) => c.id !== target.id && c.name.toLowerCase() === name.toLowerCase())) {
      return reply(res, 409, { error: 'Já existe um canal com esse nome' });
    }
    try {
      await db.renameChannel(target.id, name);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return reply(res, 409, { error: 'Já existe um canal com esse nome' });
      throw error;
    }
    broadcast('channel-updated', { id: target.id, name });
    return reply(res, 200, { ...target, name });
  }

  // Só admin: mudar a ordem dos canais. ids = todos os canais, na ordem nova
  if (route === 'POST /channels/order') {
    if (!user.admin) return reply(res, 403, { error: 'Só admin pode mudar a ordem dos canais' });
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? body.ids : [];
    const known = new Set((await db.listChannels()).map((c) => c.id));
    if (ids.length !== known.size || new Set(ids).size !== ids.length || !ids.every((id) => known.has(id))) {
      return reply(res, 409, { error: 'A lista de canais mudou. Tente de novo.' });
    }
    await db.reorderChannels(ids);
    broadcast('channels-order', { ids });
    return reply(res, 200, {});
  }

  if (route === 'GET /gifs') {
    if (!process.env.KLIPY_API_KEY) return reply(res, 503, { error: 'A busca de GIFs ainda não foi configurada (falta KLIPY_API_KEY no servidor)' });
    try {
      return reply(res, 200, await searchGifs(clean(url.searchParams.get('q'), 50), clean(url.searchParams.get('pos'), 100)));
    } catch (error) {
      console.error('Busca de GIFs:', error.message);
      return reply(res, 502, { error: 'Não deu para buscar GIFs agora' });
    }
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

  // Imagem colada ou arrastada no chat: sobe primeiro, depois vai junto com a mensagem
  if (route === 'POST /attachments') {
    if (!String(req.headers['content-type']).startsWith('image/')) return reply(res, 400, { error: 'Envie uma imagem' });
    const data = await readBody(req, MAX_IMAGE);
    const mime = imageType(data);
    if (!mime) return reply(res, 400, { error: 'Use uma imagem GIF, PNG, JPG ou WEBP' });
    return reply(res, 201, { id: await db.saveAttachment(user.id, mime, data) });
  }

  if (route === 'POST /messages') {
    const body = await readJson(req);
    const text = clean(body.text, 2000);
    const channel = (await db.listChannels()).find((c) => c.id === body.channel);
    // Até 4 imagens, todas enviadas por esta pessoa
    const wanted = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 4)
      .map((a) => ({ id: Number(a?.id), w: Math.round(Number(a?.w)) || null, h: Math.round(Number(a?.h)) || null }))
      .filter((a) => Number.isInteger(a.id) && a.id > 0);
    const owned = await db.ownedMedia(wanted.map((a) => a.id), user.id);
    const attachments = wanted.filter((a) => owned.has(a.id));
    if ((!text && !attachments.length) || !channel) return reply(res, 400, { error: 'Mensagem inválida' });
    // Resposta: a mensagem original precisa existir e estar no mesmo canal
    let answer = null;
    if (body.replyTo != null) {
      const target = await db.replyTarget(Number(body.replyTo) || 0);
      if (!target || target.channel !== channel.id) return reply(res, 400, { error: 'A mensagem que você está respondendo não existe mais' });
      answer = target.reply;
    }
    const message = await db.createMessage(channel.id, user, text, attachments, answer);
    broadcast('message', message);
    return reply(res, 201, message);
  }

  // Editar: só quem escreveu
  if (route === 'POST /messages/edit') {
    const body = await readJson(req);
    const text = clean(body.text, 2000);
    const message = await db.getMessage(Number(body.id) || 0);
    if (!message) return reply(res, 404, { error: 'Mensagem não encontrada' });
    if (message.user_id !== user.id) return reply(res, 403, { error: 'Só dá para editar as suas mensagens' });
    if (!text && !message.attachments.length) return reply(res, 400, { error: 'A mensagem não pode ficar vazia' });
    const editedAt = await db.editMessage(message.id, text);
    const change = { id: Number(message.id), channel: message.channel_id, text, editedAt };
    broadcast('message-edited', change);
    return reply(res, 200, change);
  }

  // Reagir ou tirar a reação
  if (route === 'POST /reactions') {
    const body = await readJson(req);
    const key = String(body.reaction ?? '');
    if (!validReaction(key)) return reply(res, 400, { error: 'Reação inválida' });
    const message = await db.getMessage(Number(body.id) || 0);
    if (!message) return reply(res, 404, { error: 'Mensagem não encontrada' });
    const on = Boolean(body.on);
    if (on && await db.countReactionKinds(message.id) >= 20) return reply(res, 400, { error: 'Essa mensagem já tem reações demais' });
    await db.setReaction(message.id, user.id, key, on);
    const change = { id: Number(message.id), channel: message.channel_id, reaction: key, userId: user.id, on };
    broadcast('reaction', change);
    return reply(res, 200, change);
  }

  // Apagar: quem escreveu ou admin
  if (route === 'POST /messages/delete') {
    const body = await readJson(req);
    const message = await db.getMessage(Number(body.id) || 0);
    if (!message) return reply(res, 404, { error: 'Mensagem não encontrada' });
    if (message.user_id !== user.id && !user.admin) return reply(res, 403, { error: 'Só dá para apagar as suas mensagens' });
    await db.deleteMessage(message);
    broadcast('message-deleted', { id: Number(message.id), channel: message.channel_id });
    return reply(res, 200, {});
  }

  // "Fulano está digitando...": só repassa para todos (no máximo um aviso a cada 2s por pessoa e canal)
  if (route === 'POST /typing') {
    const body = await readJson(req);
    const key = user.id + ':' + body.channel;
    if (Date.now() - (typingAt.get(key) || 0) < 2000) return reply(res, 200, {});
    const target = (await db.listChannels()).find((c) => c.id === body.channel && c.type === 'text');
    if (!target) return reply(res, 400, { error: 'Canal inválido' });
    typingAt.set(key, Date.now());
    if (typingAt.size > 500) typingAt.delete(typingAt.keys().next().value);
    broadcast('typing', { channel: target.id, userId: user.id });
    return reply(res, 200, {});
  }

  if (route === 'POST /channels') {
    const body = await readJson(req);
    const type = body.type === 'voice' ? 'voice' : 'text';
    const name = channelName(type, body.name);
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
  const body = ['POST /share', 'POST /signal', 'POST /voice', 'POST /presence'].includes(route) ? await readJson(req) : null;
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

  // A aba avisa se a pessoa está parada (sem mexer no mouse ou teclado)
  if (route === 'POST /presence') {
    const idle = Boolean(body.idle);
    if (client.idle !== idle) {
      client.idle = idle;
      broadcast('online', online());
    }
    return reply(res, 200, {});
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
    const known = ['Envie JSON', 'JSON inválido', 'Mensagem grande demais', 'Imagem grande demais'].includes(error.message);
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
