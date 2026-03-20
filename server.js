const express = require('express');
const http = require('http');
const fs = require('fs');
const { Server } = require('socket.io');
 
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
 
app.use(express.json());
app.use(express.static('public'));
 
const ACCOUNTS_FILE = 'accounts.json';
const CHATDATA_FILE = 'chatdata.json';
const CHATLOG_FILE  = 'chatlog.json';
 
// ── FILE HELPERS ──────────────────────────────────────────────
function loadFile(file, def = {}) {
  if (!fs.existsSync(file)) return def;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return def; }
}
 
function saveFile(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
 
// ── TIME ──────────────────────────────────────────────────────
function timeNow() {
  const now = new Date();
  return `${now.getHours().toString().padStart(2,'0')}:${now.getMinutes().toString().padStart(2,'0')}`;
}
 
function fullTimeNow() {
  const now = new Date();
  const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${days[now.getDay()]} ${now.getDate()}-${months[now.getMonth()]}-${now.getFullYear()} ` +
         `${now.getHours().toString().padStart(2,'0')}:${now.getMinutes().toString().padStart(2,'0')}`;
}
 
// ── CHAT DATA ─────────────────────────────────────────────────
let chatdata = loadFile(CHATDATA_FILE, { users: {}, chats: {} });
 
function saveChat() { saveFile(CHATDATA_FILE, chatdata); }
 
function ensureUser(username) {
  if (!chatdata.users[username]) {
    chatdata.users[username] = { friends: [], pendingRequests: [], pendingSent: [] };
    saveChat();
  }
}
 
function getDMId(a, b) { return [a, b].sort().join('__'); }
 
function getUserChats(username) {
  const result = {};
  Object.entries(chatdata.chats).forEach(([id, chat]) => {
    if (chat.members && chat.members.includes(username)) result[id] = chat;
  });
  return result;
}
 
// ── ONLINE USERS ─────────────────────────────────────────────
const online = {}; // username -> socket.id
 
// ── ACCOUNTS API ─────────────────────────────────────────────
function loadAccounts() {
  if (!fs.existsSync(ACCOUNTS_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); }
  catch { return {}; }
}
 
function saveAccounts(accounts) { saveFile(ACCOUNTS_FILE, accounts); }
 
app.post('/api/signup', (req, res) => {
  const { username, password, display } = req.body;
  if (!username || !password) return res.json({ ok: false, msg: 'Enter username and password' });
  const accounts = loadAccounts();
  if (accounts[username]) return res.json({ ok: false, msg: 'Username taken' });
  accounts[username] = { password, display: display || username };
  saveAccounts(accounts);
  ensureUser(username);
  res.json({ ok: true });
});
 
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.json({ ok: false, msg: 'Enter username and password' });
  const accounts = loadAccounts();
  if (!accounts[username]) return res.json({ ok: false, msg: 'Account does not exist' });
  if (accounts[username].password !== password) return res.json({ ok: false, msg: 'Wrong password' });
  ensureUser(username);
  res.json({ ok: true, display: accounts[username].display });
});
 
// ── LEGACY CHAT LOG ───────────────────────────────────────────
function saveToChatLog(messageData) {
  let logs = loadFile(CHATLOG_FILE, []);
  logs.push(messageData);
  saveFile(CHATLOG_FILE, logs);
}
 
// ── SOCKET.IO ─────────────────────────────────────────────────
const lanUsers = {};
 
io.on('connection', socket => {
  console.log('Connected:', socket.id);
 
  // ── INIT ──
  socket.on('chat:init', (username) => {
    if (!username || username === 'Guest') return;
    ensureUser(username);
    online[username] = socket.id;
    socket.username = username;
    const user = chatdata.users[username];
    socket.emit('chat:state', {
      friends: user.friends,
      pendingRequests: user.pendingRequests,
      chats: getUserChats(username)
    });
  });
 
  // ── MESSAGE ──
  socket.on('chat:message', ({ chatId, text, type, audio }) => {
    const username = socket.username;
    if (!username || !chatId || !chatdata.chats[chatId]) return;
    const message = { from: username, text: text || '', type: type || 'text', audio: audio || null, time: timeNow() };
    chatdata.chats[chatId].messages.push(message);
    saveChat();
    const members = chatdata.chats[chatId].members || [];
    members.forEach(member => {
      const sid = online[member];
      if (sid) io.to(sid).emit('chat:message', { chatId, message });
    });
  });
 
  // ── FRIEND REQUEST ──
  socket.on('chat:friendRequest', ({ to }) => {
    const from = socket.username;
    if (!from || !to) return;
    const accounts = loadAccounts();
    if (!accounts[to]) {
      socket.emit('chat:requestError', { msg: `User "${to}" does not exist` });
      return;
    }
    ensureUser(to);
    const toUser = chatdata.users[to];
    const fromUser = chatdata.users[from];
    if (toUser.friends.includes(from)) {
      socket.emit('chat:requestError', { msg: `You are already friends with "${to}"` });
      return;
    }
    if (toUser.pendingRequests.includes(from)) {
      socket.emit('chat:requestError', { msg: `Request already sent to "${to}"` });
      return;
    }
    toUser.pendingRequests.push(from);
    fromUser.pendingSent = fromUser.pendingSent || [];
    fromUser.pendingSent.push(to);
    saveChat();
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('chat:friendRequest', { from });
    socket.emit('chat:requestError', { msg: `✅ Request sent to "${to}"` });
  });
 
  // ── ACCEPT FRIEND ──
  socket.on('chat:acceptFriend', ({ from }) => {
    const to = socket.username;
    if (!from || !to) return;
    ensureUser(from); ensureUser(to);
    const toUser = chatdata.users[to];
    const fromUser = chatdata.users[from];
    if (!toUser.friends.includes(from)) toUser.friends.push(from);
    if (!fromUser.friends.includes(to)) fromUser.friends.push(to);
    toUser.pendingRequests = toUser.pendingRequests.filter(r => r !== from);
    fromUser.pendingSent = (fromUser.pendingSent || []).filter(r => r !== to);
    const chatId = getDMId(from, to);
    if (!chatdata.chats[chatId]) {
      chatdata.chats[chatId] = { type: 'dm', name: chatId, members: [from, to], messages: [] };
    }
    saveChat();
    const toSid = online[to];
    const fromSid = online[from];
    if (toSid) io.to(toSid).emit('chat:state', { friends: toUser.friends, pendingRequests: toUser.pendingRequests, chats: getUserChats(to) });
    if (fromSid) {
      io.to(fromSid).emit('chat:friendAccepted', { username: to });
      io.to(fromSid).emit('chat:state', { friends: fromUser.friends, pendingRequests: fromUser.pendingRequests, chats: getUserChats(from) });
    }
  });
 
  // ── DECLINE FRIEND ──
  socket.on('chat:declineFriend', ({ from }) => {
    const to = socket.username;
    if (!from || !to) return;
    ensureUser(from); ensureUser(to);
    chatdata.users[to].pendingRequests = chatdata.users[to].pendingRequests.filter(r => r !== from);
    chatdata.users[from].pendingSent = (chatdata.users[from].pendingSent || []).filter(r => r !== to);
    saveChat();
    const fromSid = online[from];
    if (fromSid) io.to(fromSid).emit('chat:requestDeclined', { username: to });
  });
 
  // ── CREATE GROUP ──
  socket.on('chat:createGroup', ({ name, members }) => {
    const creator = socket.username;
    if (!creator || !name) return;
    const allMembers = [creator, ...members.filter(m => m !== creator)];
    const chatId = 'group__' + Date.now();
    chatdata.chats[chatId] = { type: 'group', name, members: allMembers, messages: [] };
    saveChat();
    allMembers.forEach(member => {
      const sid = online[member];
      if (sid) io.to(sid).emit('chat:groupCreated', { chatId, chat: chatdata.chats[chatId] });
    });
  });
 
  // ── CALL SIGNALING ────────────────────────────────────────────
 
  // Start call — notify target users
  socket.on('call:start', ({ to, chatId, type }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:incoming', { from, chatId, type });
  });
 
  // Accept call — notify caller
  socket.on('call:accept', ({ to, chatId }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:accepted', { from, chatId });
  });
 
  // Decline call
  socket.on('call:decline', ({ to }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:declined', { from });
  });
 
  // End call
  socket.on('call:end', ({ to }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:ended', { from });
  });
 
  // WebRTC offer
  socket.on('call:offer', ({ to, offer }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:offer', { from, offer });
  });
 
  // WebRTC answer
  socket.on('call:answer', ({ to, answer }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:answer', { from, answer });
  });
 
  // ICE candidate
  socket.on('call:ice', ({ to, candidate }) => {
    const from = socket.username;
    const toSid = online[to];
    if (toSid) io.to(toSid).emit('call:ice', { from, candidate });
  });
 
  // ── LEGACY LAN CHAT ──
  socket.on('join', username => {
    if (!username) username = `Guest-${socket.id.slice(0,4)}`;
    lanUsers[socket.id] = username;
    socket.broadcast.emit('system', `${username} joined the chat`);
  });
 
  socket.on('chat message', msg => {
    const user = lanUsers[socket.id] || `Guest-${socket.id.slice(0,4)}`;
    if (msg.startsWith('/whisper ') || msg.startsWith('/w ')) {
      const parts = msg.split(' ');
      const targetName = parts[1];
      const text = parts.slice(2).join(' ');
      if (!targetName || !text) { socket.emit('system', 'Usage: /whisper username message'); return; }
      const targetSid = Object.keys(lanUsers).find(id => lanUsers[id].toLowerCase() === targetName.toLowerCase());
      if (!targetSid) { socket.emit('system', `User "${targetName}" not found`); return; }
      const payload = { from: user, text, time: fullTimeNow() };
      io.to(targetSid).emit('whisper', payload);
      socket.emit('whisper', { ...payload, self: true });
      saveToChatLog({ user: `(whisper) ${user}`, text: `to ${targetName}: ${text}`, time: payload.time });
      return;
    }
    const messageData = { user, text: msg, time: fullTimeNow() };
    io.emit('chat message', messageData);
    saveToChatLog(messageData);
  });
 
  socket.on('voice message', data => {
    const user = lanUsers[socket.id] || `Guest-${socket.id.slice(0,4)}`;
    const payload = { user, url: data.audio, time: fullTimeNow() };
    io.emit('voice message', payload);
    saveToChatLog({ user, text: '[Voice message]', time: payload.time });
  });
 
  // ── DISCONNECT ──
  socket.on('disconnect', () => {
    const username = socket.username;
    if (username && online[username] === socket.id) delete online[username];
    const lanUser = lanUsers[socket.id];
    if (lanUser) {
      socket.broadcast.emit('system', `${lanUser} left the chat`);
      delete lanUsers[socket.id];
    }
    console.log('Disconnected:', socket.id);
  });
});
 
// ── START ─────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});