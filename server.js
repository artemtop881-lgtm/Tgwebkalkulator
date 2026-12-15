// Шпаргалка — сервер (Express + SQLite + GigaChat)
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MODEL = process.env.MODEL || 'GigaChat';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');

// Сертификаты Минцифры: отключаем строгую проверку, иначе fetch падает
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const KEY = process.env.GIGACHAT_AUTH_KEY || null;
const CLIENT_ID = process.env.GIGACHAT_CLIENT_ID || null;
const CLIENT_SECRET = process.env.GIGACHAT_CLIENT_SECRET || null;

// Собирает Authorization Key из пары Client ID:Client Secret, если он не задан целиком
function resolveAuthKey() {
  if (KEY) {
    // если вставили только Client Secret — склеиваем с Client ID
    if (CLIENT_ID && !KEY.includes(':')) {
      return Buffer.from(`${CLIENT_ID}:${KEY}`).toString('base64');
    }
    return KEY;
  }
  if (CLIENT_ID && CLIENT_SECRET) {
    return Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  }
  return null;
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

// Токен GigaChat с кэшем (живёт ~30 минут)
let gcToken = null, gcExp = 0;
async function gcGetToken() {
  if (gcToken && Date.now() < gcExp - 60000) return gcToken;
  const auth = resolveAuthKey();
  if (!auth) throw new Error('Не задан ключ GigaChat (GIGACHAT_AUTH_KEY)');
  const r = await fetch('https://ngw.devices.sberbank.ru:9443/api/v2/oauth', {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + auth,
      'RqUID': crypto.randomUUID(),
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: 'scope=GIGACHAT_API_PERS'
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.message || 'Ошибка получения токена');
  gcToken = d.access_token;
  gcExp = d.expires_at || Date.now() + 25 * 60 * 1000;
  return gcToken;
}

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

// Загрузка фото в GigaChat (обязательно purpose=GIGACHAT_CVA)
async function gcUploadImage(base64, mime) {
  const token = await gcGetToken();
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(base64, 'base64')], { type: mime }), 'photo.jpg');
  fd.append('purpose', 'GIGACHAT_CVA');
  const up = await fetch('https://gigachat.devices.sberbank.ru/api/v1/files', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
    body: fd
  });
  const d = await up.json();
  if (!up.ok) throw new Error('Загрузка фото: ' + (d.message || d.code || up.status));
  return d.id;
}

app.post('/api/chat', async (req, res) => {
  const c = cid(req);
  const text = String(req.body.text || '').trim();
  const image = req.body.image || null; // data URL
  if (!c || (!text && !image)) return res.status(400).json({ error: 'Пустое сообщение' });
  if (!resolveAuthKey()) return res.status(500).json({ error: 'На сервере не задан GIGACHAT_AUTH_KEY' });

  const history = q.recent.all(c).reverse();
  q.add.run(c, 'user', text || '📷 Фото', image, Date.now());

  const messages = history.map((m) => ({ role: m.role, content: m.text }));

  const msg = { role: 'user', content: text || 'Реши или объясни то, что на фото.' };

  try {
    if (image) {
      const m = /^data:(image\/\w+);base64,(.+)$/.exec(image);
      if (m) {
        const fileId = await gcUploadImage(m[2], m[1]);
        msg.attachments = [fileId];
      }
    }
    messages.push(msg);

    const token = await gcGetToken();
    const r = await fetch('https://gigachat.devices.sberbank.ru/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, messages }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.message || data.error?.message || 'Ошибка API');
    const answer = data.choices[0].message.content;
    const info = q.add.run(c, 'assistant', answer, null, Date.now());
    res.json({ id: info.lastInsertRowid, text: answer });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log('Шпаргалка: http://localhost:' + PORT));
