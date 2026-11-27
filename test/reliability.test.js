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
