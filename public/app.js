(() => {
  'use strict';

  const DEFAULT_SETTINGS = { username: 'Гость', theme: 'pink', fontSize: 15 };
  const SETTINGS_KEY = 'wave-messenger-settings';
  const UNREAD_KEY = 'wave-messenger-unread';
  const state = {
    settings: loadSettings(),
    unread: loadUnread(),
    rooms: [],
    messages: new Map(),
    activeKind: 'group',
    activeRoomId: null,
    onlineCount: 0,
    typingUsers: new Map(),
    ws: null,
    reconnectDelay: 1000,
    reconnectTimer: null,
    typingTimer: null,
    isTyping: false,
    animateMessageId: null,
    createKind: 'group'
  };

  const $ = (selector) => document.querySelector(selector);
  const appShell = $('#appShell');
  const roomList = $('#roomList');
  const emptyView = $('#emptyView');
  const chatView = $('#chatView');
  const messagesInner = $('#messagesInner');
  const messagesScroll = $('#messagesScroll');
  const messageInput = $('#messageInput');
  const menuPopover = $('#menuPopover');
  const createModal = $('#createModal');
  const settingsModal = $('#settingsModal');

  function loadSettings() {
    try {
      const loaded = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
      loaded.username = typeof loaded.username === 'string' && loaded.username.trim() ? loaded.username.trim().slice(0, 40) : 'Гость';
      loaded.theme = ['pink', 'green', 'beige', 'patriot'].includes(loaded.theme) ? loaded.theme : 'pink';
      loaded.fontSize = [13, 15, 17].includes(Number(loaded.fontSize)) ? Number(loaded.fontSize) : 15;
      return loaded;
    } catch { return { ...DEFAULT_SETTINGS }; }
  }
  function loadUnread() {
    try { return JSON.parse(localStorage.getItem(UNREAD_KEY) || '{}'); }
    catch { return {}; }
  }
  function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); }
  function saveUnread() { localStorage.setItem(UNREAD_KEY, JSON.stringify(state.unread)); }

  function applySettings() {
    document.body.dataset.theme = state.settings.theme;
    document.documentElement.style.setProperty('--msg-font-size', state.settings.fontSize + 'px');
    $('#profileName').textContent = state.settings.username;
  }

  function connect() {
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(wsProto + '//' + location.host);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectDelay = 1000;
      send({ type: 'auth', username: state.settings.username });
      if (state.activeRoomId) send({ type: 'join_room', roomId: state.activeRoomId });
      setConnectionStatus();
    });
    ws.addEventListener('message', (event) => {
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      handleServerEvent(payload);
    });
    ws.addEventListener('close', scheduleReconnect);
    ws.addEventListener('error', () => ws.close());
  }

  function scheduleReconnect() {
    setConnectionStatus();
    if (state.reconnectTimer) return;
    const delay = state.reconnectDelay;
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 10000);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connect();
    }, delay);
  }

  function send(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(payload));
  }

  function handleServerEvent(event) {
    if (event.type === 'presence') {
      state.rooms = Array.isArray(event.rooms) ? event.rooms : [];
      state.onlineCount = Number(event.onlineCount) || 0;
      renderRooms();
      setConnectionStatus();
      updateMenuInfo();
    } else if (event.type === 'history' && event.roomId === state.activeRoomId) {
      state.messages.set(event.roomId, Array.isArray(event.messages) ? event.messages : []);
      renderMessages();
    } else if (event.type === 'new_message' && event.message) {
      const roomId = event.message.roomId;
      const messages = state.messages.get(roomId) || [];
      if (!messages.some((message) => message.id === event.message.id)) messages.push(event.message);
      state.messages.set(roomId, messages);
      if (roomId === state.activeRoomId) {
        state.animateMessageId = event.message.author === state.settings.username ? event.message.id : null;
        renderMessages(true);
      }
      else if (event.message.author !== state.settings.username) {
        state.unread[roomId] = (state.unread[roomId] || 0) + 1;
        saveUnread();
        renderRooms();
      }
    } else if (event.type === 'typing' && event.roomId === state.activeRoomId) {
      if (event.isTyping) state.typingUsers.set(event.username, Date.now());
      else state.typingUsers.delete(event.username);
      setConnectionStatus();
    } else if (event.type === 'room_created') {
      openRoom(event.roomId);
    } else if (event.type === 'error') {
      if (!createModal.classList.contains('is-hidden')) $('#createError').textContent = event.message;
    }
  }

  function makeChatIcon() {
    const span = document.createElement('span');
    span.className = 'room-mark';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const outline = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    outline.setAttribute('d', 'M4 5.5h16v11H9l-5 3v-14Z');
    const lines = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    lines.setAttribute('d', 'M8 9h8M8 13h5');
    svg.append(outline, lines);
    span.append(svg);
    return span;
  }

  function renderEmptyList() {
    const empty = document.createElement('div');
    empty.className = 'empty-list';
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'empty-list-icon');
    icon.setAttribute('viewBox', '0 0 72 58');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('aria-hidden', 'true');
    const outline = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    outline.setAttribute('d', 'M34 5C20 5 9 14 9 26c0 7 4 12 11 16l-2 10 12-6c1 .2 2 .3 4 .3 14 0 25-9 25-20S48 5 34 5Z');
    const details = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    details.setAttribute('d', 'M25 21h19M25 29h13M49 32c2 7 7 11 14 12l-2 8 9-5');
    icon.append(outline, details);
    const heading = document.createElement('h2');
    heading.textContent = 'Пока нет чатов';
    const caption = document.createElement('p');
    caption.textContent = 'Создайте группу или добавьте собеседника.';
    empty.append(icon, heading, caption);
    roomList.append(empty);
  }

  function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    return date.toDateString() === now.toDateString()
      ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      : date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  }

  function renderRooms() {
    roomList.replaceChildren();
    const visibleRooms = state.rooms.filter((room) => room.kind === state.activeKind);
    if (!visibleRooms.length) {
      renderEmptyList();
      return;
    }
    for (const room of visibleRooms) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'room-row' + (room.id === state.activeRoomId ? ' is-active' : '');
      row.addEventListener('click', () => openRoom(room.id));
      row.append(makeChatIcon());
      const copy = document.createElement('span');
      copy.className = 'room-copy';
      const titleLine = document.createElement('span');
      titleLine.className = 'room-title-line';
      const title = document.createElement('span');
      title.className = 'room-title';
      title.textContent = room.title;
      const time = document.createElement('time');
      time.className = 'room-time';
      const lastMessage = room.lastMessage;
      time.textContent = lastMessage ? formatTime(lastMessage.timestamp) : '';
      titleLine.append(title, time);
      const preview = document.createElement('span');
      preview.className = 'room-preview';
      preview.textContent = lastMessage ? lastMessage.text : 'Пока нет сообщений';
      copy.append(titleLine, preview);
      row.append(copy);
      const unread = state.unread[room.id] || 0;
      if (unread) {
        const badge = document.createElement('span');
        badge.className = 'unread-count';
        badge.textContent = unread > 99 ? '99+' : String(unread);
        row.append(badge);
      }
      roomList.append(row);
    }
  }

  function openRoom(roomId) {
    const room = state.rooms.find((item) => item.id === roomId);
    if (!room) return;
    state.activeRoomId = room.id;
    state.activeKind = room.kind;
    state.unread[room.id] = 0;
    saveUnread();
    state.typingUsers.clear();
    messagesInner.replaceChildren();
    emptyView.classList.add('is-hidden');
    chatView.classList.remove('is-hidden');
    appShell.classList.add('chat-open');
    $('#chatTitle').textContent = room.title;
    renderRooms();
    setKindTabs();
    setConnectionStatus();
    send({ type: 'join_room', roomId: room.id });
    if (state.messages.has(room.id)) renderMessages();
  }

  function setKindTabs() {
    $('#groupsTab').classList.toggle('is-active', state.activeKind === 'group');
    $('#groupsTab').setAttribute('aria-selected', String(state.activeKind === 'group'));
    $('#directTab').classList.toggle('is-active', state.activeKind === 'dm');
    $('#directTab').setAttribute('aria-selected', String(state.activeKind === 'dm'));
    setCreateButtonLabel();
  }
  function setCreateButtonLabel() {
    const button = $('#emptyCreateButton');
    button.replaceChildren(document.createTextNode(state.activeKind === 'group' ? 'Создать группу ' : 'Начать диалог '));
    const plus = document.createElement('span');
    plus.setAttribute('aria-hidden', 'true');
    plus.textContent = '＋';
    button.append(plus);
  }

  function renderMessages(keepPosition = false) {
    const wasNearBottom = messagesScroll.scrollHeight - messagesScroll.scrollTop - messagesScroll.clientHeight < 90;
    const messages = state.messages.get(state.activeRoomId) || [];
    messagesInner.replaceChildren();
    let previousAuthor = null;
    for (const message of messages) {
      const row = document.createElement('div');
      const outgoing = message.author === state.settings.username;
      row.className = 'message-row' + (outgoing ? ' outgoing' : '') + (message.author === previousAuthor ? ' same-author' : '');
      if (message.id === state.animateMessageId) {
        row.classList.add('message-arrive');
        state.animateMessageId = null;
      }
      const bubble = document.createElement('div');
      bubble.className = 'message-bubble';
      if (!outgoing && message.author !== previousAuthor) {
        const author = document.createElement('span');
        author.className = 'message-author';
        author.textContent = message.author;
        bubble.append(author);
      }
      const content = document.createElement('span');
      content.className = 'message-content';
      content.textContent = message.text;
      const time = document.createElement('time');
      time.className = 'message-time';
      time.textContent = formatTime(message.timestamp);
      bubble.append(content, time);
      row.append(bubble);
      messagesInner.append(row);
      previousAuthor = message.author;
    }
    if (!keepPosition || wasNearBottom) messagesScroll.scrollTop = messagesScroll.scrollHeight;
  }

  function setConnectionStatus() {
    const status = $('#chatStatus');
    if (!state.activeRoomId) return;
    const typing = [...state.typingUsers.entries()]
      .filter(([, started]) => Date.now() - started < 6000)
      .map(([name]) => name);
    if (typing.length) {
      status.textContent = typing.slice(0, 2).join(', ') + ' печатает…';
      status.classList.remove('is-online');
      return;
    }
    const connected = state.ws && state.ws.readyState === WebSocket.OPEN;
    const room = state.rooms.find((item) => item.id === state.activeRoomId);
    status.textContent = connected ? String(room ? room.onlineCount : 0) + ' онлайн' : 'Подключение…';
    status.classList.toggle('is-online', Boolean(connected));
  }

  function updateMenuInfo() {
    const room = state.rooms.find((item) => item.id === state.activeRoomId);
    $('#menuInfo').textContent = room ? room.title + ' · ' + room.onlineCount + ' онлайн' : state.onlineCount + ' пользователей онлайн';
  }

  function showCreateModal(kind) {
    state.createKind = kind;
    const isGroup = kind === 'group';
    $('#createTitle').textContent = isGroup ? 'Создать группу' : 'Начать диалог';
    $('#createDescription').textContent = isGroup ? 'Придумайте название для новой беседы.' : 'Укажите имя собеседника.';
    $('#createLabel').textContent = isGroup ? 'Название группы' : 'Имя собеседника';
    $('#createName').value = '';
    $('#createError').textContent = '';
    menuPopover.classList.add('is-hidden');
    createModal.classList.remove('is-hidden');
    setTimeout(() => $('#createName').focus(), 0);
  }

  function hideModal(modal) { modal.classList.add('is-hidden'); }

  $('#groupsTab').addEventListener('click', () => setKind('group'));
  $('#directTab').addEventListener('click', () => setKind('dm'));
  function setKind(kind) {
    state.activeKind = kind;
    setKindTabs();
    renderRooms();
  }

  $('#emptyCreateButton').addEventListener('click', () => showCreateModal(state.activeKind));
  $('#createForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const title = $('#createName').value.trim();
    if (!title) {
      $('#createError').textContent = 'Заполните это поле.';
      return;
    }
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      $('#createError').textContent = 'Нет соединения. Попробуйте ещё раз через секунду.';
      return;
    }
    send({ type: 'create_room', kind: state.createKind, title });
    hideModal(createModal);
  });

  $('#settingsButton').addEventListener('click', () => {
    $('#usernameInput').value = state.settings.username;
    updateSettingChips();
    settingsModal.classList.remove('is-hidden');
    $('#usernameInput').focus();
  });
  $('#usernameInput').addEventListener('input', () => {
    const username = $('#usernameInput').value.trim().replace(/\s+/g, ' ').slice(0, 40) || 'Гость';
    state.settings.username = username;
    saveSettings();
    applySettings();
    send({ type: 'auth', username });
    if (state.activeRoomId) renderMessages();
  });
  document.querySelectorAll('[data-theme-choice]').forEach((button) => {
    button.addEventListener('click', () => {
      state.settings.theme = button.dataset.themeChoice;
      saveSettings(); applySettings(); updateSettingChips();
    });
  });
  document.querySelectorAll('[data-font-size]').forEach((button) => {
    button.addEventListener('click', () => {
      state.settings.fontSize = Number(button.dataset.fontSize);
      saveSettings(); applySettings(); updateSettingChips();
    });
  });
  function updateSettingChips() {
    document.querySelectorAll('[data-theme-choice]').forEach((button) => button.classList.toggle('is-selected', button.dataset.themeChoice === state.settings.theme));
    document.querySelectorAll('[data-font-size]').forEach((button) => button.classList.toggle('is-selected', Number(button.dataset.fontSize) === Number(state.settings.fontSize)));
  }
  $('#resetSettings').addEventListener('click', () => {
    state.settings = { ...DEFAULT_SETTINGS };
    saveSettings(); applySettings(); updateSettingChips();
    $('#usernameInput').value = state.settings.username;
    send({ type: 'auth', username: state.settings.username });
  });

  $('#composer').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = messageInput.value.trim();
    if (!text || !state.activeRoomId) return;
    send({ type: 'send_message', roomId: state.activeRoomId, text });
    messageInput.value = '';
    resizeInput();
    if (state.isTyping) {
      send({ type: 'typing', roomId: state.activeRoomId, isTyping: false });
      state.isTyping = false;
    }
  });
  messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  messageInput.addEventListener('input', () => {
    resizeInput();
    if (!state.activeRoomId) return;
    if (!state.isTyping) {
      state.isTyping = true;
      send({ type: 'typing', roomId: state.activeRoomId, isTyping: true });
    }
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      state.isTyping = false;
      send({ type: 'typing', roomId: state.activeRoomId, isTyping: false });
    }, 1400);
  });
  function resizeInput() {
    messageInput.style.height = 'auto';
    messageInput.style.height = Math.min(messageInput.scrollHeight, 136) + 'px';
  }

  $('#backButton').addEventListener('click', () => {
    appShell.classList.remove('chat-open');
    chatView.classList.add('is-hidden');
    emptyView.classList.remove('is-hidden');
  });
  $('#emptyMenuButton').addEventListener('click', toggleMenu);
  $('#chatMenuButton').addEventListener('click', toggleMenu);
  function toggleMenu(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    menuPopover.style.top = Math.max(8, rect.bottom + 5) + 'px';
    menuPopover.style.right = Math.max(8, innerWidth - rect.right) + 'px';
    updateMenuInfo();
    menuPopover.classList.toggle('is-hidden');
  }
  menuPopover.querySelectorAll('[data-create-kind]').forEach((button) => button.addEventListener('click', () => showCreateModal(button.dataset.createKind)));
  document.addEventListener('pointerdown', (event) => {
    if (!menuPopover.classList.contains('is-hidden') && !menuPopover.contains(event.target) && !event.target.closest('.top-menu')) menuPopover.classList.add('is-hidden');
  });
  document.querySelectorAll('[data-close-modal]').forEach((button) => button.addEventListener('click', () => {
    hideModal(button.closest('.modal-backdrop'));
  }));
  [createModal, settingsModal].forEach((modal) => modal.addEventListener('pointerdown', (event) => {
    if (event.target === modal) hideModal(modal);
  }));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideModal(createModal); hideModal(settingsModal); menuPopover.classList.add('is-hidden');
    }
  });

  applySettings();
  updateSettingChips();
  renderRooms();
  connect();
})();


