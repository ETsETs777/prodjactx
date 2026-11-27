// Проверка интеграции с Claude без ключа: локальный мок Messages API.
// Проверяем форму запросов (модель, бета-фолбэк, effort, structured outputs, кэш системного промпта),
// разбор потокового ответа и безопасную деградацию при отказе модели и ошибке авторизации.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const requests = [];
let mode = 'ok';

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = JSON.parse(body || '{}');
    requests.push({ url: req.url, headers: req.headers, body: json });
    if (mode === 'unauthorized') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    }
    const lastUser = JSON.stringify(json.messages?.at(-1)?.content ?? '');
    const refuse = lastUser.includes('REFUSE');
    if (json.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 80 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      for (const piece of ['Сейчас в главном зале ', '[[talk:t08]]', ' — до 13:20.']) send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
      send('message_stop', {});
      return res.end();
    }
    const props = Object.keys(json.output_config?.format?.schema?.properties || {});
    let text = 'Обед в 13:20 🍽';
    if (props.includes('polls')) {
      text = JSON.stringify({ polls: [{ question: 'Где вы храните медицинские данные?', kind: 'choice', options: ['В облаке', 'On-premise', 'Гибрид'] }, { question: 'Одним словом про ИИ в клинике', kind: 'words', options: [] }] });
    } else if (props.includes('points')) {
      text = JSON.stringify({ text: 'Спикер рассказал о мультицентровой валидации.', points: ['Пилот в одной клинике мало что доказывает', 'Регистрация занимает 9–18 месяцев'] });
    } else if (json.output_config?.format) {
      text = JSON.stringify({ label: 'ok', reason: 'нормальный вопрос' });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: json.model,
        content: refuse ? [] : [{ type: 'text', text }],
        stop_reason: refuse ? 'refusal' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 50, output_tokens: 10 },
      }),
    );
  });
});

let llm, z, concierge;

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dbPath = path.join(os.tmpdir(), `eventmind-claude-${process.pid}.db`);
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
  Object.assign(process.env, {
    DB_PATH: dbPath,
    AI_PROVIDER: 'claude',
    ANTHROPIC_API_KEY: 'test-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  });
  const { seedDemo } = await import('../server/seed/seed.js');
  seedDemo({ reset: true });
  ({ llm } = await import('../server/ai/llm.js'));
  ({ z } = await import('zod'));
  concierge = await import('../server/modules/concierge.js');
});

after(() => server.close());

test('текстовый запрос: модель, effort, серверный фолбэк, кэш системного промпта', async () => {
  const out = await llm.text({ task: 't', system: 'Ты редактор', prompt: 'Перепиши', effort: 'low', maxTokens: 500 });
  assert.equal(out, 'Обед в 13:20 🍽');
  const { body, headers, url } = requests.at(-1);
  assert.match(url, /^\/v1\/messages/);
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.fallbacks, 'default');
  assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.deepEqual(body.output_config, { effort: 'low' });
  assert.equal(body.system[0].cache_control.type, 'ephemeral');
  assert.equal(body.thinking, undefined, 'на Opus 5.5 thinking не передаём — он всегда адаптивный');
  assert.equal(body.temperature, undefined);
});

test('structured outputs: json_schema и разбор parsed_output', async () => {
  const schema = z.object({ label: z.enum(['ok', 'spam']), reason: z.string() });
  const out = await llm.json({ task: 'j', system: 'Модератор', prompt: 'Вопрос', schema });
  assert.deepEqual(out, { label: 'ok', reason: 'нормальный вопрос' });
  const { body } = requests.at(-1);
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.output_config.format.schema.additionalProperties, false);
});

test('отказ модели (refusal) → null, вызывающий код уходит в офлайн', async () => {
  const out = await llm.text({ task: 'r', system: 's', prompt: 'REFUSE this' });
  assert.equal(out, null);
  assert.ok(llm.status().refusals >= 1);
});

test('консьерж: потоковый ответ Claude со ссылками на доклады и контекстом мероприятия', async () => {
  const deltas = [];
  const r = await concierge.answer({ message: 'Что сейчас в главном зале?', history: [{ role: 'assistant', content: 'привет' }] }, (t) => deltas.push(t));
  assert.equal(r.engine, 'claude');
  assert.deepEqual(r.refs, ['t08']);
  assert.equal(deltas.join(''), r.text);
  const { body } = requests.at(-1);
  assert.equal(body.stream, true);
  assert.equal(body.messages[0].role, 'user', 'история не должна начинаться с ответа ассистента');
  assert.match(body.system[1].text, /Программа \(id в квадратных скобках\)/);
  assert.equal(body.system[1].cache_control.type, 'ephemeral');
  assert.match(body.messages.at(-1).content, /Живая сводка по залам/);
});

test('опросы и «я опоздал» через Claude: structured outputs по своим схемам', async () => {
  const { suggestPolls } = await import('../server/modules/polls.js');
  const s = await suggestPolls('t08');
  assert.equal(s[0].engine, 'claude');
  assert.deepEqual(s[0].options, ['В облаке', 'On-premise', 'Гибрид']);
  assert.deepEqual(s[1].options, [], 'у опроса «одним словом» нет вариантов');
  const { body } = requests.at(-1);
  assert.ok(body.output_config.format.schema.properties.polls);

  const { catchUp } = await import('../server/modules/live.js');
  const r = await catchUp('t08');
  assert.equal(r.engine, 'claude');
  assert.equal(r.points.length, 2);
  assert.match(requests.at(-1).body.messages[0].content, /Расшифровка на текущий момент/);
});

test('ошибка авторизации → Claude отключается, ответы идут из офлайн-движка', async () => {
  mode = 'unauthorized';
  const out = await llm.text({ task: 'a', system: 's', prompt: 'p' });
  assert.equal(out, null);
  assert.equal(llm.enabled, false);
  const r = await concierge.answer({ message: 'Какой пароль от Wi-Fi?' });
  assert.equal(r.engine, 'offline');
  assert.match(r.text, /frontier2026/);
});
