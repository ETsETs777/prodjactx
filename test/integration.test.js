// Интеграционные тесты офлайн-движка на демо-данных.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const dbPath = path.join(os.tmpdir(), `eventmind-int-${process.pid}.db`);
for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
process.env.DB_PATH = dbPath;
process.env.AI_PROVIDER = 'offline';

const { seedDemo } = await import('../server/seed/seed.js');
const { setDemoTime } = await import('../server/clock.js');
const { offlineAnswer } = await import('../server/modules/concierge.js');
const qa = await import('../server/modules/qa.js');
const { buildAgenda } = await import('../server/modules/agenda.js');
const matching = await import('../server/modules/matching.js');
const { stats, report } = await import('../server/modules/insights.js');
const db = await import('../server/db.js');
const { toLocalString } = await import('../server/clock.js');

const today = toLocalString(new Date()).slice(0, 10);

before(() => {
  seedDemo({ reset: true });
  setDemoTime(`${today}T12:50`);
});

test('ассистент: пароль от Wi-Fi из FAQ', () => {
  assert.match(offlineAnswer('Какой пароль от вайфая?').text, /frontier2026/);
});

test('ассистент: что идёт сейчас — доклады, идущие в 12:50', () => {
  const r = offlineAnswer('Что сейчас идёт?');
  assert.deepEqual(new Set(r.refs), new Set(['t08', 't09', 't10']));
});

test('ассистент: поиск спикера по фамилии', () => {
  const r = offlineAnswer('Когда выступает Лебедева?');
  assert.ok(r.refs.includes('t07'));
});

test('ассистент: тематический запрос', () => {
  const r = offlineAnswer('Есть что-нибудь про инвестиции в стартапы?');
  assert.ok(r.refs.includes('t15'));
});

test('Q&A: офлайн-модерация и дубликаты в демо-данных', () => {
  const qs = db.all('SELECT * FROM questions');
  const byText = (s) => qs.find((q) => q.text.startsWith(s));
  assert.equal(byText('Доклад отстой').status, 'pending');
  assert.equal(byText('Купите курс').ai_label, 'spam');
  assert.equal(byText('Как защитить бюджет').duplicate_of, byText('Как вы ограничиваете бюджет').id);
});

test('Q&A: новый вопрос, похожие вопросы и голосование', async () => {
  const similar = qa.findSimilar('t08', 'Кто будет отвечать, если ИИ пропустит патологию?');
  assert.ok(similar.length > 0);
  const q = await qa.submitQuestion({ talkId: 't08', text: 'Как вы проверяете модели на данных разных клиник?', attendeeId: 'd01', author: 'Алексей' });
  assert.equal(q.status, 'visible');
  const v1 = qa.vote(q.id, 'd02');
  assert.deepEqual(v1, { voted: true, votes: 1 });
  const v2 = qa.vote(q.id, 'd02');
  assert.deepEqual(v2, { voted: false, votes: 0 });
  await assert.rejects(qa.submitQuestion({ talkId: 't08', text: 'ок' }), /короткий/);
});

test('Q&A: дайджест объединяет дубликаты в одну тему', async () => {
  const d = await qa.digest('t01', { force: true });
  const ids = db.all("SELECT id, text FROM questions WHERE talk_id = 't01'");
  const a = ids.find((q) => q.text.startsWith('Как вы ограничиваете')).id;
  const b = ids.find((q) => q.text.startsWith('Как защитить бюджет')).id;
  assert.ok(d.themes.some((t) => t.question_ids.includes(a) && t.question_ids.includes(b)));
  assert.ok(!d.themes.some((t) => t.question_ids.some((id) => db.getQuestion(id).status === 'pending')));
});

test('программа: без пересечений, с объяснениями', async () => {
  const plan = await buildAgenda({ interests: 'RAG, агенты, безопасность LLM', includePast: true });
  assert.ok(plan.items.length >= 4);
  for (let i = 1; i < plan.items.length; i++) assert.ok(plan.items[i - 1].end <= plan.items[i].start);
  const ids = plan.items.map((x) => x.id);
  assert.ok(ids.includes('t02') && ids.includes('t07'));
  assert.ok(plan.items.every((x) => x.reason));
});

test('нетворкинг: основателю предлагают инвестора, врачу — медтех', () => {
  const founder = matching.findMatches('d02', { limit: 3 }).map((m) => m.attendee.id);
  assert.ok(founder.includes('d03'), `ожидали инвестора d03 в ${founder}`);
  const doctor = matching.findMatches('d08', { limit: 2 }).map((m) => m.attendee.id);
  assert.ok(doctor.includes('d07'));
});

test('нетворкинг: взаимный запрос встречи превращается в мэтч', async () => {
  const first = matching.requestMeeting('d05', 'd21', 'Привет!');
  assert.equal(first.status, 'pending');
  const second = matching.requestMeeting('d21', 'd05');
  assert.equal(second.status, 'accepted');
  assert.equal(second.mutual, true);
  const ice = await matching.icebreaker('d05', 'd21');
  assert.ok(ice.icebreaker.length > 20);
});

test('аналитика и офлайн-отчёт', async () => {
  const s = stats();
  assert.equal(s.totals.attendees, 24);
  assert.ok(s.totals.avgRating > 3);
  const r = await report();
  assert.match(r.text, /# Итоги/);
  assert.match(r.text, /RAG, который не врёт/);
});
