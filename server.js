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
const games = new Map(); // XO games between two players
const general = []; // last 50 public messages
const gameKey = (a, b) => JSON.stringify([a, b].sort());
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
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
    socket.emit('history', general);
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

  socket.on('xo', (m) => {
    const me = socket.data.name;
    const to = clean(m?.to);
    if (!me || me === to || !users.has(to)) return;
    const key = gameKey(me, to);
    let g = games.get(key);
    if (m.cell === -1) {
      if (g && !g.winner) return; // finish the current game first
      g = { board: Array(9).fill(''), x: me, o: to, turn: me, winner: '' };
      games.set(key, g);
    } else {
      if (!g || g.winner || g.turn !== me || g.board[m.cell] !== '') return;
      g.board[m.cell] = g.x === me ? 'X' : 'O';
      if (LINES.some((l) => l.every((i) => g.board[i] === g.board[m.cell]))) g.winner = me;
      else if (g.board.every(Boolean)) g.winner = 'draw';
      g.turn = to;
    }
    socket.emit('xo', { ...g, chat: '@' + to });
    io.to(users.get(to)).emit('xo', { ...g, chat: '@' + me });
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
      if (!socket.rooms.has(room)) return;
      const out = { ...msg, chat: '#' + to };
      if (room === 'General') {
        general.push(out);
        if (general.length > 50) general.shift();
      }
      io.to(room).emit('message', out);
    }
  });

  socket.on('disconnect', () => {
    if (!socket.data.name) return;
    users.delete(socket.data.name);
    for (const [key, g] of games) {
      if (g.x !== socket.data.name && g.o !== socket.data.name) continue;
      games.delete(key);
      const other = users.get(g.x === socket.data.name ? g.o : g.x);
      if (other) io.to(other).emit('xo', { chat: '@' + socket.data.name, gone: true });
    }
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
