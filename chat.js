const socket = io();
const currentUser = localStorage.getItem('logged_user') || 'Guest';
 
let activeChat = null;
let chats = {};
let friends = [];
let pendingRequests = [];
let mediaRecorder = null;
let audioChunks = [];
let isRecording = false;
 
// ── WEBRTC CALL STATE ─────────────────────────────────────────
let localStream = null;
let peerConnections = {}; // username -> RTCPeerConnection
let callType = null;      // 'voice' | 'video'
let callChatId = null;
let callFrom = null;
let callTimerInterval = null;
let callSeconds = 0;
let isMuted = false;
let isCameraOff = false;
 
const iceConfig = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};
 
// ── INIT ──────────────────────────────────────────────────────
socket.emit('chat:init', currentUser);
 
// ── SOCKET EVENTS ─────────────────────────────────────────────
socket.on('chat:state', (state) => {
  friends = state.friends || [];
  pendingRequests = state.pendingRequests || [];
  chats = state.chats || {};
  renderChatList();
  renderPendingRequests();
});
 
socket.on('chat:requestError', ({ msg }) => {
  showToast('❌ ' + msg);
});
 
socket.on('chat:message', ({ chatId, message }) => {
  if (!chats[chatId]) chats[chatId] = { messages: [] };
  chats[chatId].messages.push(message);
  updateChatPreview(chatId, message);
  if (activeChat && activeChat.id === chatId) appendMessage(message);
});
 
socket.on('chat:friendRequest', ({ from }) => {
  pendingRequests.push(from);
  renderPendingRequests();
  showToast(`📩 Friend request from ${from}`);
});
 
socket.on('chat:friendAccepted', ({ username }) => {
  if (!friends.includes(username)) friends.push(username);
  renderChatList();
  showToast(`✅ ${username} accepted your friend request!`);
});
 
socket.on('chat:groupCreated', ({ chatId, chat }) => {
  chats[chatId] = chat;
  renderChatList();
});
 
socket.on('chat:requestDeclined', ({ username }) => {
  showToast(`❌ ${username} declined your friend request.`);
});
 
// ── CALL SIGNALING EVENTS ─────────────────────────────────────
socket.on('call:incoming', ({ from, chatId, type }) => {
  callFrom = from;
  callChatId = chatId;
  callType = type;
  document.getElementById('incomingCallName').textContent = from;
  document.getElementById('incomingCallType').textContent = `${type === 'video' ? '📹 Video' : '📞 Voice'} call...`;
  document.getElementById('incomingCall').classList.add('show');
});
 
socket.on('call:accepted', async ({ from }) => {
  showToast(`${from} joined the call`);
  await createPeerConnection(from, true);
});
 
socket.on('call:declined', ({ from }) => {
  showToast(`${from} declined the call`);
  if (Object.keys(peerConnections).length === 0) endCall();
});
 
socket.on('call:ended', ({ from }) => {
  showToast(`${from} left the call`);
  removePeerConnection(from);
  if (Object.keys(peerConnections).length === 0) endCall();
});
 
socket.on('call:offer', async ({ from, offer }) => {
  await createPeerConnection(from, false);
  await peerConnections[from].setRemoteDescription(offer);
  const answer = await peerConnections[from].createAnswer();
  await peerConnections[from].setLocalDescription(answer);
  socket.emit('call:answer', { to: from, answer });
});
 
socket.on('call:answer', async ({ from, answer }) => {
  if (peerConnections[from]) {
    await peerConnections[from].setRemoteDescription(answer);
  }
});
 
socket.on('call:ice', async ({ from, candidate }) => {
  if (peerConnections[from]) {
    try { await peerConnections[from].addIceCandidate(candidate); } catch(e) {}
  }
});
 
// ── CALL FUNCTIONS ────────────────────────────────────────────
async function startCall(type) {
  if (!activeChat) return;
  callType = type;
  callChatId = activeChat.id;
 
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: type === 'video'
    });
  } catch(e) {
    alert('Could not access camera/microphone.');
    return;
  }
 
  showCallScreen(type);
 
  // Add local tile
  addVideoTile(currentUser, localStream, true);
 
  // Notify members
  const members = chats[callChatId]?.members || [];
  members.forEach(member => {
    if (member !== currentUser) {
      socket.emit('call:start', { to: member, chatId: callChatId, type });
    }
  });
}
 
async function acceptCall() {
  document.getElementById('incomingCall').classList.remove('show');
 
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: callType === 'video'
    });
  } catch(e) {
    alert('Could not access camera/microphone.');
    return;
  }
 
  showCallScreen(callType);
  addVideoTile(currentUser, localStream, true);
 
  socket.emit('call:accept', { to: callFrom, chatId: callChatId });
}
 
function declineCall() {
  document.getElementById('incomingCall').classList.remove('show');
  socket.emit('call:decline', { to: callFrom });
  callFrom = null;
  callChatId = null;
  callType = null;
}
 
function endCall() {
  // Notify all peers
  Object.keys(peerConnections).forEach(username => {
    socket.emit('call:end', { to: username });
    peerConnections[username].close();
  });
  peerConnections = {};
 
  // Stop local stream
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
 
  // Hide call screen
  document.getElementById('callScreen').classList.remove('show');
  document.getElementById('videoGrid').innerHTML = '';
 
  // Stop timer
  clearInterval(callTimerInterval);
  callSeconds = 0;
  document.getElementById('callTimer').textContent = '00:00';
 
  isMuted = false;
  isCameraOff = false;
  callType = null;
  callChatId = null;
  callFrom = null;
}
 
function showCallScreen(type) {
  document.getElementById('callTitle').textContent = activeChat?.name || 'Call';
  document.getElementById('callScreen').classList.add('show');
  document.getElementById('cameraBtn').style.display = type === 'video' ? 'flex' : 'none';
 
  // Start timer
  callTimerInterval = setInterval(() => {
    callSeconds++;
    const m = String(Math.floor(callSeconds / 60)).padStart(2, '0');
    const s = String(callSeconds % 60).padStart(2, '0');
    document.getElementById('callTimer').textContent = `${m}:${s}`;
  }, 1000);
}
 
async function createPeerConnection(username, isInitiator) {
  const pc = new RTCPeerConnection(iceConfig);
  peerConnections[username] = pc;
 
  // Add local tracks
  if (localStream) {
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  }
 
  // Remote stream
  const remoteStream = new MediaStream();
  pc.ontrack = (e) => {
    remoteStream.addTrack(e.track);
    addVideoTile(username, remoteStream, false);
  };
 
  // ICE candidates
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      socket.emit('call:ice', { to: username, candidate: e.candidate });
    }
  };
 
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
      removePeerConnection(username);
    }
  };
 
  if (isInitiator) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('call:offer', { to: username, offer });
  }
 
  return pc;
}
 
function removePeerConnection(username) {
  if (peerConnections[username]) {
    peerConnections[username].close();
    delete peerConnections[username];
  }
  const tile = document.getElementById('tile_' + username);
  if (tile) tile.remove();
}
 
function addVideoTile(username, stream, isLocal) {
  const existing = document.getElementById('tile_' + username);
  if (existing) existing.remove();
 
  const tile = document.createElement('div');
  tile.className = 'videoTile';
  tile.id = 'tile_' + username;
 
  if (callType === 'video') {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.autoplay = true;
    video.playsInline = true;
    if (isLocal) video.muted = true;
    tile.appendChild(video);
  } else {
    const avatar = document.createElement('div');
    avatar.className = 'avatarFallback';
    avatar.textContent = '👤';
    tile.appendChild(avatar);
  }
 
  const label = document.createElement('div');
  label.className = 'tileLabel';
  label.textContent = isLocal ? 'You' : username;
  tile.appendChild(label);
 
  document.getElementById('videoGrid').appendChild(tile);
}
 
function toggleMute() {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  document.getElementById('muteBtn').textContent = isMuted ? '🔇' : '🎙';
  document.getElementById('muteBtn').classList.toggle('muted', isMuted);
}
 
function toggleCamera() {
  if (!localStream) return;
  isCameraOff = !isCameraOff;
  localStream.getVideoTracks().forEach(t => t.enabled = !isCameraOff);
  document.getElementById('cameraBtn').textContent = isCameraOff ? '🚫' : '📹';
  document.getElementById('cameraBtn').classList.toggle('muted', isCameraOff);
}
 
// ── RENDER CHAT LIST ──────────────────────────────────────────
function renderChatList() {
  const list = document.getElementById('chatList');
  list.innerHTML = '';
  friends.forEach(friend => {
    const chatId = getDMId(currentUser, friend);
    if (!chats[chatId]) chats[chatId] = { messages: [], type: 'dm', name: friend };
    const last = chats[chatId].messages.slice(-1)[0];
    const preview = last ? (last.type === 'voice' ? '🎙 Voice message' : last.text) : 'No messages yet';
    renderChatItem(list, chatId, '👤', friend, preview, 'dm');
  });
  Object.entries(chats).forEach(([id, chat]) => {
    if (chat.type !== 'group') return;
    const last = chat.messages.slice(-1)[0];
    const preview = last ? (last.type === 'voice' ? '🎙 Voice message' : last.text) : 'No messages yet';
    renderChatItem(list, id, '👥', chat.name, preview, 'group');
  });
}
 
function renderChatItem(list, chatId, emoji, name, preview, type) {
  const div = document.createElement('div');
  div.className = 'chatItem' + (activeChat?.id === chatId ? ' active' : '');
  div.innerHTML = `
    <div class="chatAvatar ${type === 'group' ? 'group' : ''}">${emoji}</div>
    <div class="chatInfo">
      <div class="chatName">${name}</div>
      <div class="chatPreview">${preview}</div>
    </div>`;
  div.onclick = () => openChat(chatId, name, type);
  list.appendChild(div);
}
 
function updateChatPreview(chatId, message) { renderChatList(); }
 
// ── OPEN CHAT ─────────────────────────────────────────────────
function openChat(chatId, name, type) {
  activeChat = { id: chatId, name, type };
  document.getElementById('emptyState').style.display = 'none';
  document.getElementById('activeChatWrap').style.display = 'flex';
  document.getElementById('chatHeaderName').textContent = name;
  document.getElementById('chatHeaderAvatar').textContent = type === 'group' ? '👥' : '👤';
  if (type === 'group' && chats[chatId]) {
    document.getElementById('chatHeaderSub').textContent = (chats[chatId].members || []).join(', ');
  } else {
    document.getElementById('chatHeaderSub').textContent = type === 'dm' ? 'Direct Message' : '';
  }
  const messagesDiv = document.getElementById('messages');
  messagesDiv.innerHTML = '';
  (chats[chatId]?.messages || []).forEach(m => appendMessage(m));
  renderChatList();
  document.getElementById('chatPanel').classList.add('mobileOpen');
  document.getElementById('sidebar').classList.add('mobileHidden');
  document.getElementById('msgInput').focus();
}
 
function closeMobileChat() {
  document.getElementById('chatPanel').classList.remove('mobileOpen');
  document.getElementById('sidebar').classList.remove('mobileHidden');
  activeChat = null;
}
 
// ── MESSAGES ──────────────────────────────────────────────────
function appendMessage(msg) {
  const messagesDiv = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = 'msgBubble ' + (msg.from === currentUser ? 'mine' : 'theirs');
  let content = '';
  if (msg.from !== currentUser) content += `<div class="msgSender">${msg.from}</div>`;
  if (msg.type === 'voice') {
    content += `<audio controls src="${msg.audio}" style="max-width:220px;"></audio>`;
  } else {
    content += `<div>${msg.text}</div>`;
  }
  content += `<div class="msgTime">${msg.time}</div>`;
  div.innerHTML = content;
  messagesDiv.appendChild(div);
  messagesDiv.scrollTop = messagesDiv.scrollHeight;
}
 
function sendMessage() {
  if (!activeChat) return;
  const input = document.getElementById('msgInput');
  const text = input.value.trim();
  if (!text) return;
  socket.emit('chat:message', { chatId: activeChat.id, text, type: 'text' });
  input.value = '';
}
 
document.getElementById('msgInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') sendMessage();
});
 
// ── VOICE MESSAGES ────────────────────────────────────────────
async function toggleRecord() {
  const btn = document.getElementById('recordBtn');
  if (!isRecording) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRecorder = new MediaRecorder(stream);
      audioChunks = [];
      mediaRecorder.ondataavailable = e => { if (e.data.size > 0) audioChunks.push(e.data); };
      mediaRecorder.onstop = () => {
        const blob = new Blob(audioChunks, { type: 'audio/webm' });
        const reader = new FileReader();
        reader.onloadend = () => {
          if (!activeChat) return;
          socket.emit('chat:message', { chatId: activeChat.id, type: 'voice', audio: reader.result });
        };
        reader.readAsDataURL(blob);
        stream.getTracks().forEach(t => t.stop());
      };
      mediaRecorder.start();
      isRecording = true;
      btn.textContent = '⏹';
      btn.classList.add('recording');
    } catch(err) { alert('Microphone access denied.'); }
  } else {
    mediaRecorder.stop();
    isRecording = false;
    btn.textContent = '🎙';
    btn.classList.remove('recording');
  }
}
 
// ── FRIEND SYSTEM ─────────────────────────────────────────────
function openAddFriend() {
  renderPendingRequests();
  document.getElementById('addFriendModal').classList.add('open');
}
 
function sendFriendRequest() {
  const username = document.getElementById('friendUsernameInput').value.trim();
  if (!username) { showToast('❌ Enter a username'); return; }
  if (username === currentUser) { showToast("❌ That's you!"); return; }
  if (friends.includes(username)) { showToast('❌ Already friends!'); return; }
  socket.emit('chat:friendRequest', { to: username });
  document.getElementById('friendUsernameInput').value = '';
}
 
function acceptFriend(from) {
  socket.emit('chat:acceptFriend', { from });
  pendingRequests = pendingRequests.filter(r => r !== from);
  if (!friends.includes(from)) friends.push(from);
  renderPendingRequests();
  renderChatList();
}
 
function declineFriend(from) {
  socket.emit('chat:declineFriend', { from });
  pendingRequests = pendingRequests.filter(r => r !== from);
  renderPendingRequests();
}
 
function renderPendingRequests() {
  const div = document.getElementById('friendRequestList');
  if (!div) return;
  div.innerHTML = '';
  if (pendingRequests.length === 0) {
    div.innerHTML = '<p style="color:#8696a0;font-size:13px;margin-bottom:8px;">No pending requests</p>';
    return;
  }
  div.innerHTML = '<p style="color:#00a884;font-size:13px;margin-bottom:6px;">Incoming requests:</p>';
  pendingRequests.forEach(from => {
    const item = document.createElement('div');
    item.className = 'friendItem';
    item.innerHTML = `
      <span style="color:#e9edef;">${from}</span>
      <div style="display:flex;gap:6px;">
        <button class="btnGreen" style="width:auto;margin-top:0;padding:6px 12px;" onclick="acceptFriend('${from}')">✓</button>
        <button class="btnGrey" style="width:auto;margin-top:0;padding:6px 12px;" onclick="declineFriend('${from}')">✗</button>
      </div>`;
    div.appendChild(item);
  });
}
 
// ── GROUP SYSTEM ──────────────────────────────────────────────
function openCreateGroup() {
  const list = document.getElementById('friendsCheckList');
  list.innerHTML = '';
  if (friends.length === 0) {
    list.innerHTML = '<p style="color:#8696a0;font-size:13px;">Add friends first!</p>';
  } else {
    friends.forEach(f => {
      const item = document.createElement('div');
      item.className = 'friendItem';
      item.innerHTML = `<span>${f}</span><input type="checkbox" value="${f}" style="width:18px;height:18px;">`;
      list.appendChild(item);
    });
  }
  document.getElementById('createGroupModal').classList.add('open');
}
 
function createGroup() {
  const name = document.getElementById('groupNameInput').value.trim();
  if (!name) { alert('Enter a group name'); return; }
  const checked = [...document.querySelectorAll('#friendsCheckList input:checked')].map(i => i.value);
  if (checked.length === 0) { alert('Select at least one friend'); return; }
  socket.emit('chat:createGroup', { name, members: checked });
  document.getElementById('groupNameInput').value = '';
  closeModal('createGroupModal');
}
 
// ── HELPERS ───────────────────────────────────────────────────
function getDMId(a, b) { return [a, b].sort().join('__'); }
function closeModal(id) { document.getElementById(id).classList.remove('open'); }
 
function filterChats() {
  const q = document.getElementById('searchInput').value.toLowerCase();
  document.querySelectorAll('.chatItem').forEach(item => {
    const name = item.querySelector('.chatName').textContent.toLowerCase();
    item.style.display = name.includes(q) ? 'flex' : 'none';
  });
}
 
function showToast(msg) {
  const toast = document.createElement('div');
  toast.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#00a884;color:white;padding:10px 20px;border-radius:20px;z-index:9999;font-size:14px;';
  toast.textContent = msg;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}