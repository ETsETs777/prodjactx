// Тесты новых функций: опросы, заполненность залов, календарь, субтитры, активность и выгрузки.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const dbPath = path.join(os.tmpdir(), `eventmind-feat-${process.pid}.db`);
for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
process.env.DB_PATH = dbPath;
process.env.AI_PROVIDER = 'offline';

const { seedDemo } = await import('../server/seed/seed.js');
const { setDemoTime, toLocalString } = await import('../server/clock.js');
const polls = await import('../server/modules/polls.js');
const crowd = await import('../server/modules/crowd.js');
const { buildIcs, fold } = await import('../server/modules/calendar.js');
const live = await import('../server/modules/live.js');
const insights = await import('../server/modules/insights.js');
const db = await import('../server/db.js');

const today = toLocalString(new Date()).slice(0, 10);

before(() => {
  seedDemo({ reset: true });
  setDemoTime(`${today}T12:50`);
});

// ---------- опросы ----------
test('опросы: валидация при создании', () => {
  assert.throws(() => polls.createPoll({ talkId: 't12', question: 'Да?', kind: 'choice', options: ['a', 'b'] }), /Сформулируйте/);
  assert.throws(() => polls.createPoll({ talkId: 't12', question: 'Какой вариант лучше?', kind: 'choice', options: ['один'] }), /2 варианта/);
  assert.throws(() => polls.createPoll({ talkId: 'нет', question: 'Какой вариант лучше?', options: ['a', 'b'] }), /не найден/);
});

test('опросы: открытым может быть только один опрос доклада', () => {
  const a = polls.createPoll({ talkId: 't12', question: 'Готов ли ваш бизнес к новым законам?', options: ['Да', 'Нет'], status: 'open' });
  const b = polls.createPoll({ talkId: 't12', question: 'Кто у вас отвечает за ИИ-комплаенс?', options: ['Юристы', 'ИТ', 'Никто'], status: 'open' });
  assert.equal(db.getPoll(a.id).status, 'closed');
  assert.equal(db.getPoll(b.id).status, 'open');
});

test('опросы: голосование, переголосование и подсчёт', () => {
  const p = polls.createPoll({ talkId: 't13', question: 'Где вы применяете компьютерное зрение?', options: ['Производство', 'Ритейл', 'Медицина'], status: 'open' });
  polls.votePoll(p.id, 'd01', { choice: 0 });
  polls.votePoll(p.id, 'd02', { choice: 0 });
  const r = polls.votePoll(p.id, 'd01', { choice: 2 }); // переголосовал
  assert.deepEqual(r.counts, [1, 0, 1]);
  assert.equal(r.total, 2);
  assert.equal(r.myVote, 2);
  assert.throws(() => polls.votePoll(p.id, 'd03', { choice: 9 }), /Выберите/);
  polls.setPollStatus(p.id, 'closed');
  assert.throws(() => polls.votePoll(p.id, 'd03', { choice: 1 }), /закрыт/);
});

test('опросы: облако слов объединяет словоформы и сохраняет аббревиатуры', () => {
  const cloud = polls.wordCloud(['данные', 'данных мало', 'Данные', 'GPU', 'gpu', 'деньги']);
  assert.equal(cloud[0].count, 3);
  assert.match(cloud[0].term, /данн/i);
  assert.ok(cloud.some((w) => w.term === 'GPU' && w.count === 2));
});

test('опросы: офлайн-подсказки по докладу', async () => {
  const s = await polls.suggestPolls('t02');
  assert.ok(s.length >= 2);
  assert.ok(s.some((p) => p.kind === 'words'));
  assert.ok(s.filter((p) => p.kind === 'choice').every((p) => p.options.length >= 2));
  assert.ok(s.some((p) => p.options.includes('RAG')), 'короткие аббревиатуры пишутся заглавными');
});

// ---------- залы ----------
test('залы: прогноз видит переполнение воркшопа по отметкам и популярного доклада в малом зале', () => {
  const rows = crowd.forecast();
  const ws = rows.find((r) => r.id === 't10');
  assert.equal(ws.isLive, true);
  assert.ok(ws.live > ws.capacity, 'отметки «я в зале», пересчитанные на явку, превышают вместимость');
  assert.equal(ws.risk, 'over');
  assert.equal(rows.find((r) => r.id === 't19').risk, 'over');
});

test('залы: рекомендация обменять залы и сам обмен', () => {
  const s = crowd.swapSuggestions();
  const pair = s.find((x) => x.a.id === 't19' && x.b.id === 't18');
  assert.ok(pair, 'ожидали предложение поменять t19 и t18');
  assert.ok(pair.after < pair.before);
  const r = crowd.swapRooms('t19', 't18');
  assert.match(r.announcement, /Смена залов/);
  assert.equal(db.getTalk('t19').room_id, 'main');
  assert.equal(db.getTalk('t18').room_id, 'lab');
  assert.equal(crowd.forecast().find((x) => x.id === 't19').risk !== 'over', true);
  assert.throws(() => crowd.swapRooms('t01', 't23'), /не одновременно/);
});

test('залы: отметка «я в зале» и отмена', () => {
  const before = crowd.occupancy('t08').checkins;
  crowd.checkin('d05', 't08');
  assert.equal(crowd.occupancy('t08').checkins, before + 1);
  assert.equal(crowd.myCheckin('d05'), 't08');
  crowd.checkin('d05', 't09'); // одна активная отметка на участника
  assert.equal(crowd.occupancy('t08').checkins, before);
  crowd.checkout('d05');
  assert.equal(crowd.myCheckin('d05'), null);
});

// ---------- календарь ----------
test('календарь: корректный iCalendar с напоминанием', () => {
  const ics = buildIcs(['t01', 't02'], { attendeeId: 'd01' });
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 2);
  assert.match(ics, new RegExp(`DTSTART:${today.replace(/-/g, '')}T100000`));
  assert.match(ics, /TRIGGER:-PT5M/);
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `строка длиннее 75 октетов: ${line}`);
  assert.equal(fold('A'.repeat(80)).split('\r\n ')[0].length, 75);
});

// ---------- субтитры и «я опоздал» ----------
test('субтитры: финальные фразы копятся в расшифровку', () => {
  const before = db.get('SELECT transcript FROM talks WHERE id = ?', 't09').transcript || '';
  live.pushCaption('t09', 'сначала поговорим о датасетах', false);
  assert.equal(live.captionState('t09').interim, 'сначала поговорим о датасетах');
  live.pushCaption('t09', 'сначала поговорим о датасетах для дообучения', true);
  const st = live.captionState('t09');
  assert.equal(st.active, true);
  assert.equal(st.interim, '');
  const after = db.get('SELECT transcript FROM talks WHERE id = ?', 't09').transcript;
  assert.equal(after, `${before}${before ? ' ' : ''}Сначала поговорим о датасетах для дообучения.`);
  live.stopCaptions('t09');
  assert.equal(live.captionState('t09').active, false);
});

test('«я опоздал»: пересказ по расшифровке идущего доклада', async () => {
  const r = await live.catchUp('t08');
  assert.equal(r.engine, 'offline');
  assert.ok(r.points.length >= 2);
  const short = await live.catchUp('t12');
  assert.match(short.text, /слишком короткая/);
});

// ---------- активность и выгрузки ----------
test('активность: 15-минутные интервалы и распределение оценок', () => {
  const a = insights.activity();
  assert.equal(a.buckets[0].t, '09:30');
  assert.ok(a.buckets.every((b, i) => i === 0 || b.t > a.buckets[i - 1].t));
  const totalQ = a.buckets.reduce((s, b) => s + b.questions, 0);
  assert.equal(totalQ, db.get('SELECT COUNT(*) c FROM questions').c);
  assert.equal(a.ratings.reduce((s, n) => s + n, 0), db.get('SELECT COUNT(*) c FROM feedback').c);
});

test('выгрузки CSV для Excel', () => {
  const q = insights.exportCsv('questions');
  assert.ok(q.startsWith('﻿'));
  assert.match(q.split('\r\n')[0], /^﻿id;доклад;время/);
  const p = insights.exportCsv('polls');
  assert.match(p, /Доверили бы вы ИИ первичное чтение снимков\?;Да, но с проверкой врача;11/);
  assert.throws(() => insights.exportCsv('passwords'), /Неизвестная/);
});
