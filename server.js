const express = require('express');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 6e6 });
app.use(express.static(path.join(__dirname, 'public')));

const users = new Map(); // name -> socket id
const games = new Map(); // XO games between two players
// Accounts and messages are saved in MongoDB
let db = null, accounts = null;
const localAccounts = new Map();
const fails = new Map();
const hashPassword = (p, salt) => crypto.scryptSync(p, salt, 64).toString('hex');
const findAccount = async (name) => (db ? accounts.findOne({ _id: name }) : localAccounts.get(name));
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
async function setSession(account, session) {
  if (db) await accounts.updateOne({ _id: account._id }, { $set: { session } });
  else account.session = session;
}
async function loadPrivate(me) {
  const list = db
    ? await db.find({ people: me }, { projection: { _id: 0 } }).sort({ time: -1 }).limit(300).toArray()
    : memory.filter((m) => m.people?.includes(me)).reverse();
  const chats = new Map();
  for (const m of list) {
    const other = m.people.find((p) => p !== me) || me;
    if (!chats.has(other)) chats.set(other, []);
    chats.get(other).unshift(m);
  }
  return chats;
}
if (process.env.MONGODB_URI) {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.MONGODB_URI);
  client.connect()
    .then(() => { accounts = client.db('chat').collection('accounts'); db = client.db('chat').collection('messages'); console.log('Database connected'); })
    .catch((e) => console.log('Database error:', e.message));
} else console.log('No MONGODB_URI: chats are kept in memory only');
const memory = [];

async function save(msg) {
  const copy = { ...msg, file: null, text: msg.text || '📎 File (not saved)' };
  if (db) await db.insertOne(copy).catch((e) => console.log(e.message));
  else if (memory.push(copy) > 500) memory.shift();
}
async function load(chat) {
  if (!db) return memory.filter((m) => m.chat === chat).slice(-50);
  try {
    const list = await db.find({ chat }, { projection: { _id: 0 } }).sort({ time: -1 }).limit(50).toArray();
    return list.reverse();
  } catch (e) {
    console.log(e.message);
    return [];
  }
}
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
  socket.on('login', async (data, reply) => {
    if (typeof reply !== 'function' || socket.data.name || socket.data.busy) return;
    socket.data.busy = true;
    try {
      const name = clean(data?.name).toLowerCase();
      const password = typeof data?.password === 'string' ? data.password : '';
      if (!/^[a-z0-9_]{3,20}$/.test(name)) return reply('Username: 3-20 letters, numbers or _');
      let token = typeof data.token === 'string' ? data.token : '';
      if (!token && (password.length < 8 || password.length > 100)) return reply('Password: at least 8 characters');
      if (process.env.MONGODB_URI && !db) return reply('Server is starting, try again');
      const ip = String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address).split(',')[0];
      const key = ip + ' ' + name;
      if ((fails.get(key) || 0) >= 5) return reply('Too many tries. Wait 10 minutes.');
      let account = await findAccount(name);
      if (token) {
        if (!account?.session || account.session.hash !== sha(token) || account.session.expires < Date.now()) return reply('Session expired');
      } else if (data.register) {
        if (account) return reply('Username already taken');
        const salt = crypto.randomBytes(16).toString('hex');
        account = { _id: name, salt, hash: hashPassword(password, salt) };
        if (db) await accounts.insertOne(account);
        else localAccounts.set(name, account);
      } else if (!account || !crypto.timingSafeEqual(Buffer.from(account.hash, 'hex'), Buffer.from(hashPassword(password, account.salt), 'hex'))) {
        fails.set(key, (fails.get(key) || 0) + 1);
        setTimeout(() => fails.delete(key), 6e5);
        return reply('Wrong username or password');
      }
      if (!socket.connected) return;
      if (!token) {
        token = crypto.randomBytes(32).toString('hex');
        await setSession(account, { hash: sha(token), expires: Date.now() + 30 * 864e5 });
      }
      io.sockets.sockets.get(users.get(name))?.disconnect(true); // one device at a time
      socket.data.name = name;
      users.set(name, socket.id);
      socket.join('General');
      if (isPic(data.avatar) && data.avatar.length < 3e4) avatars.set(name, data.avatar);
      reply(null, token);
      sendUsers();
      socket.emit('stories', liveStories());
      socket.emit('history', { chat: '#General', list: await load('#General') });
      for (const [other, list] of await loadPrivate(name)) socket.emit('history', { chat: '@' + other, list });
    } catch (e) {
      console.log(e.message);
      reply('Something went wrong, try again');
    } finally {
      socket.data.busy = false;
    }
  });

  socket.on('logout', async (reply) => {
    if (!socket.data.name || typeof reply !== 'function') return;
    const account = await findAccount(socket.data.name).catch(() => null);
    if (account) await setSession(account, null).catch(() => {});
    reply();
  });

  socket.on('find', async (name, reply) => {
    if (!socket.data.name || typeof reply !== 'function') return;
    reply(!!(await findAccount(clean(name).toLowerCase()).catch(() => null)));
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
    if (!socket.data.name || !group || group === 'General') return;
    socket.join('g:' + group);
    load('#' + group).then((list) => socket.emit('history', { chat: '#' + group, list }));
  });

  socket.on('message', async (m) => {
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
      if (to === from || !(await findAccount(to).catch(() => null))) return;
      await save({ ...msg, people: [from, to] });
      const id = users.get(to);
      if (id) io.to(id).emit('message', { ...msg, chat: '@' + from });
      socket.emit('message', { ...msg, chat: '@' + to });
    } else {
      const room = to === 'General' ? 'General' : 'g:' + to;
      if (!socket.rooms.has(room)) return;
      const out = { ...msg, chat: '#' + to };
      save(out);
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
