# Шпаргалка ИИ
Фото с камеры, голосовой ввод, чат с памятью (SQLite), сохранение ответов в «Шпаргалки».

## Запуск
```
npm install
ANTHROPIC_API_KEY=sk-ant-... npm start
```
Открой http://localhost:3000 (для камеры и микрофона на телефоне нужен https — например, деплой на Render).

## Render (проще всего)
Залей папку в GitHub → Render → New → Blueprint → выбери репозиторий. `render.yaml` сам всё настроит, останется только вставить `ANTHROPIC_API_KEY`.

## Render вручную
Build: `npm install` · Start: `npm start` · переменная `ANTHROPIC_API_KEY`.
Чтобы история не пропадала при перезапуске, добавь Disk и задай `DB_PATH=/var/data/data.db`.
