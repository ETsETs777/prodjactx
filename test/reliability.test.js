import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eventmind-reliability-'));
process.env.DB_PATH = path.join(temp, 'test.db');
process.env.AI_PROVIDER = 'offline';
const { seedDemo } = await import('../server/seed/seed.js');
const storage = await import('../server/db.js');
const polls = await import('../server/modules/polls.js');
const calendar = await import('../server/modules/calendar.js');
const importer = await import('../server/modules/importer.js');
const insights = await import('../server/modules/insights.js');
beforeEach(() => seedDemo({ reset: true }));
after(() => {
  storage.db.close();
  const resolved = path.resolve(temp);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('eventmind-reliability-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});

test('poll choices reject fractions and implicit zero values without writing votes', () => {
  const poll = polls.createPoll({ talkId: 't12', question: 'Какой вариант выбрать?', options: ['Первый', 'Второй'], status: 'open' });
  for (const choice of [null, false, true, '', ' ', [], [0], {}, .5, '0.5', NaN, Infinity]) {
    assert.throws(() => polls.votePoll(poll.id, 'd01', { choice }), /Выберите/);
  }
  assert.equal(polls.publicPoll(poll, 'd01').total, 0);
  assert.deepEqual(polls.votePoll(poll.id, 'd01', { choice: '1' }).counts, [0, 1]);
});

test('poll creation validates shape, unique labels and status before saving', () => {
  const input = { talkId: 't12', question: 'Какой вариант выбрать?', options: ['Да', 'Нет'] };
  const before = storage.get('SELECT COUNT(*) count FROM polls').count;
  for (const options of [null, 'Да,Нет', {}, ['Да', ' ДА '], ['x'.repeat(80) + '1', 'x'.repeat(80) + '2']]) {
    assert.throws(() => polls.createPoll({ ...input, options }), /массивом|отличаться/);
  }
  assert.throws(() => polls.createPoll({ ...input, status: 'invalid' }), /статус/);
  assert.equal(storage.get('SELECT COUNT(*) count FROM polls').count, before);
  const closed = polls.createPoll({ ...input, status: 'closed' });
  assert.equal(closed.status, 'closed');
});

test('calendar does not export duplicate event identifiers', () => {
  const text = calendar.buildIcs(['t01', 't01', 'missing']);
  assert.equal(text.split('\r\n').filter((line) => line === 'BEGIN:VEVENT').length, 1);
});

test('calendar escapes carriage returns in text and attendee identifiers', () => {
  storage.run('UPDATE talks SET title = ? WHERE id = ?', 'Title\rBEGIN:VEVENT', 't01');
  const text = calendar.buildIcs(['t01'], { attendeeId: 'guest\r\nBEGIN:VEVENT' });
  const unfolded = text.replace(/\r\n /g, '');
  const lines = unfolded.split('\r\n');
  assert.equal(lines.filter((line) => line === 'BEGIN:VEVENT').length, 1);
  assert.ok(lines.every((line) => !line.includes('\r') && !line.includes('\n')));
  assert.ok(lines.includes('SUMMARY:Title\\nBEGIN:VEVENT'));
  assert.ok(lines.includes('UID:t01-guest\\nBEGIN:VEVENT@eventmind'));
});

test('schedule import keeps distinct rooms when their slugs collide', () => {
  const names = ['Main Hall', 'Main-Hall', 'MAIN HALL', 'x'.repeat(45) + 'a', 'x'.repeat(45) + 'b'];
  const day = { date: '2026-11-27', rooms: Object.fromEntries(names.map((name, index) =>
    [name, [{ id: index, title: `Talk ${index}`, start: '10:00', duration: '0:30' }]])) };
  const nextDay = { date: '2026-11-28', rooms: { 'Main Hall': [{ id: 20, title: 'Next day', start: '10:00', duration: '0:30' }] } };
  const source = { schedule: { conference: { title: 'Test', rooms: names.map((name) => ({ name })), days: [day, nextDay] } } };
  const parsed = importer.fromFrab(source);
  assert.equal(new Set(parsed.rooms.map((room) => room.id)).size, names.length);
  assert.ok(parsed.rooms.every((room) => room.id.length <= 40));
  assert.equal(parsed.talks[0].room_id, parsed.talks.at(-1).room_id);
  assert.deepEqual(importer.importProgram(source), { rooms: 5, talks: 6 });
  assert.equal(storage.getRooms().length, 5);
  assert.ok(storage.getTalks().every((talk) => storage.getRooms().some((room) => room.id === talk.room_id)));
});

test('CSV keeps formula-looking user text in one escaped text field', () => {
  const row = storage.run('INSERT INTO questions(talk_id, author, text) VALUES (?, ?, ?)', 't01', 'Author', 'Question');
  for (const [text, escaped] of [
    ['=1+2";=1+2', '"\t=1+2"";=1+2"'],
    [' @SUM(1)', '"\t @SUM(1)"'],
    ['＋1', '"\t＋1"'],
    ['\t=1', '"\t\t=1"'],
  ]) {
    storage.run('UPDATE questions SET text = ? WHERE id = ?', text, row.lastInsertRowid);
    assert.ok(insights.exportCsv('questions').includes(`;${escaped};`), text);
  }
});

test('CSV preserves real negative numbers as numeric cells', () => {
  storage.run('UPDATE feedback SET sentiment = -0.5');
  const csv = insights.exportCsv('feedback');
  assert.ok(csv.includes(';-0.5;'));
  assert.ok(!csv.includes('"\t-0.5"'));
});
