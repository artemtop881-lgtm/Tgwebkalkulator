// Шпаргалка — сервер: GigaChat + аккаунты + сохранённые переписки
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const AUTH_KEY = process.env.GIGACHAT_AUTH_KEY || '';
const CLIENT_ID = process.env.GIGACHAT_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GIGACHAT_CLIENT_SECRET || '';
const MODEL = process.env.MODEL || 'GigaChat';

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT 'Новый чат',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`);

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- аккаунты ----------

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function getUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  return db.prepare(
    'SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'
  ).get(token) || null;
}

function requireAuth(req, res, next) {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Нужно войти' });
  req.user = user;
  next();
}

app.post('/api/register', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (username.length < 3 || username.length > 30) {
    return res.status(400).json({ error: 'Имя: от 3 до 30 символов' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: 'Пароль: минимум 4 символа' });
  }
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
    return res.status(400).json({ error: 'Такое имя уже занято' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const info = db.prepare('INSERT INTO users(username, pass_hash, salt, created_at) VALUES (?,?,?,?)')
    .run(username, hashPassword(password, salt), salt, Date.now());
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token, user_id, created_at) VALUES (?,?,?)').run(token, info.lastInsertRowid, Date.now());
  res.json({ token, username });
});

app.post('/api/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || hashPassword(password, user.salt) !== user.pass_hash) {
    return res.status(401).json({ error: 'Неверное имя или пароль' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token, user_id, created_at) VALUES (?,?,?)').run(token, user.id, Date.now());
  res.json({ token, username: user.username });
});

app.get('/api/me', (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Нужно войти' });
  res.json({ username: user.username });
});

app.post('/api/logout', (req, res) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.json({ ok: true });
});

// ---------- переписки ----------

app.get('/api/conversations', requireAuth, (req, res) => {
  const rows = db.prepare(
    'SELECT id, title, created_at FROM conversations WHERE user_id = ? ORDER BY id DESC LIMIT 200'
  ).all(req.user.id);
  res.json({ conversations: rows });
});

app.post('/api/conversations', requireAuth, (req, res) => {
  const info = db.prepare('INSERT INTO conversations(user_id, title, created_at) VALUES (?,?,?)')
    .run(req.user.id, 'Новый чат', Date.now());
  res.json({ id: info.lastInsertRowid });
});

app.delete('/api/conversations/:id', requireAuth, (req, res) => {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Не найдено' });
  db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conv.id);
  db.prepare('DELETE FROM conversations WHERE id = ?').run(conv.id);
  res.json({ ok: true });
});

app.get('/api/conversations/:id/messages', requireAuth, (req, res) => {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Не найдено' });
  const rows = db.prepare(
    'SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id'
  ).all(conv.id);
  res.json({ id: conv.id, title: conv.title, messages: rows });
});

// ---------- GigaChat ----------

let gigaToken = null;
let gigaTokenExp = 0;

function authKey() {
  if (AUTH_KEY) return AUTH_KEY;
  if (CLIENT_ID && CLIENT_SECRET) {
    return Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64');
  }
  return null;
}

async function getGigaToken() {
  if (gigaToken && Date.now() < gigaTokenExp) return gigaToken;
  const key = authKey();
  if (!key) throw new Error('На сервере не задан GIGACHAT_AUTH_KEY');
  const res = await fetch('https://ngw.devices.sberbank.ru:9443/api/v2/oauth', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + key,
      RqUID: crypto.randomUUID(),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body: 'scope=GIGACHAT_API_PERS'
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error('Не удалось получить токен GigaChat (' + res.status + '): ' + t.slice(0, 200));
  }
  const data = await res.json();
  gigaToken = data.access_token;
  gigaTokenExp = Date.now() + 25 * 60 * 1000;
  return gigaToken;
}

async function uploadPhoto(dataUrl) {
  const token = await getGigaToken();
  const m = /^data:(.+);base64,(.+)$/.exec(dataUrl);
  if (!m) throw new Error('Неправильный формат фото');
  const blob = new Blob([Buffer.from(m[2], 'base64')], { type: m[1] });
  const fd = new FormData();
  fd.append('file', blob, 'photo.jpg');
  fd.append('purpose', 'GIGACHAT_CVA');
  const res = await fetch('https://gigachat.devices.sberbank.ru/api/v1/files', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: fd
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error('Загрузка фото: ' + t.slice(0, 200));
  }
  const data = await res.json();
  return data.id;
}

async function gigaChat(apiMessages) {
  const token = await getGigaToken();
  const res = await fetch('https://gigachat.devices.sberbank.ru/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: apiMessages,
      temperature: 0.7,
      max_tokens: 1024
    })
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error('GigaChat (' + res.status + '): ' + t.slice(0, 300));
  }
  const data = await res.json();
  return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '(пустой ответ)';
}

const SYSTEM_PROMPT =
  'Ты — «Шпаргалка», дружелюбный помощник школьника. Отвечай на русском языке. ' +
  'Если просят решить пример или задачу — решай по шагам с объяснением каждого действия. ' +
  'Отвечай кратко и понятно.';

app.post('/api/chat', requireAuth, async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    const photo = req.body.photo || null;
    if (!message && !photo) return res.status(400).json({ error: 'Пустой запрос' });

    let convId = req.body.conversationId || null;
    if (convId) {
      const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convId, req.user.id);
      if (!conv) convId = null;
    }
    if (!convId) {
      const info = db.prepare('INSERT INTO conversations(user_id, title, created_at) VALUES (?,?,?)')
        .run(req.user.id, (message || 'Фото задания').slice(0, 60), Date.now());
      convId = info.lastInsertRowid;
    }

    let fileId = null;
    if (photo) fileId = await uploadPhoto(photo);

    db.prepare('INSERT INTO messages(conversation_id, role, content, created_at) VALUES (?,?,?,?)')
      .run(convId, 'user', photo ? (message || '[фото задания]') : message, Date.now());

    const history = db.prepare(
      'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 20'
    ).all(convId).reverse();

    const apiMessages = [{ role: 'system', content: SYSTEM_PROMPT }];
    if (fileId) {
      apiMessages.push({
        role: 'user',
        content: [
          { type: 'image_url', image_url: { name: fileId } },
          { type: 'text', text: message || 'Что на фото? Помоги с заданием.' }
        ]
      });
    }
    history.forEach((h, i) => {
      if (fileId && i === history.length - 1) return; // последнее сообщение уже ушло с фото
      apiMessages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.content });
    });

    const reply = await gigaChat(apiMessages);

    db.prepare('INSERT INTO messages(conversation_id, role, content, created_at) VALUES (?,?,?,?)')
      .run(convId, 'assistant', reply, Date.now());

    res.json({ conversationId: convId, reply });
  } catch (e) {
    res.status(500).json({ error: 'Не получилось: ' + e.message });
  }
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => console.log('Шпаргалка запущена на порту ' + PORT));
