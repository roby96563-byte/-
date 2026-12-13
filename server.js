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
  return { users: [], sessions: [], rooms: [], messages: {} };
}

function normalizeState(input) {
  if (!input || typeof input !== 'object') return emptyState();
  const rooms = Array.isArray(input.rooms) ? input.rooms.map((room) => ({
    ...room,
    members: Array.isArray(room.members) ? [...new Set(room.members.filter((key) => typeof key === 'string'))] : [],
    ownerKey: typeof room.ownerKey === 'string' ? room.ownerKey : null
  })) : [];
  return {
    users: Array.isArray(input.users) ? input.users : [],
    sessions: Array.isArray(input.sessions) ? input.sessions : [],
    rooms,
    messages: input.messages && typeof input.messages === 'object' ? input.messages : {}
  };
}

fs.mkdirSync(DATA_DIR, { recursive: true });
let state;
try {
  state = normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Could not read state.json; starting with empty state:', error.message);
  state = emptyState();
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

let saveQueue = Promise.resolve();
function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  saveQueue = saveQueue
    .catch(() => {})
    .then(async () => {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      const tempFile = STATE_FILE + '.tmp';
      await fs.promises.writeFile(tempFile, snapshot, 'utf8');
      await fs.promises.rename(tempFile, STATE_FILE);
    });
  return saveQueue.catch((error) => {
    console.error('Could not save state:', error);
    throw error;
  });
}

saveState().catch(() => {});

function safeStaticPath(urlPath, baseDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const normalized = path.normalize(decoded).replace(/^([/\\])+/, '');
  const target = path.resolve(baseDir, normalized || 'index.html');
  const prefix = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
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
  if (pathname === '/design/дизайн.jpg') {
    serveFile(response, path.join(ROOT, 'дизайн.jpg'));
    return;
  }
  if (pathname === '/design/Патриот.jpg') {
    serveFile(response, path.join(ROOT, 'Патриот.jpg'));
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

function sendError(socket, message) {
  send(socket, { type: 'error', error: message, message });
}

function sendAuthError(socket, message) {
  send(socket, { type: 'auth_error', message });
}

function findUser(usernameKey) {
  return state.users.find((user) => user.usernameKey === usernameKey);
}

function findRoom(roomId) {
  return state.rooms.find((room) => room.id === roomId);
}

function normalizeUsername(value) {
  if (typeof value !== 'string') return null;
  const username = value.trim();
  if (!username || username.length > 40 || /[\u0000-\u001f\u007f]/.test(username)) return null;
  return { username, usernameKey: username.toLowerCase() };
}

function verifyPassword(user, password) {
  if (!user || typeof password !== 'string') return false;
  try {
    const salt = Buffer.from(user.salt, 'hex');
    const expected = Buffer.from(user.passwordHash, 'hex');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.scryptSync(password, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function authenticatedSocket(socket, user, token) {
  socket.authenticated = true;
  socket.username = user.username;
  socket.usernameKey = user.usernameKey;
  socket.sessionToken = token;
}

function visibleRoom(room, socket) {
  const lastMessage = (state.messages[room.id] || []).slice(-1)[0] || null;
  let title = room.title;
  if (room.kind === 'dm') {
    const otherKey = room.members.find((key) => key !== socket.usernameKey);
    const otherUser = otherKey ? findUser(otherKey) : null;
    title = otherUser ? otherUser.username : room.title;
  }
  let onlineCount = 0;
  for (const client of clients) {
    if (client.authenticated && client.readyState === WebSocket.OPEN &&
        client.usernameKey && room.members.includes(client.usernameKey) &&
        client.joinedRooms.has(room.id)) onlineCount += 1;
  }
  return {
    id: room.id,
    kind: room.kind,
    title,
    createdAt: room.createdAt,
    lastMessage,
    onlineCount
  };
}

function presenceFor(socket) {
  const rooms = state.rooms
    .filter((room) => Array.isArray(room.members) && room.members.includes(socket.usernameKey))
    .map((room) => visibleRoom(room, socket));
  const onlineCount = [...clients].filter((client) => client.authenticated && client.readyState === WebSocket.OPEN).length;
  return { type: 'presence', rooms, onlineCount };
}

function sendPresence(socket) {
  if (socket.authenticated) send(socket, presenceFor(socket));
}

function broadcastPresence(exceptSocket = null) {
  for (const client of clients) {
    if (client !== exceptSocket) sendPresence(client);
  }
}

function requireRoomMember(socket, roomId) {
  const room = findRoom(roomId);
  if (!room || !Array.isArray(room.members) || !room.members.includes(socket.usernameKey)) {
    sendError(socket, 'Нет доступа к чату');
    return null;
  }
  return room;
}

function peerSockets(room, socket, activeOnly = false) {
  const targetKey = room.members.find((key) => key && key !== socket.usernameKey);
  if (!targetKey) return [];
  return [...clients].filter((target) =>
    target.usernameKey &&
    target.usernameKey === targetKey &&
    target.usernameKey !== socket.usernameKey &&
    target.authenticated &&
    target.readyState === WebSocket.OPEN &&
    target.joinedRooms.has(room.id) &&
    (!activeOnly || target.activeCalls.has(room.id))
  );
}

function relayCallSignal(socket, event) {
  const room = requireRoomMember(socket, event.roomId);
  if (!room) return;
  if (room.kind !== 'dm' || room.members.length !== 2) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'unavailable' });
    return;
  }
  const isOffer = event.type === 'call_offer';
  if ((isOffer || event.type === 'call_answer') && (!event.sdp || typeof event.sdp.sdp !== 'string')) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'invalid-sdp' });
    return;
  }
  const peers = peerSockets(room, socket, !isOffer);
  if (!peers.length) {
    send(socket, { type: 'call_reject', roomId: room.id, reason: 'offline' });
    return;
  }
  if (isOffer) {
    socket.activeCalls.add(room.id);
    const peer = peers[0];
    peer.activeCalls.add(room.id);
    send(peer, { type: event.type, roomId: room.id, sdp: event.sdp, username: socket.username });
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

function endActiveCalls(socket) {
  for (const roomId of socket.activeCalls || []) {
    for (const target of clients) {
      if (target.usernameKey && target.usernameKey !== socket.usernameKey &&
          target.readyState === WebSocket.OPEN && target.activeCalls.has(roomId)) {
        send(target, { type: 'call_end', roomId, username: socket.username });
        target.activeCalls.delete(roomId);
      }
    }
  }
  if (socket.activeCalls) socket.activeCalls.clear();
}

function detachClient(socket) {
  endActiveCalls(socket);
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

function issueSession(socket, user) {
  const token = crypto.randomBytes(32).toString('hex');
  state.sessions.push({
    token,
    usernameKey: user.usernameKey,
    createdAt: new Date().toISOString()
  });
  authenticatedSocket(socket, user, token);
  return token;
}

async function register(socket, event) {
  const identity = normalizeUsername(event.username);
  if (!identity) {
    sendAuthError(socket, 'Введите ник длиной не более 40 символов.');
    return;
  }
  const password = typeof event.password === 'string' ? event.password : '';
  if (!password || password.length > 1024) {
    sendAuthError(socket, 'Введите пароль.');
    return;
  }
  if (findUser(identity.usernameKey)) {
    sendAuthError(socket, 'Этот ник уже занят');
    return;
  }
  const salt = crypto.randomBytes(16);
  const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');
  const user = {
    usernameKey: identity.usernameKey,
    username: identity.username,
    passwordHash,
    salt: salt.toString('hex'),
    createdAt: new Date().toISOString()
  };
  state.users.push(user);
  const token = issueSession(socket, user);
  await saveState();
  send(socket, { type: 'auth_ok', username: user.username, usernameKey: user.usernameKey, token });
  sendPresence(socket);
  broadcastPresence(socket);
}

async function login(socket, event) {
  const identity = normalizeUsername(event.username);
  const password = typeof event.password === 'string' ? event.password : '';
  const user = identity ? findUser(identity.usernameKey) : null;
  if (!verifyPassword(user, password)) {
    sendAuthError(socket, 'Неверный ник или пароль.');
    return;
  }
  const token = issueSession(socket, user);
  await saveState();
  send(socket, { type: 'auth_ok', username: user.username, usernameKey: user.usernameKey, token });
  sendPresence(socket);
  broadcastPresence(socket);
}

async function authenticateToken(socket, token) {
  if (typeof token !== 'string' || token.length !== 64) {
    sendAuthError(socket, 'Сессия недействительна. Войдите снова.');
    return;
  }
  const session = state.sessions.find((item) => item.token === token);
  const user = session && findUser(session.usernameKey);
  if (!session || !user) {
    sendAuthError(socket, 'Сессия недействительна. Войдите снова.');
    return;
  }
  authenticatedSocket(socket, user, token);
  send(socket, { type: 'auth_ok', username: user.username, usernameKey: user.usernameKey, token });
  sendPresence(socket);
  broadcastPresence(socket);
}

wss.on('connection', (socket) => {
  socket.isAlive = true;
  socket.authenticated = false;
  socket.username = '';
  socket.usernameKey = '';
  socket.sessionToken = null;
  socket.joinedRooms = new Set();
  socket.activeCalls = new Set();
  clients.add(socket);

  socket.on('pong', () => { socket.isAlive = true; });
  socket.on('message', async (raw) => {
    const event = parseMessage(raw);
    if (!event || typeof event.type !== 'string') {
      const error = new Error('Некорректное WebSocket-сообщение.');
      console.error('WebSocket message handler failed:', error);
      sendAuthError(socket, error.message);
      return;
    }

    try {
    if (!socket.authenticated) {
      if (event.type === 'register') return await register(socket, event);
      if (event.type === 'login') return await login(socket, event);
      if (event.type === 'auth_token') return await authenticateToken(socket, event.token);
      sendAuthError(socket, 'Войдите или зарегистрируйтесь.');
      return;
    }

    if (event.type === 'logout') {
      const token = event.token === socket.sessionToken ? event.token : socket.sessionToken;
      if (token) {
        const remainingSessions = state.sessions.filter((session) => session.token !== token);
        if (remainingSessions.length !== state.sessions.length) {
          state.sessions = remainingSessions;
          await saveState();
        }
      }
      endActiveCalls(socket);
      if (socket.joinedRooms) socket.joinedRooms.clear();
      socket.authenticated = false;
      socket.usernameKey = null;
      socket.username = null;
      socket.sessionToken = null;
      send(socket, { type: 'logged_out' });
      broadcastPresence();
      return;
    }

    if (event.type === 'register' || event.type === 'login') {
      sendAuthError(socket, 'Вы уже вошли в аккаунт.');
      return;
    }

    if (event.type === 'create_room') {
      if (event.kind === 'group') {
        const title = typeof event.title === 'string' ? event.title.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
        if (!title) {
          sendError(socket, 'Укажите название группы.');
          return;
        }
        const room = {
          id: crypto.randomUUID(),
          kind: 'group',
          title,
          createdAt: new Date().toISOString(),
          members: [socket.usernameKey],
          ownerKey: socket.usernameKey
        };
        state.rooms.push(room);
        state.messages[room.id] = [];
        await saveState();
        broadcastPresence();
        send(socket, { type: 'room_created', roomId: room.id });
        return;
      }

      if (event.kind === 'dm') {
        const target = normalizeUsername(event.targetUsername);
        if (!target) {
          sendError(socket, 'Укажите ник собеседника.');
          return;
        }
        if (target.usernameKey === socket.usernameKey) {
          sendError(socket, 'Нельзя начать диалог с самим собой.');
          return;
        }
        const targetUser = findUser(target.usernameKey);
        if (!targetUser) {
          sendError(socket, 'Пользователь не найден');
          return;
        }
        const dmPairKey = [socket.usernameKey, target.usernameKey].sort().join('::');
        const existing = state.rooms.find((room) => room.kind === 'dm' && room.dmPairKey === dmPairKey);
        if (existing) {
          sendPresence(socket);
          send(socket, { type: 'room_created', roomId: existing.id });
          return;
        }
        const room = {
          id: crypto.randomUUID(),
          kind: 'dm',
          title: targetUser.username,
          createdAt: new Date().toISOString(),
          members: [socket.usernameKey, target.usernameKey],
          ownerKey: null,
          dmPairKey
        };
        state.rooms.push(room);
        state.messages[room.id] = [];
        await saveState();
        broadcastPresence();
        send(socket, { type: 'room_created', roomId: room.id });
      }
      return;
    }

    if (event.type === 'join_room') {
      const room = requireRoomMember(socket, event.roomId);
      if (!room) return;
      socket.joinedRooms.add(room.id);
      send(socket, {
        type: 'history',
        roomId: room.id,
        messages: state.messages[room.id] || []
      });
      broadcastPresence();
      return;
    }

    if (event.type === 'send_message') {
      const room = requireRoomMember(socket, event.roomId);
      if (!room) return;
      if (!socket.joinedRooms.has(room.id)) {
        sendError(socket, 'Нет доступа к чату');
        return;
      }
      const text = typeof event.text === 'string' ? event.text.trim() : '';
      if (!text || text.length > MAX_MESSAGE_LENGTH) {
        if (text.length > MAX_MESSAGE_LENGTH) sendError(socket, 'Сообщение слишком длинное.');
        return;
      }
      const message = {
        id: crypto.randomUUID(),
        roomId: room.id,
        author: socket.username,
        authorKey: socket.usernameKey,
        text,
        timestamp: new Date().toISOString()
      };
      if (!state.messages[room.id]) state.messages[room.id] = [];
      state.messages[room.id].push(message);
      await saveState();
      for (const client of clients) {
        if (client.authenticated && client.readyState === WebSocket.OPEN &&
            room.members.includes(client.usernameKey) && client.joinedRooms.has(room.id)) {
          send(client, { type: 'new_message', message });
        }
      }
      broadcastPresence();
      return;
    }

    if (event.type === 'typing') {
      const room = requireRoomMember(socket, event.roomId);
      if (!room) return;
      if (!socket.joinedRooms.has(room.id)) {
        sendError(socket, 'Нет доступа к чату');
        return;
      }
      for (const client of clients) {
        if (client !== socket && client.authenticated && client.readyState === WebSocket.OPEN &&
            room.members.includes(client.usernameKey) && client.joinedRooms.has(room.id)) {
          send(client, {
            type: 'typing',
            roomId: room.id,
            username: socket.username,
            isTyping: Boolean(event.isTyping)
          });
        }
      }
      return;
    }

    if (event.type === 'invite_to_group') {
      const room = requireRoomMember(socket, event.roomId);
      if (!room) return;
      if (room.kind !== 'group') {
        sendError(socket, 'Приглашать можно только в группу.');
        return;
      }
      const target = normalizeUsername(event.username);
      if (!target) {
        sendError(socket, 'Введите ник пользователя.');
        return;
      }
      const invitee = findUser(target.usernameKey);
      if (!invitee) {
        sendError(socket, 'Пользователь не найден');
        return;
      }
      if (!room.members.includes(invitee.usernameKey)) {
        room.members.push(invitee.usernameKey);
        await saveState();
      }
      send(socket, { type: 'invite_result', roomId: room.id, username: invitee.username, success: true });
      broadcastPresence();
      return;
    }

    if (['call_offer', 'call_answer', 'call_ice', 'call_reject', 'call_end'].includes(event.type)) {
      relayCallSignal(socket, event);
    }
    } catch (error) {
      console.error('WebSocket ' + event.type + ' handler failed:', error);
      const message = error && typeof error.message === 'string' && error.message
        ? error.message.slice(0, 240)
        : 'Внутренняя ошибка сервера. Попробуйте ещё раз.';
      sendAuthError(socket, message);
      if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'Message handler error');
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
  console.log('Messenger is available at http://0.0.0.0:' + PORT);
});
