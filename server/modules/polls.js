// Живые опросы: «выбор варианта» и «одним словом» (облако слов).
// AI предлагает опросы по содержанию доклада и уже заданным вопросам зала.
import { z } from 'zod';
import { llm } from '../ai/llm.js';
import { termsWithSurface, truncate, normalize } from '../ai/text.js';
import { all, get, run, getPoll, getPolls, getTalk, tx } from '../db.js';
import { publish } from '../bus.js';
import { now } from '../clock.js';

const KINDS = ['choice', 'words'];

/** Облако ответов «одним словом»: группируем словоформы по основе. */
export function wordCloud(texts, limit = 30) {
  const groups = new Map();
  for (const text of texts) {
    const seen = new Set();
    const raw = String(text).trim();
    for (const { term, word } of termsWithSurface(text)) {
      if (seen.has(term)) continue;
      seen.add(term);
      const g = groups.get(term) || { count: 0, forms: new Map() };
      g.count++;
      // Однословный ответ сохраняет исходное написание (GPU, LoRA)
      const form = !/\s/.test(raw) && normalize(raw) === word ? raw : word;
      g.forms.set(form, (g.forms.get(form) || 0) + 1);
      groups.set(term, g);
    }
  }
  return [...groups.values()]
    .map((g) => ({ term: [...g.forms.entries()].sort((a, b) => b[1] - a[1])[0][0], count: g.count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

export function pollResults(poll) {
  const votes = all('SELECT choice, text FROM poll_votes WHERE poll_id = ?', poll.id);
  const res = { ...poll, total: votes.length };
  if (poll.kind === 'choice') {
    res.counts = poll.options.map((_, i) => votes.filter((v) => v.choice === i).length);
  } else {
    res.words = wordCloud(votes.map((v) => v.text).filter(Boolean));
  }
  return res;
}

export function publicPoll(poll, attendeeId) {
  const r = pollResults(poll);
  if (attendeeId) {
    const mine = get('SELECT choice, text FROM poll_votes WHERE poll_id = ? AND attendee_id = ?', poll.id, attendeeId);
    r.myVote = mine ? (poll.kind === 'choice' ? mine.choice : mine.text) : null;
  }
  return r;
}

export const listPolls = (talkId, attendeeId) => getPolls(talkId).map((p) => publicPoll(p, attendeeId));

export function activePolls(attendeeId) {
  return all("SELECT id FROM polls WHERE status = 'open' ORDER BY id DESC").map((r) => publicPoll(getPoll(r.id), attendeeId));
}

function broadcast(poll) {
  publish('poll', pollResults(poll));
}

export function createPoll({ talkId, question, kind = 'choice', options = [], status = 'draft', engine = '' }) {
  question = String(question || '').trim().slice(0, 240);
  if (!getTalk(talkId)) throw new Error('Доклад не найден');
  if (question.length < 5) throw new Error('Сформулируйте вопрос опроса');
  if (!KINDS.includes(kind)) throw new Error('Неизвестный тип опроса');
  if (!['draft', 'open', 'closed'].includes(status)) throw new Error('Неизвестный статус');
  if (kind === 'choice' && !Array.isArray(options)) throw new Error('Варианты ответа должны быть массивом');
  options = kind === 'choice' ? options.map((o) => String(o).trim().slice(0, 80)).filter(Boolean).slice(0, 6) : [];
  if (kind === 'choice' && options.length < 2) throw new Error('Нужно хотя бы 2 варианта ответа');
  if (new Set(options.map((option) => option.toLocaleLowerCase('ru'))).size !== options.length) {
    throw new Error('Варианты ответа должны отличаться');
  }
  const info = run('INSERT INTO polls(talk_id, question, kind, options, status, ai_engine) VALUES (?, ?, ?, ?, ?, ?)', talkId, question, kind, JSON.stringify(options), 'draft', engine);
  const id = Number(info.lastInsertRowid);
  if (status === 'open') return setPollStatus(id, 'open');
  if (status === 'closed') return setPollStatus(id, 'closed');
  return pollResults(getPoll(id));
}

/** Открыть/закрыть опрос. Открытым может быть только один опрос доклада. */
export function setPollStatus(id, status) {
  const poll = getPoll(id);
  if (!poll) throw new Error('Опрос не найден');
  if (!['draft', 'open', 'closed'].includes(status)) throw new Error('Неизвестный статус');
  tx(() => {
    if (status === 'open') {
      for (const p of all("SELECT id FROM polls WHERE talk_id = ? AND status = 'open' AND id != ?", poll.talk_id, id)) {
        run("UPDATE polls SET status = 'closed' WHERE id = ?", p.id);
      }
    }
    run('UPDATE polls SET status = ? WHERE id = ?', status, id);
  });
  for (const p of getPolls(poll.talk_id)) broadcast(p);
  return pollResults(getPoll(id));
}

export function deletePoll(id) {
  const poll = getPoll(id);
  if (!poll) return;
  run('DELETE FROM poll_votes WHERE poll_id = ?', id);
  run('DELETE FROM polls WHERE id = ?', id);
  publish('poll', { ...poll, status: 'deleted' });
}

export function votePoll(id, attendeeId, { choice, text }) {
  const poll = getPoll(id);
  if (!poll) throw new Error('Опрос не найден');
  if (poll.status !== 'open') throw new Error('Опрос уже закрыт');
  if (!attendeeId) throw new Error('Нужен профиль участника');
  if (poll.kind === 'choice') {
    if (!['number', 'string'].includes(typeof choice) || (typeof choice === 'string' && !choice.trim())) {
      throw new Error('Выберите вариант ответа');
    }
    choice = Number(choice);
    if (!Number.isInteger(choice) || !(choice >= 0 && choice < poll.options.length)) throw new Error('Выберите вариант ответа');
    run('INSERT INTO poll_votes(poll_id, attendee_id, choice, at) VALUES (?, ?, ?, ?) ON CONFLICT(poll_id, attendee_id) DO UPDATE SET choice = excluded.choice, at = excluded.at', id, attendeeId, choice, now());
  } else {
    text = String(text || '').trim().slice(0, 40);
    if (!text) throw new Error('Напишите ответ');
    run('INSERT INTO poll_votes(poll_id, attendee_id, text, at) VALUES (?, ?, ?, ?) ON CONFLICT(poll_id, attendee_id) DO UPDATE SET text = excluded.text, at = excluded.at', id, attendeeId, text, now());
  }
  broadcast(poll);
  return publicPoll(poll, attendeeId);
}

// ---------- AI-подсказки опросов ----------
// Короткие латинские аббревиатуры (llm, rag, ux) — заглавными
const cap = (s) => (/^[a-z]{2,4}$/.test(s) ? s.toUpperCase() : s.charAt(0).toUpperCase() + s.slice(1));

export function offlineSuggestions(talk) {
  const tags = (talk.tags || []).filter(Boolean);
  const topic = tags[0] || talk.track || 'теме доклада';
  const out = [
    {
      question: `Насколько вы знакомы с темой «${truncate(talk.title, 60)}»?`,
      kind: 'choice',
      options: ['Слышу впервые', 'Читал(а) и пробовал(а)', 'Использую в работе', 'Могу сам(а) рассказать'],
    },
    {
      question: `Одним словом: главный барьер в теме «${cap(topic)}»?`,
      kind: 'words',
      options: [],
    },
  ];
  if (tags.length >= 3) {
    out.splice(1, 0, {
      question: 'Какая часть доклада вам интереснее всего?',
      kind: 'choice',
      options: tags.slice(0, 4).map(cap),
    });
  }
  return out;
}

export async function suggestPolls(talkId) {
  const talk = getTalk(talkId);
  if (!talk) throw new Error('Доклад не найден');
  if (llm.enabled) {
    const questions = all("SELECT text FROM questions WHERE talk_id = ? AND status = 'visible' ORDER BY votes DESC LIMIT 15", talkId).map((q) => q.text);
    const schema = z.object({
      polls: z
        .array(
          z.object({
            question: z.string().describe('Короткий вопрос к залу, до 90 символов'),
            kind: z.enum(['choice', 'words']).describe('choice — выбор варианта; words — ответ одним словом для облака слов'),
            options: z.array(z.string()).describe('Для choice: 3–5 коротких вариантов; для words: пустой массив'),
          }),
        )
        .describe('Ровно 3 опроса: разные по цели (уровень аудитории, мнение, ассоциации)'),
    });
    const out = await llm.json({
      task: 'polls',
      system: 'Ты помогаешь спикеру вовлечь зал. Придумываешь живые, нейтральные опросы, на которые легко ответить за 10 секунд с телефона. Без оценочных и провокационных формулировок.',
      prompt: `Доклад: «${talk.title}»\n${talk.abstract}\nСпикеры: ${talk.speakers.map((s) => s.name).join(', ')}\n\nЧто уже спрашивает зал:\n${questions.map((q) => `- ${q}`).join('\n') || '— пока ничего'}`,
      schema,
      effort: 'low',
      maxTokens: 3000,
    });
    if (out?.polls?.length) {
      return out.polls
        .map((p) => ({ ...p, options: p.kind === 'choice' ? p.options.slice(0, 6) : [] }))
        .filter((p) => p.kind === 'words' || p.options.length >= 2)
        .map((p) => ({ ...p, engine: 'claude' }));
    }
  }
  return offlineSuggestions(talk).map((p) => ({ ...p, engine: 'offline' }));
}
