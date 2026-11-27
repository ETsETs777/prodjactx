// Live Q&A с AI-модерацией (идея: Claper/QuoVote + кластеризация вопросов как в mendableai/QA_clustering).
// — мгновенная офлайн-проверка: токсичность, спам, дубликаты (TF-IDF + триграммы);
// — асинхронная проверка Claude: метка, причина, тема, дубликат с учётом смысла;
// — дайджест для модератора: темы, объединённые формулировки, порядок озвучивания.
import { z } from 'zod';
import { TfIdfIndex, textSimilarity } from '../ai/vectors.js';
import { surfaceMap, truncate, isDomainTerm } from '../ai/text.js';
import { llm } from '../ai/llm.js';
import { all, get, run, getQuestions, getQuestion, getTalk, getMeta, cacheGet, cacheSet } from '../db.js';
import { publish } from '../bus.js';
import { talkText, knowledge } from './knowledge.js';
import { now } from '../clock.js';

// Корни проверяются только с начала слова (\b в JS не работает с кириллицей)
const WORD_START = '(?<![а-яёa-z])';
const TOXIC = new RegExp(
  `${WORD_START}(хуй|хуе|хуя|пизд|бля|ебан|ёбан|ебал|ебат|ёб|сука|суки|мудак|долбо|идиот|дебил|кретин|тупой|тупая|тупые|урод|заткни|отстой|fuck|shit|idiot|stupid|moron)`,
  'i',
);
const SPAM = new RegExp(
  `(https?://|www\\.|t\\.me/|${WORD_START}промокод|${WORD_START}казино|${WORD_START}подпишитесь|${WORD_START}подписывайтесь|${WORD_START}купите?(?![а-яё])|пишите в лс|crypto ?bot|крипто ?бот)`,
  'i',
);

export const DUPLICATE_THRESHOLD = 0.45;

// Индекс вопросов доклада; вся программа служит «фоном» для честного IDF
function talkIndex(talkId) {
  const idx = new TfIdfIndex();
  for (const t of knowledge().talks) idx.add(`talk:${t.id}`, talkText(t));
  for (const q of all('SELECT id, text FROM questions WHERE talk_id = ?', talkId)) idx.add(`q${q.id}`, q.text);
  return idx.build();
}

/** Лучшие термины вектора с приоритетом доменных (RAG, агенты, безопасность…). */
function topicTerms(vec, n = 1) {
  return [...vec.entries()]
    .map(([t, w]) => [t, w * (isDomainTerm(t) ? 1.6 : 1) * (t.length < 4 ? 0.7 : 1)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([t]) => t);
}

/** Мгновенная офлайн-модерация. */
export function quickModerate(text) {
  const t = text.trim();
  if (TOXIC.test(t)) return { label: 'toxic', reason: 'Обнаружена грубая или оскорбительная лексика' };
  if (SPAM.test(t)) return { label: 'spam', reason: 'Похоже на рекламу или ссылку' };
  if (/(.)\1{6,}/.test(t)) return { label: 'spam', reason: 'Повторяющиеся символы' };
  const letters = t.replace(/[^a-zа-яё]/gi, '');
  if (letters.length > 15 && letters.replace(/[^A-ZА-ЯЁ]/g, '').length / letters.length > 0.7) {
    return { label: 'ok', reason: 'Много заглавных букв' };
  }
  return { label: 'ok', reason: '' };
}

/** Похожие вопросы — для подсказки «за этот уже можно проголосовать». */
export function findSimilar(talkId, text, { limit = 3, excludeId } = {}) {
  if (!text || text.trim().length < 6) return [];
  const idx = talkIndex(talkId);
  return all("SELECT * FROM questions WHERE talk_id = ? AND status IN ('visible', 'answered')", talkId)
    .filter((q) => q.id !== excludeId)
    .map((q) => ({ ...q, similarity: +textSimilarity(idx, text, q.text).toFixed(3) }))
    .filter((q) => q.similarity >= 0.3)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
}

export const publicQuestion = (q, attendeeId) => ({
  id: q.id,
  talk_id: q.talk_id,
  author: q.author || 'Аноним',
  text: q.text,
  status: q.status,
  votes: q.votes,
  pinned: Boolean(q.pinned),
  topic: q.topic,
  duplicate_of: q.duplicate_of,
  created_at: q.created_at,
  mine: Boolean(attendeeId && q.attendee_id === attendeeId),
  voted: attendeeId ? Boolean(get('SELECT 1 FROM votes WHERE question_id = ? AND attendee_id = ?', q.id, attendeeId)) : false,
});

export function listPublic(talkId, attendeeId) {
  return getQuestions(talkId)
    .filter((q) => q.status === 'visible' || q.status === 'answered' || (attendeeId && q.attendee_id === attendeeId))
    .map((q) => publicQuestion(q, attendeeId));
}

export async function submitQuestion({ talkId, text, attendeeId, author }) {
  text = String(text || '').trim().replace(/\s+/g, ' ');
  if (text.length < 5) throw new Error('Вопрос слишком короткий');
  if (text.length > 500) throw new Error('Вопрос слишком длинный (до 500 символов)');
  if (!getTalk(talkId)) throw new Error('Доклад не найден');
  if (attendeeId) {
    const recent = get("SELECT COUNT(*) c FROM questions WHERE attendee_id = ? AND created_at > datetime('now', '-1 minute')", attendeeId);
    if (recent.c >= 3) throw new Error('Не так быстро: не более 3 вопросов в минуту');
  }

  const mod = quickModerate(text);
  const similar = findSimilar(talkId, text, { limit: 1 });
  const dup = similar[0] && similar[0].similarity >= DUPLICATE_THRESHOLD ? similar[0] : null;
  const premoderation = getMeta('qa', { premoderation: false }).premoderation;
  const label = mod.label !== 'ok' ? mod.label : dup ? 'duplicate' : 'ok';
  const status = label === 'toxic' || label === 'spam' || premoderation ? 'pending' : 'visible';

  const info = run(
    'INSERT INTO questions(talk_id, attendee_id, author, text, status, ai_label, ai_reason, duplicate_of, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    talkId,
    attendeeId || null,
    (author || '').slice(0, 60),
    text,
    status,
    label,
    dup ? `Похож на вопрос #${dup.id} (${Math.round(dup.similarity * 100)}%)` : mod.reason,
    dup ? dup.id : null,
    now(),
  );
  const id = Number(info.lastInsertRowid);
  topicFor(id);
  const q = getQuestion(id);
  broadcast(q);

  // Глубокая проверка Claude — асинхронно, чтобы не задерживать участника
  if (llm.enabled) deepModerate(id).catch((e) => console.warn('[qa] deepModerate', e.message));
  return publicQuestion(q, attendeeId);
}

export function topicFor(id) {
  const q = getQuestion(id);
  const idx = talkIndex(q.talk_id);
  const [best] = topicTerms(idx.vectorOf(`q${id}`));
  if (best) run('UPDATE questions SET topic = ? WHERE id = ?', surfaceMap(q.text).get(best) || best, id);
}

async function deepModerate(id) {
  const q = getQuestion(id);
  const talk = getTalk(q.talk_id);
  const others = findSimilar(q.talk_id, q.text, { limit: 5, excludeId: id });
  const schema = z.object({
    label: z.enum(['ok', 'duplicate', 'offtopic', 'toxic', 'spam']),
    reason: z.string().describe('Короткое пояснение для модератора, до 15 слов'),
    duplicate_of: z.number().int().describe('id вопроса-оригинала, если label=duplicate, иначе -1'),
    topic: z.string().describe('Тема вопроса в 1–3 словах'),
  });
  const out = await llm.json({
    task: 'moderation',
    system: `Ты — модератор вопросов из зала на конференции. Оцени вопрос участника к докладу.
- ok — нормальный вопрос (даже критический или неудобный спикеру — это ок).
- duplicate — по смыслу повторяет один из уже заданных вопросов (укажи id).
- offtopic — явно не относится к докладу и мероприятию.
- toxic — оскорбления, травля, грубость.
- spam — реклама, ссылки, бессмыслица.
Будь лоялен: при сомнении выбирай ok.`,
    prompt: `Доклад: «${talk.title}». ${truncate(talk.abstract, 500)}

Уже заданные похожие вопросы:
${others.map((o) => `#${o.id}: ${o.text}`).join('\n') || '— нет'}

Новый вопрос #${id}: ${q.text}`,
    schema,
    effort: 'low',
    maxTokens: 1500,
  });
  if (!out) return;
  const fresh = getQuestion(id);
  if (!fresh) return;
  const dupOk = out.label === 'duplicate' && others.some((o) => o.id === out.duplicate_of);
  const label = out.label === 'duplicate' && !dupOk ? 'ok' : out.label;
  let status = fresh.status;
  // Модератор-человек важнее: меняем статус, только если он ещё не трогал вопрос
  if (fresh.status === 'visible' && (label === 'toxic' || label === 'spam')) status = 'pending';
  if (fresh.status === 'pending' && fresh.ai_label !== 'ok' && label === 'ok' && !getMeta('qa', {}).premoderation) status = 'visible';
  run(
    "UPDATE questions SET ai_label = ?, ai_reason = ?, duplicate_of = ?, topic = ?, status = ?, ai_engine = 'claude' WHERE id = ?",
    label,
    out.reason,
    dupOk ? out.duplicate_of : null,
    out.topic,
    status,
    id,
  );
  broadcast(getQuestion(id));
}

function broadcast(q) {
  publish('question', { talkId: q.talk_id, id: q.id, status: q.status, question: publicQuestion(q) });
}

export function vote(questionId, attendeeId) {
  const q = getQuestion(questionId);
  if (!q) throw new Error('Вопрос не найден');
  if (!attendeeId) throw new Error('Нужен профиль участника');
  const existing = get('SELECT 1 FROM votes WHERE question_id = ? AND attendee_id = ?', questionId, attendeeId);
  if (existing) run('DELETE FROM votes WHERE question_id = ? AND attendee_id = ?', questionId, attendeeId);
  else run('INSERT INTO votes(question_id, attendee_id) VALUES (?, ?)', questionId, attendeeId);
  run('UPDATE questions SET votes = (SELECT COUNT(*) FROM votes WHERE question_id = ?) WHERE id = ?', questionId, questionId);
  const updated = getQuestion(questionId);
  broadcast(updated);
  return { voted: !existing, votes: updated.votes };
}

export function moderate(questionId, { status, pinned }) {
  const q = getQuestion(questionId);
  if (!q) throw new Error('Вопрос не найден');
  if (status) {
    if (!['visible', 'pending', 'hidden', 'answered'].includes(status)) throw new Error('Неизвестный статус');
    run('UPDATE questions SET status = ? WHERE id = ?', status, questionId);
  }
  if (pinned !== undefined) {
    if (pinned) run('UPDATE questions SET pinned = 0 WHERE talk_id = ?', q.talk_id);
    run('UPDATE questions SET pinned = ? WHERE id = ?', pinned ? 1 : 0, questionId);
  }
  const updated = getQuestion(questionId);
  broadcast(updated);
  return updated;
}

/** Жадная кластеризация вопросов по смыслу (лидеры — самые популярные). */
export function clusterQuestions(questions, talkId, threshold = 0.24) {
  const idx = talkIndex(talkId);
  const clusters = [];
  const sorted = [...questions].sort((a, b) => b.votes - a.votes || a.id - b.id);
  for (const q of sorted) {
    // Явный дубликат сразу попадает в кластер оригинала
    let best = q.duplicate_of ? clusters.find((c) => c.items.some((x) => x.id === q.duplicate_of)) : null;
    let bestSim = threshold;
    if (!best) {
      for (const c of clusters) {
        const sim = Math.max(...c.items.map((x) => textSimilarity(idx, q.text, x.text)));
        if (sim > bestSim) {
          best = c;
          bestSim = sim;
        }
      }
    }
    if (best) best.items.push(q);
    else clusters.push({ items: [q] });
  }
  return clusters.map((c) => {
    const text = c.items.map((x) => x.text).join(' ');
    const top = topicTerms(idx.vector(text), 2);
    const surface = surfaceMap(text);
    return {
      title: top.map((t) => surface.get(t) || t).join(', ') || 'Разное',
      votes: c.items.reduce((s, x) => s + x.votes, 0),
      question_ids: c.items.map((x) => x.id),
      merged_question: c.items[0].text,
      summary: c.items.length > 1 ? `${c.items.length} похожих вопроса — можно задать одним` : '',
    };
  }).sort((a, b) => b.votes - a.votes || b.question_ids.length - a.question_ids.length);
}

export async function digest(talkId, { force = false } = {}) {
  const talk = getTalk(talkId);
  if (!talk) throw new Error('Доклад не найден');
  const questions = getQuestions(talkId).filter((q) => q.status === 'visible');
  if (!questions.length) return { themes: [], opening: 'Вопросов пока нет.', engine: 'offline', count: 0 };
  const key = `digest:${talkId}:${questions.map((q) => `${q.id}.${q.votes}`).join(',')}`;
  if (!force) {
    const cached = cacheGet(key);
    if (cached) return cached;
  }

  let result = null;
  if (llm.enabled) {
    const schema = z.object({
      opening: z.string().describe('Фраза модератора для перехода к вопросам, 1 предложение'),
      themes: z.array(
        z.object({
          title: z.string().describe('Тема, 2–4 слова'),
          merged_question: z.string().describe('Одна чёткая формулировка, объединяющая вопросы темы — для озвучивания спикеру'),
          question_ids: z.array(z.number().int()),
          summary: z.string().describe('Что волнует зал в этой теме, 1 предложение'),
        }),
      ).describe('Темы в рекомендуемом порядке озвучивания: самые популярные и важные — первыми'),
    });
    const out = await llm.json({
      task: 'digest',
      system: 'Ты помогаешь модератору секции вопросов на конференции: группируешь вопросы зала по темам и формулируешь их кратко и нейтрально.',
      prompt: `Доклад: «${talk.title}»\n\nВопросы (id · голоса · текст):\n${questions.map((q) => `${q.id} · ${q.votes} · ${q.text}`).join('\n')}\n\nСгруппируй все вопросы по темам (каждый id ровно в одной теме).`,
      schema,
      effort: 'medium',
      maxTokens: 6000,
    });
    if (out?.themes?.length) {
      const valid = new Set(questions.map((q) => q.id));
      const themes = out.themes
        .map((t) => ({ ...t, question_ids: t.question_ids.filter((id) => valid.has(id)) }))
        .filter((t) => t.question_ids.length)
        .map((t) => ({ ...t, votes: t.question_ids.reduce((s, id) => s + (questions.find((q) => q.id === id)?.votes || 0), 0) }));
      result = { opening: out.opening, themes, engine: 'claude' };
    }
  }
  if (!result) {
    const themes = clusterQuestions(questions, talkId);
    result = {
      opening: `Пришло ${questions.length} вопросов, выделяется ${themes.length} ${themes.length === 1 ? 'тема' : themes.length < 5 ? 'темы' : 'тем'}. Начнём с самой популярной.`,
      themes,
      engine: 'offline',
    };
  }
  result.count = questions.length;
  cacheSet(key, result);
  return result;
}
