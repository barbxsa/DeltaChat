// Chat em tempo real sem dependências. Rode com: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_MESSAGES = 100; // histórico guardado por sala
const MAX_ROOMS = 50;

const rooms = { geral: [], links: [] }; // tudo em memória: some ao reiniciar
const clients = new Map(); // conexão -> { id, name }
const shares = Object.create(null); // sala -> { id, name } de quem transmite a tela

const clean = (value, max) => String(value ?? '').trim().slice(0, max);
const online = () => [...new Set([...clients.values()].map((c) => c.name))].sort();

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients.keys()) send(res, event, data);
}
function findClient(id) {
  return [...clients].find(([, client]) => client.id === id);
}
function endShares(id) {
  for (const room of Object.keys(shares)) {
    if (shares[room].id !== id) continue;
    delete shares[room];
    broadcast('share', { room, share: null });
  }
}
function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }

  // Conexão aberta por onde o servidor empurra as novidades (SSE)
  if (route === 'GET /events') {
    const name = clean(url.searchParams.get('name'), 24);
    if (!name) return reply(res, 400, { error: 'Nome obrigatório' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    });
    const id = randomUUID();
    clients.set(res, { id, name });
    send(res, 'init', { id, rooms, shares });
    broadcast('online', online());
    res.on('close', () => {
      clients.delete(res);
      endShares(id);
      broadcast('online', online());
    });
    return;
  }

  try {
    if (route === 'POST /messages') {
      const body = await readJson(req);
      const name = clean(body.name, 24);
      const text = clean(body.text, 2000);
      if (!name || !text || !Object.hasOwn(rooms, body.room)) {
        return reply(res, 400, { error: 'Mensagem inválida' });
      }
      const message = { room: body.room, name, text, at: Date.now() };
      rooms[body.room].push(message);
      if (rooms[body.room].length > MAX_MESSAGES) rooms[body.room].shift();
      broadcast('message', message);
      return reply(res, 201, message);
    }

    if (route === 'POST /rooms') {
      const body = await readJson(req);
      const room = clean(body.room, 24).toLowerCase()
        .replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '');
      if (!room) return reply(res, 400, { error: 'Nome de sala inválido' });
      if (!Object.hasOwn(rooms, room)) {
        if (Object.keys(rooms).length >= MAX_ROOMS) {
          return reply(res, 400, { error: 'Limite de salas atingido' });
        }
        rooms[room] = [];
        broadcast('room', room);
      }
      return reply(res, 201, { room });
    }

    // Começar ou parar de transmitir a tela (uma transmissão por sala)
    if (route === 'POST /share') {
      const body = await readJson(req);
      const client = findClient(body.id)?.[1];
      if (!client) return reply(res, 400, { error: 'Usuário desconectado' });
      if (!body.on) {
        endShares(client.id);
        return reply(res, 200, {});
      }
      if (!Object.hasOwn(rooms, body.room)) return reply(res, 400, { error: 'Sala inválida' });
      if (shares[body.room] && shares[body.room].id !== client.id) {
        return reply(res, 409, { error: 'Já tem alguém transmitindo nesta sala' });
      }
      endShares(client.id);
      shares[body.room] = client;
      broadcast('share', { room: body.room, share: client });
      return reply(res, 201, {});
    }

    // Só repassa o aperto de mão do WebRTC; o vídeo não passa pelo servidor
    if (route === 'POST /signal') {
      const { from, to, type, sdp } = await readJson(req);
      const target = findClient(to)?.[0];
      if (!target || !findClient(from)) return reply(res, 404, { error: 'Usuário desconectado' });
      send(target, 'signal', { from, type, sdp });
      return reply(res, 200, {});
    }
  } catch (error) {
    return reply(res, 400, { error: error.message });
  }

  reply(res, 404, { error: 'Não encontrado' });
});

// Mantém as conexões vivas atrás de proxies
setInterval(() => {
  for (const res of clients.keys()) res.write(': ping\n\n');
}, 25000);

server.listen(PORT, () => console.log(`DeltaChat rodando em http://localhost:${PORT}`));
