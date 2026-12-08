const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 6e6 });
app.use(express.static(path.join(__dirname, 'public')));

const users = new Map(); // name -> socket id
const avatars = new Map(); // name -> picture
let stories = []; // kept in memory for 24 hours
const isPic = (v) => typeof v === 'string' && v.length < 4e5 && /^data:image\/jpeg;base64,/.test(v);
const sendUsers = () => io.to('General').emit('users', { names: [...users.keys()], avatars: Object.fromEntries(avatars) });
const liveStories = () => {
  stories = stories.filter((s) => Date.now() - s.id < 864e5 && s.reports.size < 3);
  return stories.map(({ reports, ...s }) => s);
};
const sendStories = () => io.to('General').emit('stories', liveStories());
const clean = (v) => (typeof v === 'string' ? v.trim().slice(0, 24) : '');

io.on('connection', (socket) => {
  socket.on('login', (data, reply) => {
    if (typeof reply !== 'function') return;
    const name = clean(data?.name);
    if (socket.data.name) return;
    if (!name || users.has(name)) return reply('Pick another name');
    socket.data.name = name;
    users.set(name, socket.id);
    socket.join('General');
    if (isPic(data.avatar) && data.avatar.length < 3e4) avatars.set(name, data.avatar);
    reply(null);
    sendUsers();
    socket.emit('stories', liveStories());
  });

  socket.on('story', (s) => {
    const from = socket.data.name;
    if (!from || !isPic(s?.image) || Date.now() - (socket.data.story || 0) < 10000) return;
    socket.data.story = Date.now();
    stories = [...stories, { id: Date.now(), from, image: s.image, reports: new Set() }].slice(-30);
    sendStories();
  });

  socket.on('report', (id) => {
    if (!socket.data.name) return;
    stories.find((s) => s.id === id)?.reports.add(socket.id);
    sendStories();
  });

  socket.on('typing', (m) => {
    const from = socket.data.name;
    const to = clean(m?.to);
    if (!from) return;
    if (m?.type === 'user') {
      if (users.has(to)) io.to(users.get(to)).emit('typing', { from, chat: '@' + from });
    } else {
      const room = to === 'General' ? 'General' : 'g:' + to;
      if (socket.rooms.has(room)) socket.to(room).emit('typing', { from, chat: '#' + to });
    }
  });

  socket.on('join', (group) => {
    group = clean(group);
    if (socket.data.name && group) socket.join('g:' + group);
  });

  socket.on('message', (m) => {
    const from = socket.data.name;
    if (!from || !m) return;
    const text = typeof m.text === 'string' ? m.text.slice(0, 2000) : '';
    const file = typeof m.file === 'string' && /^data:(image|audio)\//.test(m.file) ? m.file : null;
    if (!text && !file) return;
    if (file && m.type !== 'user' && m.to === 'General') return; // no files from strangers in the public room
    const now = Date.now();
    if (now - (socket.data.last || 0) < 700) return; // stop spam
    socket.data.last = now;
    const msg = { from, text, file, time: Date.now() };
    const to = clean(m.to);

    if (m.type === 'user') {
      const id = users.get(to);
      if (!id) return;
      io.to(id).emit('message', { ...msg, chat: '@' + from });
      if (id !== socket.id) socket.emit('message', { ...msg, chat: '@' + to });
    } else {
      const room = to === 'General' ? 'General' : 'g:' + to;
      if (socket.rooms.has(room)) io.to(room).emit('message', { ...msg, chat: '#' + to });
    }
  });

  socket.on('disconnect', () => {
    if (!socket.data.name) return;
    users.delete(socket.data.name);
    avatars.delete(socket.data.name);
    sendUsers();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`On this computer: http://localhost:${PORT}`);
  Object.values(os.networkInterfaces()).flat()
    .filter((n) => n.family === 'IPv4' && !n.internal)
    .forEach((n) => console.log(`On other devices: http://${n.address}:${PORT}`));
});
