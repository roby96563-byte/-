const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const PORT = Number(process.env.PORT) || 3000;
const MAX_MESSAGE_LENGTH = 4000;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function emptyState() {
  return { rooms: [], messages: {} };
}

function normalizeState(state) {
  if (!state || typeof state !== 'object') return emptyState();
  return {
    rooms: Array.isArray(state.rooms) ? state.rooms : [],
    messages: state.messages && typeof state.messages === 'object' ? state.messages : {}
  };
}

fs.mkdirSync(DATA_DIR, { recursive: true });
let state;
try {
  state = normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Could not read state.json; starting with empty state:', error.message);
  state = emptyState();
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

let saveQueue = Promise.resolve();
function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  saveQueue = saveQueue
    .catch(() => {})
    .then(async () => {
      const tempFile = `${STATE_FILE}.tmp`;
      await fs.promises.writeFile(tempFile, snapshot, 'utf8');
      await fs.promises.rename(tempFile, STATE_FILE);
    })
    .catch((error) => console.error('Could not save state:', error));
  return saveQueue;
}

function safeStaticPath(urlPath, baseDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const normalized = path.normalize(decoded).replace(/^([/\\])+/, '');
  const target = path.resolve(baseDir, normalized || 'index.html');
  const prefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (target !== baseDir && !target.startsWith(prefix)) return null;
  return target;
}

function serveFile(response, filePath) {
  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    const type = MIME_TYPES[path.extname(filePath).toLowerCase()];
    if (!type) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(response);
  });
}

const server = http.createServer((request, response) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  } catch {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Bad request');
    return;
  }

  // The project-root design reference is available for inspection without exposing source files.
  if (pathname === '/design/дизайн.jpg') {
    serveFile(response, path.join(ROOT, 'дизайн.jpg'));
    return;
  }

  const filePath = safeStaticPath(pathname, PUBLIC_DIR);
  if (!filePath) {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Bad request');
    return;
  }
  serveFile(response, filePath);
});

const wss = new WebSocketServer({ server });
const clients = new Set();

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function roomPresence(room) {
  let onlineCount = 0;
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN && client.joinedRooms.has(room.id)) onlineCount += 1;
  }
  return {
    id: room.id,
    kind: room.kind,
    title: room.title,
    createdAt: room.createdAt,
    lastMessage: (state.messages[room.id] || []).slice(-1)[0] || null,
    onlineCount
  };
}

function broadcastPresence() {
  const rooms = state.rooms.map(roomPresence);
  const onlineCount = [...clients].filter((client) => client.readyState === WebSocket.OPEN).length;
  for (const client of clients) send(client, { type: 'presence', rooms, onlineCount });
}

function findRoom(roomId) {
  return state.rooms.find((room) => room.id === roomId);
}

function cleanName(value, fallback = 'Гость') {
  if (typeof value !== 'string') return fallback;
  const result = value.trim().replace(/\s+/g, ' ').slice(0, 40);
  return result || fallback;
}

function roomParticipants(room) {
  if (room.kind !== 'dm') return [];
  if (!Array.isArray(room.participants)) {
    room.participants = [
      { clientId: null, username: cleanName(room.createdBy) },
      { clientId: null, username: cleanName(room.title) }
    ];
  }
  room.participants = room.participants
    .map((participant) => typeof participant === 'string'
      ? { clientId: null, username: cleanName(participant) }
      : { clientId: typeof participant.clientId === 'string' ? participant.clientId : null, username: cleanName(participant.username) })
    .filter((participant) => participant.username);
  return room.participants;
}

function isParticipant(participant, socket) {
  return participant.clientId
    ? participant.clientId === socket.clientId
    : participant.username === socket.username;
}

function participantSockets(room, excludedSocket, activeOnly = false) {
  const participants = roomParticipants(room);
  const ownIndex = participants.findIndex((participant) => isParticipant(participant, excludedSocket));
  if (ownIndex < 0) return null;
  const others = participants.filter((_, index) => index !== ownIndex);
  return [...clients].filter((client) => {
    if (client === excludedSocket || client.readyState !== WebSocket.OPEN || !client.joinedRooms.has(room.id)) return false;
    if (activeOnly && !client.activeCalls.has(room.id)) return false;
    return others.some((participant) => isParticipant(participant, client));
  });
}

function relayCallSignal(socket, event) {
  const room = findRoom(event.roomId);
  if (!room || room.kind !== 'dm' || !socket.joinedRooms.has(event.roomId)) {
    send(socket, { type: 'call_reject', roomId: event.roomId, reason: 'unavailable' });
    return;
  }
  const participants = roomParticipants(room);
  if (participants.length !== 2) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'forbidden' });
    return;
  }
  if (!participants.some((participant) => isParticipant(participant, socket))) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'forbidden' });
    return;
  }

  const isOffer = event.type === 'call_offer';
  if ((isOffer || event.type === 'call_answer') && (!event.sdp || typeof event.sdp.sdp !== 'string')) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'invalid-sdp' });
    return;
  }
  const peers = participantSockets(room, socket, !isOffer);
  if (!peers || (isOffer && peers.length === 0)) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'offline' });
    return;
  }
  if (!peers.length) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'offline' });
    return;
  }

  if (isOffer) {
    socket.activeCalls.add(room.id);
    // A DM is one-to-one. Route an offer to one active device for the other participant.
    const peer = peers[0];
    peer.activeCalls.add(room.id);
    const forwarded = { type: event.type, roomId: room.id, sdp: event.sdp, username: socket.username };
    send(peer, forwarded);
    return;
  }

  const forwarded = { type: event.type, roomId: room.id, username: socket.username };
  if (event.type === 'call_answer') forwarded.sdp = event.sdp;
  if (event.type === 'call_ice') forwarded.candidate = event.candidate;
  if (event.type === 'call_reject') forwarded.reason = typeof event.reason === 'string' ? event.reason.slice(0, 80) : 'rejected';
  for (const peer of peers) send(peer, forwarded);

  if (event.type === 'call_end' || event.type === 'call_reject') {
    socket.activeCalls.delete(room.id);
    for (const peer of peers) peer.activeCalls.delete(room.id);
  }
}

function detachClient(socket) {
  for (const roomId of socket.activeCalls || []) {
    for (const peer of clients) {
      if (peer !== socket && peer.readyState === WebSocket.OPEN && peer.activeCalls.has(roomId)) {
        send(peer, { type: 'call_end', roomId, username: socket.username });
        peer.activeCalls.delete(roomId);
      }
    }
  }
  if (socket.activeCalls) socket.activeCalls.clear();
  clients.delete(socket);
  broadcastPresence();
}

function parseMessage(raw) {
  try {
    return JSON.parse(raw.toString());
  } catch {
    return null;
  }
}

wss.on('connection', (socket) => {
  socket.isAlive = true;
  socket.username = 'Гость';
  socket.clientId = null;
  socket.joinedRooms = new Set();
  socket.activeCalls = new Set();
  clients.add(socket);
  broadcastPresence();

  socket.on('pong', () => { socket.isAlive = true; });
  socket.on('message', async (raw) => {
    const event = parseMessage(raw);
    if (!event || typeof event.type !== 'string') return;

    if (event.type === 'auth') {
      const previousUsername = socket.username;
      socket.username = cleanName(event.username);
      if (typeof event.clientId === 'string' && event.clientId.length <= 80) socket.clientId = event.clientId;
      let participantsChanged = false;
      if (socket.clientId) {
        for (const room of state.rooms) {
          if (room.kind !== 'dm') continue;
          for (const participant of roomParticipants(room)) {
            if (participant.clientId === socket.clientId && participant.username !== socket.username) {
              participant.username = socket.username;
              participantsChanged = true;
            } else if (participant === roomParticipants(room)[0] && !participant.clientId && participant.username === previousUsername && room.createdBy === previousUsername) {
              participant.clientId = socket.clientId;
              participant.username = socket.username;
              participantsChanged = true;
            }
          }
        }
      }
      if (participantsChanged) await saveState();
      send(socket, { type: 'auth_ok', username: socket.username });
      broadcastPresence();
      return;
    }

    if (event.type === 'create_room') {
      if (event.kind !== 'group' && event.kind !== 'dm') return;
      const title = typeof event.title === 'string' ? event.title.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
      if (!title) {
        send(socket, { type: 'error', message: 'Укажите название комнаты.' });
        return;
      }
      const room = {
        id: crypto.randomUUID(),
        kind: event.kind,
        title,
        createdAt: new Date().toISOString(),
        createdBy: socket.username
      };
      if (event.kind === 'dm') {
        room.participants = [
          { clientId: socket.clientId, username: socket.username },
          { clientId: null, username: title }
        ];
      }
      state.rooms.push(room);
      state.messages[room.id] = [];
      await saveState();
      broadcastPresence();
      send(socket, { type: 'room_created', roomId: room.id });
      return;
    }

    if (event.type === 'join_room') {
      const room = findRoom(event.roomId);
      if (!room) {
        send(socket, { type: 'error', message: 'Эта комната больше не существует.' });
        return;
      }
      let participantChanged = false;
      if (room.kind === 'dm' && socket.clientId) {
        const peer = roomParticipants(room).find((participant) => !participant.clientId && participant.username === socket.username);
        if (peer) {
          peer.clientId = socket.clientId;
          participantChanged = true;
        }
      }
      socket.joinedRooms.add(room.id);
      if (participantChanged) await saveState();
      send(socket, {
        type: 'history',
        roomId: room.id,
        messages: state.messages[room.id] || []
      });
      broadcastPresence();
      return;
    }

    if (event.type === 'send_message') {
      const room = findRoom(event.roomId);
      if (!room || !socket.joinedRooms.has(room.id)) return;
      const text = typeof event.text === 'string' ? event.text.trim() : '';
      if (!text || text.length > MAX_MESSAGE_LENGTH) {
        if (text.length > MAX_MESSAGE_LENGTH) send(socket, { type: 'error', message: `Сообщение должно быть короче ${MAX_MESSAGE_LENGTH} символов.` });
        return;
      }
      const message = {
        id: crypto.randomUUID(),
        roomId: room.id,
        author: socket.username,
        text,
        timestamp: new Date().toISOString()
      };
      if (!state.messages[room.id]) state.messages[room.id] = [];
      state.messages[room.id].push(message);
      await saveState();
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN && client.joinedRooms.has(room.id)) {
          send(client, { type: 'new_message', message });
        }
      }
      broadcastPresence();
      return;
    }

    if (event.type === 'typing') {
      if (typeof event.roomId !== 'string' || !socket.joinedRooms.has(event.roomId)) return;
      for (const client of clients) {
        if (client !== socket && client.readyState === WebSocket.OPEN && client.joinedRooms.has(event.roomId)) {
          send(client, {
            type: 'typing',
            roomId: event.roomId,
            username: socket.username,
            isTyping: Boolean(event.isTyping)
          });
        }
      }
      return;
    }

    if (['call_offer', 'call_answer', 'call_ice', 'call_reject', 'call_end'].includes(event.type)) {
      relayCallSignal(socket, event);
    }
  });

  socket.on('close', () => detachClient(socket));
  socket.on('error', () => detachClient(socket));
});

const heartbeat = setInterval(() => {
  for (const socket of clients) {
    if (!socket.isAlive) {
      socket.terminate();
      clients.delete(socket);
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 25000);

wss.on('close', () => clearInterval(heartbeat));
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Messenger is available at http://0.0.0.0:${PORT}`);
});
