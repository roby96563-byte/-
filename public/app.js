(() => {
  'use strict';

  const DEFAULT_SETTINGS = { username: 'Гость', theme: 'pink', fontSize: 15 };
  const SETTINGS_KEY = 'wave-messenger-settings';
  const UNREAD_KEY = 'wave-messenger-unread';
  const SESSION_TOKEN_KEY = 'wave-messenger-session-token';
  const ACCOUNT_USERNAME_KEY = 'wave-messenger-username';
  const state = {
    settings: loadSettings(),
    sessionToken: loadSessionToken(),
    authenticated: false,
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
    createKind: 'group',
    authMode: 'login',
    call: null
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
  const callPanel = $('#callPanel');
  const remoteAudio = $('#remote-audio');
  const authOverlay = $('#authOverlay');
  const authError = $('#authError');
  const inviteModal = $('#inviteModal');
  let audioContext = null;
  let ringtoneMode = null;
  let ringtoneCycleTimer = null;
  const ringtoneTimers = new Set();
  const ringtoneOscillators = new Set();
  const activePeerConnections = new Set();
  let activeLocalStream = null;

  function loadSettings() {
    try {
      const loaded = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
      loaded.username = typeof loaded.username === 'string' && loaded.username.trim() ? loaded.username.trim().slice(0, 40) : 'Гость';
      loaded.theme = ['pink', 'green', 'beige', 'patriot', 'theme3'].includes(loaded.theme) ? loaded.theme : 'pink';
      loaded.fontSize = [13, 15, 17].includes(Number(loaded.fontSize)) ? Number(loaded.fontSize) : 15;
      return loaded;
    } catch { return { ...DEFAULT_SETTINGS }; }
  }
  function loadSessionToken() {
    try { return localStorage.getItem(SESSION_TOKEN_KEY) || ''; }
    catch { return ''; }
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

  function setAuthLocked(locked) {
    appShell.classList.toggle('auth-locked', locked);
    authOverlay.classList.toggle('is-hidden', !locked);
  }

  function resetLoggedOutState() {
    stopRingtone();
    finishCall(false);
    const savedTheme = state.settings.theme;
    const savedFontSize = state.settings.fontSize;
    state.sessionToken = '';
    state.authenticated = false;
    state.settings.username = DEFAULT_SETTINGS.username;
    state.rooms = [];
    state.messages.clear();
    state.activeKind = 'group';
    state.activeRoomId = null;
    state.onlineCount = 0;
    state.unread = {};
    state.typingUsers.clear();
    state.isTyping = false;
    clearTimeout(state.typingTimer);
    appShell.classList.remove('chat-open');
    chatView.classList.add('is-hidden');
    emptyView.classList.remove('is-hidden');
    messagesInner.replaceChildren();
    messageInput.value = '';
    $('#chatTitle').textContent = '';
    $('#chatStatus').textContent = '';
    menuPopover.classList.add('is-hidden');
    hideModal(settingsModal);
    hideModal(createModal);
    hideModal(inviteModal);
    $('#authUsername').value = '';
    $('#authPassword').value = '';
    $('#authSubmit').disabled = false;
    setAuthMode('login');
    authError.textContent = '';
    try {
      localStorage.removeItem(SESSION_TOKEN_KEY);
      localStorage.removeItem(ACCOUNT_USERNAME_KEY);
      localStorage.removeItem(UNREAD_KEY);
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: savedTheme, fontSize: savedFontSize }));
    } catch {}
    applySettings();
    renderRooms();
    setAuthLocked(true);
    setTimeout(() => $('#authUsername').focus(), 0);
  }

  function connect() {
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${wsProto}//${location.host}`);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectDelay = 1000;
      if (state.sessionToken) send({ type: 'auth_token', token: state.sessionToken });
      else setAuthLocked(true);
      setConnectionStatus();
    });
    ws.addEventListener('message', (event) => {
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      handleServerEvent(payload);
    });
    ws.addEventListener('close', () => {
      $('#authSubmit').disabled = false;
      finishCall(false);
      scheduleReconnect();
    });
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
    if (event.type === 'auth_ok') {
      state.sessionToken = event.token;
      state.authenticated = true;
      state.settings.username = event.username || 'Гость';
      try {
        localStorage.setItem(SESSION_TOKEN_KEY, event.token);
        localStorage.setItem(ACCOUNT_USERNAME_KEY, state.settings.username);
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
      } catch {}
      applySettings();
      authError.textContent = '';
      $('#authPassword').value = '';
      $('#authSubmit').disabled = false;
      setAuthLocked(false);
      renderRooms();
      if (state.activeRoomId && state.rooms.some((room) => room.id === state.activeRoomId)) {
        send({ type: 'join_room', roomId: state.activeRoomId });
      }
      return;
    }
    if (event.type === 'logged_out') {
      resetLoggedOutState();
      return;
    }
    if (event.type === 'auth_error') {
      state.authenticated = false;
      state.sessionToken = '';
      try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch {}
      state.rooms = [];
      state.messages.clear();
      state.activeRoomId = null;
      state.unread = {};
      state.typingUsers.clear();
      appShell.classList.remove('chat-open');
      chatView.classList.add('is-hidden');
      emptyView.classList.remove('is-hidden');
      messagesInner.replaceChildren();
      saveUnread();
      renderRooms();
      setAuthLocked(true);
      authError.textContent = event.message || event.error || 'Не удалось войти.';
      $('#authSubmit').disabled = false;
      return;
    }
    if (!state.authenticated) return;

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
      } else if (event.message.author !== state.settings.username) {
        state.unread[roomId] = (state.unread[roomId] || 0) + 1;
        saveUnread();
        renderRooms();
      }
    } else if (event.type === 'typing' && event.roomId === state.activeRoomId) {
      if (event.isTyping) state.typingUsers.set(event.username, Date.now());
      else state.typingUsers.delete(event.username);
      setConnectionStatus();
    } else if (event.type === 'room_created') {
      hideModal(createModal);
      $('#createForm button[type="submit"]').disabled = false;
      openRoom(event.roomId);
    } else if (event.type === 'invite_result') {
      inviteModal.classList.add('is-hidden');
      $('#chatStatus').textContent = event.username + ' добавлен(а) в группу';
      setTimeout(setConnectionStatus, 2200);
    } else if (event.type === 'call_offer') {
      handleIncomingOffer(event);
    } else if (event.type === 'call_answer') {
      stopRingtone();
      handleCallAnswer(event);
    } else if (event.type === 'call_ice') {
      handleCallIce(event);
    } else if (event.type === 'call_reject') {
      stopRingtone();
      handleCallReject(event);
    } else if (event.type === 'call_end') {
      stopRingtone();
      if (state.call && state.call.roomId === event.roomId) finishCall(false);
    } else if (event.type === 'error') {
      const message = event.message || event.error || 'Не удалось выполнить действие.';
      if (!createModal.classList.contains('is-hidden')) {
        $('#createError').textContent = message;
        $('#createForm button[type="submit"]').disabled = false;
      } else if (!inviteModal.classList.contains('is-hidden')) $('#inviteError').textContent = message;
    }
  }

  function getRtcConfiguration() {
    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ];
    const turnConfig = window.TURN_CONFIG;
    if (Array.isArray(turnConfig)) iceServers.push(...turnConfig);
    else if (turnConfig && Array.isArray(turnConfig.iceServers)) iceServers.push(...turnConfig.iceServers);
    else if (turnConfig && turnConfig.urls) iceServers.push(turnConfig);
    return { iceServers };
  }

  function getAudioContext() {
    if (audioContext && audioContext.state !== 'closed') return audioContext;
    audioContext = null;
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) return null;
    try { audioContext = new AudioContextConstructor(); }
    catch { return null; }
    return audioContext;
  }

  function unlockAudioContext() {
    const context = getAudioContext();
    if (!context) return;
    const resume = context.state === 'suspended' ? context.resume() : Promise.resolve();
    Promise.resolve(resume).then(() => {
      if (ringtoneMode) scheduleRingtoneCycle();
    }).catch(() => {});
  }

  function playRingtoneTone(frequencies, duration, volume) {
    const context = audioContext;
    if (!context || context.state !== 'running') return;
    const now = context.currentTime;
    const fade = 0.03;
    const gainPerTone = volume / frequencies.length;
    for (const frequency of frequencies) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const entry = { oscillator, gain };
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, now);
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(gainPerTone, now + fade);
      gain.gain.setValueAtTime(gainPerTone, now + duration - fade);
      gain.gain.linearRampToValueAtTime(0, now + duration);
      oscillator.connect(gain);
      gain.connect(context.destination);
      ringtoneOscillators.add(entry);
      oscillator.onended = () => {
        ringtoneOscillators.delete(entry);
        try { oscillator.disconnect(); gain.disconnect(); } catch {}
      };
      oscillator.start(now);
      oscillator.stop(now + duration + 0.005);
    }
  }

  function scheduleRingtoneCycle() {
    if (!ringtoneMode || ringtoneCycleTimer || !audioContext || audioContext.state !== 'running') return;
    const mode = ringtoneMode;
    if (mode === 'outgoing') {
      playRingtoneTone([425], 1, 0.08);
      ringtoneCycleTimer = setTimeout(() => {
        ringtoneCycleTimer = null;
        scheduleRingtoneCycle();
      }, 4000);
      return;
    }

    playRingtoneTone([523.25, 659.25], 0.25, 0.10);
    const secondPulseTimer = setTimeout(() => {
      ringtoneTimers.delete(secondPulseTimer);
      if (ringtoneMode === 'incoming') playRingtoneTone([523.25, 659.25], 0.25, 0.10);
    }, 370);
    ringtoneTimers.add(secondPulseTimer);
    ringtoneCycleTimer = setTimeout(() => {
      ringtoneCycleTimer = null;
      scheduleRingtoneCycle();
    }, 2420);
  }

  function startRingtone(mode) {
    stopRingtone();
    ringtoneMode = mode;
    const context = getAudioContext();
    if (!context) return;
    const resume = context.state === 'suspended' ? context.resume() : Promise.resolve();
    Promise.resolve(resume).then(() => {
      if (ringtoneMode === mode) scheduleRingtoneCycle();
    }).catch(() => {});
  }

  function disableRingtoneAudioNodes() {
    stopRingtone();
  }

  function stopRingtone() {
    ringtoneMode = null;
    if (ringtoneCycleTimer) clearTimeout(ringtoneCycleTimer);
    ringtoneCycleTimer = null;
    for (const timer of ringtoneTimers) clearTimeout(timer);
    ringtoneTimers.clear();
    for (const entry of ringtoneOscillators) {
      entry.oscillator.onended = null;
      try { entry.oscillator.stop(); } catch {}
      try { entry.oscillator.disconnect(); entry.gain.disconnect(); } catch {}
    }
    ringtoneOscillators.clear();
  }

  function makeCallControl(label, modifier, handler, title) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'call-control' + (modifier ? ' call-control--' + modifier : '');
    button.textContent = label;
    if (title) button.title = title;
    button.addEventListener('click', handler);
    return button;
  }

  function renderCallPanel() {
    const call = state.call;
    if (!call) {
      callPanel.classList.add('is-hidden');
      return;
    }
    callPanel.classList.remove('is-hidden');
    callPanel.dataset.state = call.role;
    $('#callName').textContent = call.peerName || 'Собеседник';
    const status = $('#callStatus');
    const actions = $('#callActions');
    actions.replaceChildren();

    if (call.role === 'outgoing') {
      status.textContent = 'Вызов...';
      actions.append(makeCallControl('Сбросить', 'danger', () => endCall(true)));
    } else if (call.role === 'incoming') {
      status.textContent = 'Входящий звонок';
      actions.append(
        makeCallControl('Принять', 'accept', acceptIncomingCall),
        makeCallControl('Отклонить', '', rejectIncomingCall)
      );
    } else if (call.role === 'active') {
      status.textContent = call.startedAt ? formatCallDuration(Date.now() - call.startedAt) : '00:00';
      const micButton = makeCallControl('Микрофон', call.muted ? 'muted' : '', toggleMicrophone, call.muted ? 'Включить микрофон' : 'Выключить микрофон');
      micButton.setAttribute('aria-pressed', String(call.muted));
      actions.append(micButton, makeCallControl('Завершить', 'danger', () => endCall(true)));
    } else {
      status.textContent = call.error || 'Не удалось начать звонок.';
      actions.append(makeCallControl('Закрыть', '', () => finishCall(false)));
    }
  }

  function formatCallDuration(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  function unlockRemoteAudio() {
    remoteAudio.muted = false;
    remoteAudio.volume = 1;
    const playResult = remoteAudio.play();
    if (playResult && typeof playResult.catch === 'function') {
      playResult.catch((error) => console.warn('[WebRTC] Remote audio playback failed:', error));
    }
  }

  function microphoneErrorText(error) {
    if (error && error.name === 'NetworkError') return 'Нет соединения с сервером. Дождитесь переподключения и попробуйте снова.';
    if (error && error.name === 'WebRTCUnsupportedError') return 'Этот браузер не поддерживает WebRTC-звонки.';
    if (error && ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(error.name)) {
      return 'Нет доступа к микрофону. Разрешите его в браузере и попробуйте снова.';
    }
    if (error && ['NotFoundError', 'DevicesNotFoundError'].includes(error.name)) {
      return 'Микрофон не найден. Подключите микрофон и попробуйте снова.';
    }
    if (error && ['NotReadableError', 'TrackStartError'].includes(error.name)) {
      return 'Не удалось открыть микрофон. Проверьте, не занят ли он другим приложением.';
    }
    if (error && error.name === 'NotSupportedError') {
      return 'Для звонков откройте сайт через HTTPS или localhost.';
    }
    return 'Не удалось получить доступ к микрофону. Проверьте разрешения браузера.';
  }

  async function getMicrophoneStream() {
    if (typeof window.RTCPeerConnection !== 'function') {
      const error = new Error('WebRTC is not supported');
      error.name = 'WebRTCUnsupportedError';
      throw error;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const error = new Error('Secure context required');
      error.name = 'NotSupportedError';
      throw error;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: { ideal: true },
        noiseSuppression: { ideal: true },
        autoGainControl: { ideal: true },
        channelCount: { ideal: 1 }
      },
      video: false
    });
    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      if (typeof audioTrack.applyConstraints === 'function') {
        try {
          await audioTrack.applyConstraints({
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }).catch(() => {});
        } catch {}
      }
      console.log('[WebRTC] Microphone settings:', audioTrack.getSettings());
    }
    return stream;
  }

  function serializeDescription(description) {
    return { type: description.type, sdp: description.sdp };
  }

  function closePeerConnection(pc) {
    if (!pc) return;
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    try { pc.close(); } catch {}
    activePeerConnections.delete(pc);
    console.log('[WebRTC] Active RTCPeerConnection count:', activePeerConnections.size);
  }

  function releaseActivePeerResources(preserveStream = null) {
    for (const pc of [...activePeerConnections]) closePeerConnection(pc);
    const streams = new Set([activeLocalStream, state.call && state.call.localStream]);
    for (const stream of streams) {
      if (stream && stream !== preserveStream) stream.getTracks().forEach((track) => track.stop());
    }
    activeLocalStream = preserveStream;
    remoteAudio.pause();
    remoteAudio.srcObject = null;
  }

  function createPeerConnection(call) {
    releaseActivePeerResources(call.localStream);
    const pc = new RTCPeerConnection(getRtcConfiguration());
    call.pc = pc;
    activePeerConnections.add(pc);
    activeLocalStream = call.localStream;
    console.log('[WebRTC] Active RTCPeerConnection count:', activePeerConnections.size);
    call.remoteStream = null;
    for (const track of call.localStream.getAudioTracks()) {
      track.enabled = !call.muted;
      const sender = pc.addTrack(track, call.localStream);
      console.log('[WebRTC] Local audio sender:', {
        enabled: track.enabled,
        settings: track.getSettings(),
        senderTrackId: sender.track && sender.track.id
      });
    }

    pc.ontrack = (event) => {
      const localStream = call.localStream;
      if (!event.track || !localStream) return;
      const localIds = new Set(localStream.getTracks().map((t) => t.id));
      if (localIds.has(event.track.id)) return;
      if (event.track.kind !== 'audio' || state.call !== call) return;
      console.log('[WebRTC] Remote audio track received:', {
        id: event.track.id,
        readyState: event.track.readyState,
        muted: event.track.muted
      });
      event.track.onunmute = () => {
        console.log('[WebRTC] Remote audio track unmuted:', event.track.id);
        remoteAudio.muted = false;
        const playResult = remoteAudio.play();
        if (playResult && typeof playResult.catch === 'function') {
          playResult.catch((error) => console.warn('[WebRTC] Remote audio playback failed:', error));
        }
      };
      const remoteStream = new MediaStream([event.track]);
      remoteAudio.pause();
      remoteAudio.srcObject = null;
      call.remoteStream = remoteStream;
      remoteAudio.srcObject = remoteStream;
      remoteAudio.muted = false;
      remoteAudio.volume = 1;
      const playResult = remoteAudio.play();
      if (playResult && typeof playResult.catch === 'function') {
        playResult.catch((error) => console.warn('[WebRTC] Remote audio playback failed:', error));
      }
    };
    pc.onicecandidate = (event) => {
      if (!event.candidate || state.call !== call) return;
      const candidate = event.candidate.toJSON ? event.candidate.toJSON() : event.candidate;
      if (!call.readyToSignal) call.localCandidates.push(candidate);
      else send({ type: 'call_ice', roomId: call.roomId, candidate });
    };
    pc.onconnectionstatechange = () => {
      if (state.call !== call) return;
      console.log('[WebRTC] Connection state:', pc.connectionState,
        'ICE state:', pc.iceConnectionState,
        'signaling state:', pc.signalingState);
      if (pc.connectionState === 'connected') {
        clearTimeout(call.disconnectTimer);
        if (call.role === 'active') startCallTimer(call);
      } else if (pc.connectionState === 'disconnected') {
        clearTimeout(call.disconnectTimer);
        call.disconnectTimer = setTimeout(() => {
          if (state.call === call && call.pc && call.pc.connectionState === 'disconnected') finishCall(false);
        }, 8000);
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        finishCall(false);
      }
    };
    pc.oniceconnectionstatechange = () => {
      console.log('[WebRTC] ICE connection state:', pc.iceConnectionState);
    };
    return pc;
  }

  async function flushRemoteCandidates(call) {
    if (!call.pc || !call.pc.remoteDescription) return;
    const candidates = call.pendingCandidates.splice(0);
    for (const candidate of candidates) {
      try { await call.pc.addIceCandidate(candidate); } catch { /* Ignore stale ICE candidates. */ }
    }
  }

  function flushLocalCandidates(call) {
    call.readyToSignal = true;
    const candidates = call.localCandidates.splice(0);
    for (const candidate of candidates) send({ type: 'call_ice', roomId: call.roomId, candidate });
  }

  function scheduleRingTimeout(call, incoming) {
    call.ringTimer = setTimeout(() => {
      if (state.call !== call) return;
      send({ type: incoming ? 'call_reject' : 'call_end', roomId: call.roomId, reason: 'timeout' });
      finishCall(false);
    }, 45000);
  }

  function startCallTimer(call) {
    if (call.startedAt || state.call !== call) return;
    call.startedAt = Date.now();
    renderCallPanel();
    call.timer = setInterval(() => {
      if (state.call === call) $('#callStatus').textContent = formatCallDuration(Date.now() - call.startedAt);
    }, 1000);
  }

  function cleanupCallResources(call) {
    if (!call || call.cleaned) return;
    call.cleaned = true;
    clearInterval(call.timer);
    clearTimeout(call.disconnectTimer);
    clearTimeout(call.ringTimer);
    if (call.pc) closePeerConnection(call.pc);
    if (call.localStream) call.localStream.getTracks().forEach((track) => track.stop());
    if (activeLocalStream === call.localStream) activeLocalStream = null;
    remoteAudio.pause();
    remoteAudio.srcObject = null;
  }

  function finishCall(sendEnd) {
    disableRingtoneAudioNodes();
    const call = state.call;
    if (call && sendEnd && call.role !== 'error') {
      send({ type: 'call_end', roomId: call.roomId });
    }
    cleanupCallResources(call);
    state.call = null;
    callPanel.classList.add('is-hidden');
    callPanel.removeAttribute('data-state');
    $('#callActions').replaceChildren();
  }

  function showCallError(call, error) {
    if (state.call !== call) return;
    disableRingtoneAudioNodes();
    if (call.role === 'incoming' || call.offerSent) {
      send({ type: 'call_reject', roomId: call.roomId, reason: 'microphone' });
    }
    cleanupCallResources(call);
    state.call = {
      role: 'error',
      roomId: call.roomId,
      peerName: call.peerName,
      error: microphoneErrorText(error)
    };
    renderCallPanel();
  }

  function startCall() {
    const room = state.rooms.find((item) => item.id === state.activeRoomId);
    if (!room || room.kind !== 'dm') return;
    if (state.call) {
      if (state.call.role !== 'error') return;
      finishCall(false);
    }
    const call = {
      role: 'outgoing',
      roomId: room.id,
      peerName: room.title,
      pc: null,
      localStream: null,
      remoteStream: null,
      pendingCandidates: [],
      localCandidates: [],
      readyToSignal: false,
      timer: null,
      ringTimer: null,
      disconnectTimer: null,
      startedAt: null,
      muted: false,
      offerSent: false
    };
    state.call = call;
    renderCallPanel();
    unlockRemoteAudio();
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showCallError(call, { name: 'NetworkError' });
      return;
    }
    releaseActivePeerResources();
    startRingtone('outgoing');
    getMicrophoneStream().then(async (stream) => {
      if (state.call !== call) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      disableRingtoneAudioNodes();
      call.localStream = stream;
      const pc = createPeerConnection(call);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (state.call !== call) return;
      send({ type: 'call_offer', roomId: call.roomId, sdp: serializeDescription(pc.localDescription) });
      call.offerSent = true;
      scheduleRingTimeout(call, false);
      flushLocalCandidates(call);
    }).catch((error) => showCallError(call, error));
  }

  function handleIncomingOffer(event) {
    const room = state.rooms.find((item) => item.id === event.roomId);
    if (!room || room.kind !== 'dm' || !event.sdp) {
      send({ type: 'call_reject', roomId: event.roomId, reason: 'unavailable' });
      return;
    }
    if (state.call && state.call.role === 'error') finishCall(false);
    if (state.call) {
      send({ type: 'call_reject', roomId: event.roomId, reason: 'busy' });
      return;
    }
    if (state.activeRoomId !== room.id) openRoom(room.id);
    state.call = {
      role: 'incoming',
      roomId: room.id,
      peerName: event.username || room.title,
      offer: event.sdp,
      pc: null,
      localStream: null,
      remoteStream: null,
      pendingCandidates: [],
      localCandidates: [],
      readyToSignal: false,
      timer: null,
      ringTimer: null,
      disconnectTimer: null,
      startedAt: null,
      muted: false,
      offerSent: false
    };
    renderCallPanel();
    startRingtone('incoming');
    scheduleRingTimeout(state.call, true);
  }

  async function acceptIncomingCall() {
    const call = state.call;
    if (!call || call.role !== 'incoming' || call.accepting) return;
    call.accepting = true;
    disableRingtoneAudioNodes();
    releaseActivePeerResources();
    unlockRemoteAudio();
    try {
      call.localStream = await getMicrophoneStream();
      if (state.call !== call) {
        call.localStream.getTracks().forEach((track) => track.stop());
        return;
      }
      const pc = createPeerConnection(call);
      await pc.setRemoteDescription(call.offer);
      await flushRemoteCandidates(call);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (state.call !== call) return;
      call.role = 'active';
      clearTimeout(call.ringTimer);
      send({ type: 'call_answer', roomId: call.roomId, sdp: serializeDescription(pc.localDescription) });
      flushLocalCandidates(call);
      renderCallPanel();
      if (pc.connectionState === 'connected') startCallTimer(call);
    } catch (error) {
      showCallError(call, error);
    }
  }

  function rejectIncomingCall() {
    const call = state.call;
    if (!call || call.role !== 'incoming') return;
    stopRingtone();
    send({ type: 'call_reject', roomId: call.roomId, reason: 'rejected' });
    finishCall(false);
  }

  function endCall(sendEnd) {
    finishCall(sendEnd);
  }

  function toggleMicrophone() {
    const call = state.call;
    if (!call || call.role !== 'active' || !call.localStream) return;
    call.muted = !call.muted;
    call.localStream.getAudioTracks().forEach((track) => { track.enabled = !call.muted; });
    renderCallPanel();
  }

  async function handleCallAnswer(event) {
    const call = state.call;
    stopRingtone();
    if (!call || call.roomId !== event.roomId || call.role !== 'outgoing' || !call.pc || !event.sdp) return;
    try {
      await call.pc.setRemoteDescription(event.sdp);
      await flushRemoteCandidates(call);
      call.role = 'active';
      clearTimeout(call.ringTimer);
      renderCallPanel();
      if (call.pc.connectionState === 'connected') startCallTimer(call);
    } catch (error) {
      showCallError(call, error);
    }
  }

  async function handleCallIce(event) {
    const call = state.call;
    if (!call || call.roomId !== event.roomId || !event.candidate) return;
    if (!call.pc || !call.pc.remoteDescription) {
      call.pendingCandidates.push(event.candidate);
      return;
    }
    try { await call.pc.addIceCandidate(event.candidate); } catch { /* Ignore stale ICE candidates. */ }
  }

  function handleCallReject(event) {
    stopRingtone();
    const call = state.call;
    if (!call || call.roomId !== event.roomId) return;
    if (event.reason === 'offline' && state.activeRoomId === event.roomId) {
      $('#chatStatus').textContent = 'Собеседник не в сети';
      $('#chatStatus').classList.remove('is-online');
    }
    finishCall(false);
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
    if (state.call && state.call.roomId !== room.id) finishCall(true);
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
    $('#callButton').classList.toggle('is-hidden', room.kind !== 'dm');
    $('#inviteButton').classList.toggle('is-hidden', room.kind !== 'group');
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
    $('#createName').setAttribute('autocomplete', isGroup ? 'off' : 'username');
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
    $('#createForm button[type="submit"]').disabled = true;
    if (state.createKind === 'dm') send({ type: 'create_room', kind: 'dm', targetUsername: title });
    else send({ type: 'create_room', kind: 'group', title });
  });

  $('#logout-btn').addEventListener('click', () => {
    stopRingtone();
    finishCall(false);
    const token = state.sessionToken;
    if (state.ws && state.ws.readyState === WebSocket.OPEN) send({ type: 'logout', token });
    resetLoggedOutState();
  });
  $('#settingsButton').addEventListener('click', () => {
    $('#usernameInput').value = state.settings.username;
    updateSettingChips();
    settingsModal.classList.remove('is-hidden');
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
    state.settings.theme = DEFAULT_SETTINGS.theme;
    state.settings.fontSize = DEFAULT_SETTINGS.fontSize;
    saveSettings(); applySettings(); updateSettingChips();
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
    if (state.call) finishCall(true);
    appShell.classList.remove('chat-open');
    chatView.classList.add('is-hidden');
    emptyView.classList.remove('is-hidden');
  });
  $('#emptyMenuButton').addEventListener('click', toggleMenu);
  $('#chatMenuButton').addEventListener('click', toggleMenu);
  $('#callButton').addEventListener('click', startCall);
  $('#inviteButton').addEventListener('click', () => {
    $('#inviteName').value = '';
    $('#inviteError').textContent = '';
    inviteModal.classList.remove('is-hidden');
    setTimeout(() => $('#inviteName').focus(), 0);
  });
  $('#inviteForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const username = $('#inviteName').value.trim();
    if (!username) { $('#inviteError').textContent = 'Укажите ник пользователя.'; return; }
    if (!state.activeRoomId) return;
    send({ type: 'invite_to_group', roomId: state.activeRoomId, username });
  });
  document.querySelectorAll('[data-auth-mode]').forEach((button) => button.addEventListener('click', () => setAuthMode(button.dataset.authMode)));
  function setAuthMode(mode) {
    state.authMode = mode === 'register' ? 'register' : 'login';
    document.querySelectorAll('[data-auth-mode]').forEach((button) => {
      const selected = button.dataset.authMode === state.authMode;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-selected', String(selected));
    });
    $('#authTitle').textContent = state.authMode === 'register' ? 'Создать аккаунт' : 'Вход в мессенджер';
    $('#authSubmit').textContent = state.authMode === 'register' ? 'Зарегистрироваться' : 'Войти';
    authError.textContent = '';
  }
  $('#authForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) { authError.textContent = 'Нет соединения. Попробуйте ещё раз.'; return; }
    const username = $('#authUsername').value.trim();
    const password = $('#authPassword').value;
    if (!username || !password) { authError.textContent = 'Введите ник и пароль.'; return; }
    const activeTab = document.querySelector('[data-auth-mode].is-active');
    const authType = activeTab && activeTab.dataset.authMode === 'register' ? 'register' : 'login';
    state.authMode = authType;
    $('#authSubmit').disabled = true;
    send({ type: authType, username, password });
  });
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
  [createModal, settingsModal, inviteModal].forEach((modal) => modal.addEventListener('pointerdown', (event) => {
    if (event.target === modal) hideModal(modal);
  }));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideModal(createModal); hideModal(settingsModal); hideModal(inviteModal); menuPopover.classList.add('is-hidden');
    }
  });

  window.addEventListener('beforeunload', () => {
    if (state.call && state.call.role !== 'error') send({ type: 'call_end', roomId: state.call.roomId });
    finishCall(false);
  });

  document.addEventListener('pointerdown', unlockAudioContext, { once: true, capture: true });
  document.addEventListener('keydown', unlockAudioContext, { once: true, capture: true });

  applySettings();
  updateSettingChips();
  renderRooms();
  connect();
})();















