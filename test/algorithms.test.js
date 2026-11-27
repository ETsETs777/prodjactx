// Юнит-тесты NLP и алгоритмов (без БД и сети).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `eventmind-algo-${process.pid}.db`);
process.env.AI_PROVIDER = 'offline';

const { terms, stem, trigrams, jaccard } = await import('../server/ai/text.js');
const { TfIdfIndex, cosine } = await import('../server/ai/vectors.js');
const { scheduleBest } = await import('../server/modules/agenda.js');
const { personalizedPageRank } = await import('../server/modules/matching.js');
const { quickModerate } = await import('../server/modules/qa.js');
const { extractiveSummary, sentiment } = await import('../server/modules/insights.js');
const { fromFrab } = await import('../server/modules/importer.js');

test('стеммер сводит словоформы к одной основе', () => {
  assert.equal(stem('агентов'), stem('агенты'));
  assert.equal(stem('безопасности'), stem('безопасность'));
  assert.equal(stem('галлюцинации'), stem('галлюцинаций'));
});

test('синонимы предметной области канонизируются', () => {
  assert.deepEqual(terms('ИИ-агенты и языковые модели'), ['ai', 'agent', 'llm']);
  assert.ok(terms('Искусственный интеллект в медицине').includes('ai'));
  assert.ok(terms('нейросети').includes('neural'));
  assert.ok(terms('оцениваете качество').includes('eval'));
});

test('стоп-слова и общие слова отбрасываются', () => {
  assert.deepEqual(terms('Как вы думаете, что это такое?'), []);
});

test('TF-IDF поиск находит релевантный документ', () => {
  const idx = new TfIdfIndex();
  idx.add('a', 'RAG и гибридный поиск по документам');
  idx.add('b', 'Голосовые ассистенты и синтез речи');
  idx.add('c', 'Безопасность LLM: prompt injection');
  const [top] = idx.search('как устроен поиск в RAG');
  assert.equal(top.id, 'a');
  assert.ok(cosine(idx.vectorOf('a'), idx.vectorOf('a')) > 0.99);
});

test('триграммы устойчивы к опечаткам', () => {
  assert.ok(jaccard(trigrams('Лебедева'), trigrams('Лебедевой')) > 0.5);
});

test('weighted interval scheduling: без пересечений и с максимальным весом', () => {
  const items = [
    { id: 1, start: '10:00', end: '11:00', weight: 3 },
    { id: 2, start: '10:30', end: '11:30', weight: 5 },
    { id: 3, start: '11:00', end: '12:00', weight: 3 },
    { id: 4, start: '11:30', end: '12:30', weight: 1 },
  ];
  const plan = scheduleBest(items);
  for (let i = 1; i < plan.length; i++) assert.ok(plan[i - 1].end <= plan[i].start, 'интервалы пересекаются');
  const total = plan.reduce((s, x) => s + x.weight, 0);
  assert.equal(total, 6); // 1+3 = 6 лучше, чем 2+4 = 6? — оба по 6; главное — оптимум
  assert.ok(plan.length >= 2);
});

test('personalized PageRank ранжирует ближних соседей выше дальних', () => {
  const edges = new Map();
  const link = (a, b, w = 1) => {
    if (!edges.has(a)) edges.set(a, new Map());
    if (!edges.has(b)) edges.set(b, new Map());
    edges.get(a).set(b, w);
    edges.get(b).set(a, w);
  };
  link('a:1', 't:rag');
  link('a:2', 't:rag');
  link('a:2', 't:voice');
  link('a:3', 't:voice');
  const r = personalizedPageRank(edges, 'a:1');
  assert.ok((r.get('a:2') || 0) > (r.get('a:3') || 0));
});

test('быстрая модерация: грубость, спам и ложные срабатывания', () => {
  assert.equal(quickModerate('Это тупой доклад').label, 'toxic');
  assert.equal(quickModerate('Купите курс https://spam.example').label, 'spam');
  assert.equal(quickModerate('Как банк употребляет LLM в антифроде?').label, 'ok');
  assert.equal(quickModerate('Как ускорить подписание договоров с ИИ?').label, 'ok');
  assert.equal(quickModerate('Ставка на open source оправдана?').label, 'ok');
});

test('экстрактивный конспект выбирает центральные предложения', () => {
  const text =
    'RAG-системы помогают искать по документам компании. Качество RAG зависит от чанкинга и реранкинга. Мы измерили качество RAG на eval-наборе. Погода в тот день была хорошей и солнечной. Реранкинг дал самый большой прирост качества RAG.';
  const s = extractiveSummary(text, 3);
  assert.ok(s.tldr.length > 0);
  assert.ok(![s.tldr, ...s.key_points].some((x) => x.includes('Погода')), 'нерелевантное предложение не должно попасть в конспект');
});

test('тональность учитывает оценку и слова', () => {
  assert.ok(sentiment('Отличный и полезный доклад', 5) > 0.5);
  assert.ok(sentiment('Скучно, одна вода', 2) < 0);
});

test('импорт schedule.json формата pretalx/frab', () => {
  const frab = {
    schedule: {
      conference: {
        title: 'Test Conf',
        acronym: 'tc',
        start: '2025-03-01',
        rooms: [{ name: 'Hall A' }],
        days: [
          {
            date: '2025-03-01',
            rooms: {
              'Hall A': [
                { id: 7, date: '2025-03-01T10:00:00+01:00', start: '10:00', duration: '00:45', title: 'Keynote: Future', type: 'Talk', track: 'Main', abstract: '<p>Hello</p>', persons: [{ public_name: 'Ada' }] },
                { id: 8, date: '2025-03-01T11:00:00+01:00', start: '11:00', duration: '01:30', title: 'Hands-on workshop', type: 'Workshop', persons: [] },
              ],
            },
          },
        ],
      },
    },
  };
  const data = fromFrab(frab);
  assert.equal(data.talks.length, 2);
  assert.equal(data.talks[0].end, '2025-03-01T10:45');
  assert.equal(data.talks[0].kind, 'keynote');
  assert.equal(data.talks[0].abstract, 'Hello');
  assert.equal(data.talks[1].kind, 'workshop');
  assert.equal(data.talks[1].end, '2025-03-01T12:30');
  assert.equal(data.talks[0].speakers[0].name, 'Ada');
});
