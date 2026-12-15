const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
fs.mkdirSync(path.dirname(DB_PATH) || '.', { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  pw_salt TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT DEFAULT 'Новый чат',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
`);

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

// ---------- GigaChat ----------
const GIGA_OAUTH = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const GIGA_API = 'https://gigachat.devices.sberbank.ru/api/v1';
const SYSTEM_PROMPT = 'Ты — дружелюбный помощник-репетитор «Шпаргалка» для школьника. Отвечай на русском, кратко и понятно. Если просят решить пример — объясняй по шагам.';

let gigaToken = null;
let gigaTokenExp = 0;

function buildAuthHeader() {
  const key = process.env.GIGACHAT_AUTH_KEY;
  if (key) return 'Basic ' + key;
  const id = process.env.GIGACHAT_CLIENT_ID || '';
  const secret = process.env.GIGACHAT_CLIENT_SECRET || '';
  return 'Basic ' + Buffer.from(id + ':' + secret).toString('base64');
}

async function getGigaToken() {
  if (gigaToken && Date.now() < gigaTokenExp) return gigaToken;
  const res = await fetch(GIGA_OAUTH, {
    method: 'POST',
    headers: {
      'Authorization': buildAuthHeader(),
      'RqUID': crypto.randomUUID(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: 'scope=GIGACHAT_API_PERS'
  });
  if (!res.ok) throw new Error('Не удалось получить токен GigaChat (HTTP ' + res.status + '). Проверь GIGACHAT_AUTH_KEY');
  const data = await res.json();
  gigaToken = data.access_token;
  gigaTokenExp = data.expires_at ? (data.expires_at - 60000) : (Date.now() + 25 * 60 * 1000);
  return gigaToken;
}

async function gigaComplete(messages) {
  const token = await getGigaToken();
  const res = await fetch(GIGA_API + '/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.MODEL || 'GigaChat',
      messages: messages,
      temperature: 0.7,
      max_tokens: 1500
    })
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('GigaChat вернул не JSON: ' + text.slice(0, 200)); }
  if (!res.ok) throw new Error('GigaChat: ' + (data.message || data.error_description || ('HTTP ' + res.status)));
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new Error('Пустой ответ модели');
  return content;
}

function chatHistory(chatId) {
  const rows = db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id ASC').all(chatId);
  const msgs = [{ role: 'system', content: SYSTEM_PROMPT }];
  for (const r of rows) msgs.push({ role: r.role, content: r.content });
  return msgs.slice(-30);
}

// ---------- auth ----------
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const row = token ? db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token) : null;
  if (!row) return res.status(401).json({ error: 'Нужно войти заново' });
  req.userId = row.user_id;
  req.token = token;
  next();
}

function issueToken(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, userId);
  return token;
}

app.post('/api/register', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (username.length < 3) return res.status(400).json({ error: 'Юзернейм: минимум 3 символа' });
  if (password.length < 4) return res.status(400).json({ error: 'Пароль: минимум 4 символа' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
    return res.status(400).json({ error: 'Такой юзернейм уже занят' });
  }
  const salt = crypto.randomBytes(8).toString('hex');
  const info = db.prepare('INSERT INTO users (username, pw_salt, pw_hash) VALUES (?, ?, ?)')
    .run(username, salt, hashPassword(password, salt));
  res.json({ token: issueToken(info.lastInsertRowid), username: username });
});

app.post('/api/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || hashPassword(password, user.pw_salt) !== user.pw_hash) {
    return res.status(401).json({ error: 'Неверный юзернейм или пароль' });
  }
  res.json({ token: issueToken(user.id), username: user.username });
});

app.get('/api/me', auth, (req, res) => {
  const u = db.prepare('SELECT username FROM users WHERE id = ?').get(req.userId);
  res.json({ username: u.username });
});

app.post('/api/logout', auth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
});

// ---------- chats ----------
app.get('/api/chats', auth, (req, res) => {
  res.json(db.prepare('SELECT id, title, created_at FROM chats WHERE user_id = ? ORDER BY id DESC').all(req.userId));
});

app.post('/api/chats', auth, (req, res) => {
  const title = String(req.body.title || 'Новый чат').slice(0, 80);
  const info = db.prepare('INSERT INTO chats (user_id, title) VALUES (?, ?)').run(req.userId, title);
  res.json({ id: info.lastInsertRowid, title: title });
});

app.get('/api/chats/:id', auth, (req, res) => {
  const chat = db.prepare('SELECT * FROM chats WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  chat.messages = db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id ASC').all(chat.id);
  res.json(chat);
});

app.delete('/api/chats/:id', auth, (req, res) => {
  const chat = db.prepare('SELECT id FROM chats WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chat.id);
  db.prepare('DELETE FROM chats WHERE id = ?').run(chat.id);
  res.json({ ok: true });
});

// ---------- chat with AI ----------
app.post('/api/chat', auth, async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Пустое сообщение' });
    let chatId = req.body.chatId || null;
    if (!chatId) {
      const info = db.prepare('INSERT INTO chats (user_id, title) VALUES (?, ?)').run(req.userId, message.slice(0, 60));
      chatId = info.lastInsertRowid;
    } else if (!db.prepare('SELECT id FROM chats WHERE id = ? AND user_id = ?').get(chatId, req.userId)) {
      return res.status(404).json({ error: 'Чат не найден' });
    }
    db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)').run(chatId, 'user', message);
    const reply = await gigaComplete(chatHistory(chatId));
    db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)').run(chatId, 'assistant', reply);
    res.json({ chatId: chatId, reply: reply });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/explain', auth, async (req, res) => {
  try {
    const expr = String(req.body.expr || '').trim();
    const result = String(req.body.result || '').trim();
    if (!expr) return res.status(400).json({ error: 'Нет примера' });
    let chatId = req.body.chatId || null;
    if (!chatId) {
      const info = db.prepare('INSERT INTO chats (user_id, title) VALUES (?, ?)')
        .run(req.userId, ('Объяснение: ' + expr).slice(0, 60));
      chatId = info.lastInsertRowid;
    }
    const text = 'Объясни по шагам, как решается пример: ' + expr + ' = ' + result + '. Объясни просто и понятно, как для школьника, по шагам.';
    db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)').run(chatId, 'user', text);
    const reply = await gigaComplete(chatHistory(chatId));
    db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)').run(chatId, 'assistant', reply);
    res.json({ chatId: chatId, reply: reply });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- photo ----------
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

app.post('/api/upload', auth, upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Нет файла' });
    const question = String(req.body.question || '').trim() || 'Что на этом фото? Разбери задание, если оно есть.';
    let chatId = req.body.chatId || null;
    if (!chatId) {
      const info = db.prepare('INSERT INTO chats (user_id, title) VALUES (?, ?)')
        .run(req.userId, ('Фото: ' + question).slice(0, 60));
      chatId = info.lastInsertRowid;
    }
    const token = await getGigaToken();
    const form = new FormData();
    form.append('file', new Blob([req.file.buffer]), {
      filename: req.file.originalname || 'photo.jpg',
      type: req.file.mimetype || 'image/jpeg'
    });
    form.append('purpose', 'GIGACHAT_CVA');
    const up = await fetch(GIGA_API + '/files', { method: 'POST', headers: { 'Authorization': 'Bearer ' + token }, body: form });
    const upText = await up.text();
    let upData;
    try { upData = JSON.parse(upText); } catch (e) { throw new Error('Ошибка загрузки фото: ' + upText.slice(0, 200)); }
    if (!up.ok) throw new Error('Ошибка загрузки фото: ' + (upData.message || upText.slice(0, 200)));
    db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)').run(chatId, 'user', '[Фото] ' + question);
    const history = chatHistory(chatId);
    const last = history[history.length - 1];
    last.content = question;
    last.attachments = [{ type: 'file_id', file_id: upData.file }];
    const reply = await gigaComplete(history);
    db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)').run(chatId, 'assistant', reply);
    res.json({ chatId: chatId, reply: reply });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- static ----------
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api/')) {
    return res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
  next();
});

app.listen(PORT, () => console.log('Shpargalka server on port ' + PORT));
