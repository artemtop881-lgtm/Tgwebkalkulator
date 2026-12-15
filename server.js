// Шпаргалка — сервер для Render (Node 20)
// Чат через GigaChat API (Сбер), история и калькулятор в SQLite.

const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');

// Сертификаты Сбера подписаны Минцифрой — отключаем строгую проверку SSL,
// иначе Node оборвёт соединение ("fetch failed").
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const PORT = process.env.PORT || 3000;
const MODEL = process.env.MODEL || 'GigaChat';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');

// Ключ авторизации: либо готовый Authorization Key (base64),
// либо собираем его из Client ID + Client Secret.
let KEY = process.env.GIGACHAT_AUTH_KEY || '';
if (!KEY && process.env.GIGACHAT_CLIENT_ID && process.env.GIGACHAT_CLIENT_SECRET) {
  KEY = Buffer.from(
    process.env.GIGACHAT_CLIENT_ID + ':' + process.env.GIGACHAT_CLIENT_SECRET
  ).toString('base64');
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cid TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  image TEXT,
  starred INTEGER DEFAULT 0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cid ON messages(cid, id);
CREATE TABLE IF NOT EXISTS calc(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cid TEXT NOT NULL,
  expr TEXT NOT NULL,
  result TEXT NOT NULL,
  ts INTEGER NOT NULL
);`);

const q = {
  add: db.prepare('INSERT INTO messages(cid,role,text,image,starred,ts) VALUES(?,?,?,?,0,?)'),
  hist: db.prepare('SELECT id,role,text,image,starred,ts FROM messages WHERE cid=? ORDER BY id'),
  recent: db.prepare('SELECT role,text FROM messages WHERE cid=? ORDER BY id DESC LIMIT 30'),
  stars: db.prepare('SELECT id,text,ts FROM messages WHERE cid=? AND starred=1 ORDER BY id DESC'),
  star: db.prepare('UPDATE messages SET starred = 1 - starred WHERE id=? AND cid=?'),
  clear: db.prepare('DELETE FROM messages WHERE cid=?'),
  calcAdd: db.prepare('INSERT INTO calc(cid,expr,result,ts) VALUES(?,?,?,?)'),
  calcList: db.prepare('SELECT id,expr,result FROM calc WHERE cid=? ORDER BY id DESC LIMIT 50'),
  calcClear: db.prepare('DELETE FROM calc WHERE cid=?'),
};

const SYSTEM = `Ты — ИИ-помощник «Шпаргалка». Отвечай по-русски, коротко и по делу, в виде удобной шпаргалки: заголовок, главное в пунктах, формулы или примеры, если нужно. Если пришло фото — сначала распознай задание или текст на нём, затем дай решение или объяснение. Помни предыдущие сообщения и опирайся на них.`;

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const cid = (req) => String(req.query.cid || req.body?.cid || '').slice(0, 64);

// ---------- GigaChat: получение временного токена (кэшируем) ----------
let gcToken = null;
let gcExp = 0;

async function gcGetToken() {
  if (gcToken && Date.now() < gcExp - 60000) return gcToken;
  if (!KEY) throw new Error('Нет ключа GigaChat (GIGACHAT_AUTH_KEY)');

  const r = await fetch('https://ngw.devices.sberbank.ru:9443/api/v2/oauth', {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + KEY,
      'RqUID': crypto.randomUUID(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: 'scope=GIGACHAT_API_PERS',
  });
  const d = await r.json();
  if (!r.ok) throw new Error('Токен GigaChat: ' + (d.message || r.status));
  gcToken = d.access_token;
  gcExp = d.expires_at;
  return gcToken;
}

async function gcChat(messages) {
  const token = await gcGetToken();
  const r = await fetch('https://gigachat.devices.sberbank.ru/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 1500, messages }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error('GigaChat: ' + (data.message || JSON.stringify(data.error) || r.status));
  return data.choices[0].message.content;
}

// Загрузка фото в GigaChat, возвращает id файла
async function gcUploadImage(dataUrl, token) {
  const m = /^data:(image\/\w+);base64,(.+)$/.exec(dataUrl);
  if (!m) return null;
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }), 'photo.jpg');
  fd.append('purpose', 'GESTURE'); // для картинок в чате
  const r = await fetch('https://gigachat.devices.sberbank.ru/api/v1/files', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
    body: fd,
  });
  const d = await r.json();
  if (!r.ok) throw new Error('Загрузка фото: ' + (d.message || r.status));
  return d.id;
}

// ---------- API ----------

app.get('/api/history', (req, res) => {
  const c = cid(req);
  if (!c) return res.status(400).json({ error: 'cid' });
  res.json(q.hist.all(c));
});

app.get('/api/stars', (req, res) => res.json(q.stars.all(cid(req))));

app.post('/api/star', (req, res) => {
  q.star.run(Number(req.body.id), cid(req));
  res.json({ ok: true });
});

app.delete('/api/history', (req, res) => {
  q.clear.run(cid(req));
  res.json({ ok: true });
});

app.get('/api/calc', (req, res) => res.json(q.calcList.all(cid(req))));
app.post('/api/calc', (req, res) => {
  q.calcAdd.run(cid(req), String(req.body.expr).slice(0, 300), String(req.body.result).slice(0, 80), Date.now());
  res.json({ ok: true });
});
app.delete('/api/calc', (req, res) => { q.calcClear.run(cid(req)); res.json({ ok: true }); });

app.post('/api/chat', async (req, res) => {
  const c = cid(req);
  const text = String(req.body.text || '').trim();
  const image = req.body.image || null; // data URL
  if (!c || (!text && !image)) return res.status(400).json({ error: 'Пустое сообщение' });
  if (!KEY) return res.status(500).json({ error: 'На сервере не задан GIGACHAT_AUTH_KEY' });

  const history = q.recent.all(c).reverse();
  q.add.run(c, 'user', text || '📷 Фото', image, Date.now());

  // GigaChat: история без картинок, только текст
  const messages = [{ role: 'system', content: SYSTEM }];
  for (const m of history) messages.push({ role: m.role, content: m.text });

  try {
    const token = await gcGetToken();
    const msg = { role: 'user', content: text || 'Реши или объясни то, что на фото.' };
    if (image) {
      const fileId = await gcUploadImage(image, token);
      if (fileId) msg.attachments = [fileId];
    }
    messages.push(msg);

    const answer = await gcChat(messages);
    const info = q.add.run(c, 'assistant', answer, null, Date.now());
    res.json({ id: info.lastInsertRowid, text: answer });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log('Шпаргалка: http://localhost:' + PORT));
