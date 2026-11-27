// Аналитика для организатора: фидбек, тональность, конспекты докладов, итоговый AI-отчёт,
// а также «о чём спрашивают ассистента» — сигнал, чего не хватает в программе и навигации.
import { z } from 'zod';
import { TfIdfIndex, cosine } from '../ai/vectors.js';
import { sentences, surfaceMap, terms, truncate } from '../ai/text.js';
import { llm } from '../ai/llm.js';
import { all, get, run, getTalk, getTalks, getEvent, getTranscript } from '../db.js';
import { roomName, invalidateKnowledge } from './knowledge.js';
import { hhmm, now } from '../clock.js';
import { onlineCount } from '../bus.js';

// ---------- тональность (лексикон + оценка) ----------
const POS = ['отличн', 'супер', 'полезн', 'интересн', 'круто', 'понравил', 'класс', 'лучш', 'спасиб', 'вдохнов', 'понятн', 'практичн', 'шикарн', 'огонь', 'кайф', 'топ', 'great', 'useful', 'awesome', 'love'];
const NEG = ['скучн', 'вод', 'непонятн', 'плох', 'слаб', 'реклам', 'душн', 'не понравил', 'бесполезн', 'шумн', 'холодн', 'душно', 'тесн', 'очеред', 'опоздал', 'затянул', 'поверхностн', 'не слышно', 'мелко', 'boring', 'bad'];

export function sentiment(comment = '', rating = 3) {
  const t = comment.toLowerCase();
  let s = 0;
  for (const w of POS) if (t.includes(w)) s += 1;
  for (const w of NEG) if (t.includes(w)) s -= 1;
  const lex = Math.max(-1, Math.min(1, s / 2));
  const r = (rating - 3) / 2;
  return +(comment.trim() ? 0.5 * lex + 0.5 * r : r).toFixed(2);
}

export function submitFeedback({ talkId, attendeeId, rating, comment = '' }) {
  rating = Math.round(Number(rating));
  if (!(rating >= 1 && rating <= 5)) throw new Error('Оценка должна быть от 1 до 5');
  if (!getTalk(talkId)) throw new Error('Доклад не найден');
  if (!attendeeId) throw new Error('Нужен профиль участника');
  comment = String(comment).slice(0, 1000);
  run(
    'INSERT INTO feedback(talk_id, attendee_id, rating, comment, sentiment, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(talk_id, attendee_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, sentiment = excluded.sentiment, at = excluded.at',
    talkId,
    attendeeId,
    rating,
    comment,
    sentiment(comment, rating),
    now(),
  );
  return { ok: true };
}

// ---------- статистика ----------
export function stats() {
  const talks = getTalks().filter((t) => t.kind !== 'break');
  const fb = all('SELECT talk_id, COUNT(*) n, AVG(rating) avg, AVG(sentiment) sent FROM feedback GROUP BY talk_id');
  const qs = all("SELECT talk_id, COUNT(*) n, SUM(votes) v, SUM(status = 'pending') pending, SUM(ai_label IN ('toxic','spam')) flagged FROM questions GROUP BY talk_id");
  const favs = all('SELECT talk_id, COUNT(*) n FROM favorites GROUP BY talk_id');
  const by = (rows) => Object.fromEntries(rows.map((r) => [r.talk_id, r]));
  const F = by(fb), Q = by(qs), S = by(favs);

  const perTalk = talks.map((t) => ({
    id: t.id,
    title: t.title,
    room: roomName(t.room_id),
    start: t.start,
    speakers: t.speakers.map((s) => s.name).join(', '),
    track: t.track,
    feedback: F[t.id]?.n || 0,
    rating: F[t.id] ? +F[t.id].avg.toFixed(2) : null,
    sentiment: F[t.id] ? +F[t.id].sent.toFixed(2) : null,
    questions: Q[t.id]?.n || 0,
    votes: Q[t.id]?.v || 0,
    favorites: S[t.id]?.n || 0,
  }));

  const totals = {
    attendees: get('SELECT COUNT(*) c FROM attendees').c,
    attendeesReal: get('SELECT COUNT(*) c FROM attendees WHERE is_demo = 0').c,
    questions: get('SELECT COUNT(*) c FROM questions').c,
    pending: get("SELECT COUNT(*) c FROM questions WHERE status = 'pending'").c,
    flagged: get("SELECT COUNT(*) c FROM questions WHERE ai_label IN ('toxic','spam')").c,
    votes: get('SELECT COUNT(*) c FROM votes').c,
    feedback: get('SELECT COUNT(*) c FROM feedback').c,
    avgRating: +(get('SELECT AVG(rating) a FROM feedback').a || 0).toFixed(2),
    meetings: get('SELECT COUNT(*) c FROM meetings').c,
    meetingsAccepted: get("SELECT COUNT(*) c FROM meetings WHERE status = 'accepted'").c,
    chats: get('SELECT COUNT(*) c FROM chat_log').c,
    online: onlineCount(),
  };

  // Темы, о которых спрашивают ассистента и задают вопросы
  const chat = all('SELECT question FROM chat_log ORDER BY id DESC LIMIT 400').map((r) => r.question);
  const questionTexts = all('SELECT text FROM questions ORDER BY id DESC LIMIT 400').map((r) => r.text);
  const topics = topTopics([...chat, ...questionTexts], 24);

  const tracks = {};
  for (const t of perTalk) {
    if (!t.track) continue;
    tracks[t.track] ??= { track: t.track, talks: 0, rating: [], favorites: 0, questions: 0 };
    tracks[t.track].talks++;
    tracks[t.track].favorites += t.favorites;
    tracks[t.track].questions += t.questions;
    if (t.rating) tracks[t.track].rating.push(t.rating);
  }
  const trackList = Object.values(tracks).map((x) => ({ ...x, rating: x.rating.length ? +(x.rating.reduce((a, b) => a + b, 0) / x.rating.length).toFixed(2) : null }));

  return { totals, perTalk, topics, tracks: trackList };
}

export function topTopics(texts, limit = 20) {
  const counts = new Map();
  const surface = surfaceMap(...texts);
  for (const text of texts) for (const t of new Set(terms(text))) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()]
    .filter(([t, n]) => n >= 1 && t.length > 1 && !/^\d+$/.test(t))
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([t, n]) => ({ term: surface.get(t) || t, count: n }));
}

export function comments(talkId) {
  return all('SELECT rating, comment, sentiment, created_at FROM feedback WHERE talk_id = ? ORDER BY created_at DESC', talkId);
}

// ---------- конспект доклада ----------
/** Экстрактивный конспект: центральность предложений по TF-IDF (упрощённый TextRank). */
export function extractiveSummary(text, n = 5) {
  const sents = sentences(text);
  if (!sents.length) return { tldr: '', key_points: [], keywords: [] };
  const idx = new TfIdfIndex();
  sents.forEach((s, i) => idx.add(i, s));
  idx.build();
  const doc = idx.vector(text);
  const scored = sents.map((s, i) => {
    const v = idx.vectorOf(i);
    let centrality = 0;
    for (let j = 0; j < sents.length; j++) if (j !== i) centrality += cosine(v, idx.vectorOf(j));
    return { i, s, score: cosine(v, doc) + centrality / Math.max(1, sents.length - 1) };
  });
  const top = [...scored].sort((a, b) => b.score - a.score).slice(0, n).sort((a, b) => a.i - b.i);
  const surface = surfaceMap(text);
  return {
    tldr: truncate(top[0]?.s || '', 280),
    key_points: top.slice(1).map((x) => truncate(x.s, 240)),
    keywords: idx.topTerms(8).map(([t]) => surface.get(t) || t),
  };
}

export async function summarizeTalk(talkId, transcript) {
  const talk = getTalk(talkId);
  if (!talk) throw new Error('Доклад не найден');
  if (transcript !== undefined) run('UPDATE talks SET transcript = ? WHERE id = ?', String(transcript).slice(0, 200_000), talkId);
  const text = getTranscript(talkId) || talk.abstract;
  let summary = null;
  if (llm.enabled) {
    const schema = z.object({
      tldr: z.string().describe('Суть доклада в 1–2 предложениях'),
      key_points: z.array(z.string()).describe('4–6 ключевых тезисов'),
      keywords: z.array(z.string()).describe('5–8 ключевых слов'),
      takeaways: z.array(z.string()).describe('2–3 практических действия, которые слушатель может применить'),
    });
    summary = await llm.json({
      task: 'summary',
      system: 'Ты делаешь точные конспекты докладов для участников конференции. Только факты из текста, без домыслов.',
      prompt: `Доклад: «${talk.title}» (${talk.speakers.map((s) => s.name).join(', ')})\n\nРасшифровка / заметки:\n${text}`,
      schema,
      effort: 'medium',
      maxTokens: 6000,
    });
    if (summary) summary.engine = 'claude';
  }
  if (!summary) summary = { ...extractiveSummary(text), takeaways: [], engine: 'offline' };
  summary.generated_at = new Date().toISOString();
  run('UPDATE talks SET summary = ? WHERE id = ?', JSON.stringify(summary), talkId);
  invalidateKnowledge();
  return summary;
}

// ---------- объявления ----------
export async function polishAnnouncement(text) {
  const out = await llm.text({
    task: 'announcement',
    system: 'Ты — редактор объявлений конференции. Делаешь текст коротким (до 200 символов), понятным и дружелюбным, сохраняя все факты (время, место, имена). Можно один уместный эмодзи. Верни только текст объявления.',
    prompt: text,
    effort: 'low',
    maxTokens: 1000,
  });
  return { text: out || text, engine: out ? 'claude' : 'offline' };
}

// ---------- итоговый отчёт ----------
function offlineReport(s) {
  const event = getEvent();
  const rated = s.perTalk.filter((t) => t.rating !== null).sort((a, b) => b.rating - a.rating || b.feedback - a.feedback);
  const popular = [...s.perTalk].sort((a, b) => b.favorites + b.questions - (a.favorites + a.questions)).slice(0, 5);
  const weak = rated.filter((t) => t.rating < 3.6).slice(-3);
  const negatives = all("SELECT f.comment, t.title FROM feedback f JOIN talks t ON t.id = f.talk_id WHERE f.sentiment < -0.2 AND f.comment != '' ORDER BY f.sentiment LIMIT 6");
  const lines = [
    `# Итоги: ${event.name}`,
    '',
    `## Ключевые цифры`,
    `- Участников в системе: **${s.totals.attendees}**, онлайн сейчас: ${s.totals.online}`,
    `- Вопросов из зала: **${s.totals.questions}** (голосов: ${s.totals.votes}, отфильтровано AI: ${s.totals.flagged})`,
    `- Отзывов: **${s.totals.feedback}**, средняя оценка: **${s.totals.avgRating || '—'}** / 5`,
    `- Запросов на встречи: **${s.totals.meetings}**, состоялось мэтчей: ${s.totals.meetingsAccepted}`,
    `- Обращений к AI-ассистенту: **${s.totals.chats}**`,
    '',
    `## Лучшие доклады по оценкам`,
    ...rated.slice(0, 5).map((t, i) => `${i + 1}. «${t.title}» — ${t.speakers} · **${t.rating}** (${t.feedback} отз.)`),
    '',
    `## Самые обсуждаемые`,
    ...popular.map((t) => `- «${t.title}» — в избранном у ${t.favorites}, вопросов: ${t.questions}`),
    '',
    `## О чём спрашивали чаще всего`,
    s.topics.slice(0, 12).map((x) => `${x.term} (${x.count})`).join(', ') || '—',
    '',
  ];
  if (weak.length || negatives.length) {
    lines.push('## Зоны роста');
    for (const t of weak) lines.push(`- «${t.title}» — оценка ${t.rating}: стоит обсудить формат со спикером`);
    for (const n of negatives) lines.push(`- «${n.title}»: _«${truncate(n.comment, 140)}»_`);
    lines.push('');
  }
  lines.push('## Рекомендации на следующий раз');
  const topTrack = [...s.tracks].sort((a, b) => b.favorites + b.questions - (a.favorites + a.questions))[0];
  if (topTrack) lines.push(`- Трек «${topTrack.track}» собрал наибольший интерес — расширить его или дать больший зал.`);
  if (s.topics[0]) lines.push(`- Тема «${s.topics[0].term}» лидирует в запросах — подумать о воркшопе или панели.`);
  lines.push('- Подключите Claude (ANTHROPIC_API_KEY), чтобы отчёт содержал смысловой разбор отзывов и выводы.');
  return lines.join('\n');
}

export async function report(onDelta) {
  const s = stats();
  if (llm.enabled) {
    const fbRows = all("SELECT t.title, f.rating, f.comment FROM feedback f JOIN talks t ON t.id = f.talk_id WHERE f.comment != '' ORDER BY f.id DESC LIMIT 250");
    const chatRows = all('SELECT question FROM chat_log ORDER BY id DESC LIMIT 150');
    const prompt = `Данные мероприятия «${getEvent().name}».

Общие показатели (JSON): ${JSON.stringify(s.totals)}

Доклады (id, название, зал, начало, спикеры, трек, отзывы, оценка, тональность, вопросы, голоса, избранное):
${s.perTalk.map((t) => [t.id, t.title, t.room, hhmm(t.start), t.speakers, t.track, t.feedback, t.rating, t.sentiment, t.questions, t.votes, t.favorites].join(' | ')).join('\n')}

Треки: ${JSON.stringify(s.tracks)}

Популярные темы запросов: ${s.topics.map((x) => `${x.term}:${x.count}`).join(', ')}

Комментарии участников (доклад · оценка · текст):
${fbRows.map((r) => `${r.title} · ${r.rating} · ${r.comment}`).join('\n')}

Что спрашивали у AI-ассистента:
${chatRows.map((r) => `- ${r.question}`).join('\n')}

Напиши итоговый отчёт для команды организаторов в Markdown:
1) ключевые цифры; 2) что сработало (топ докладов и почему — по отзывам); 3) зоны роста (конкретные цитаты-проблемы, логистика, контент); 4) инсайты из вопросов к ассистенту (чего не хватало участникам); 5) 5–7 конкретных рекомендаций на следующее мероприятие. Без воды, по-русски.`;
    const text = await llm.stream({
      task: 'report',
      system: 'Ты — аналитик событий. Пишешь честные, конкретные отчёты по данным, без выдуманных цифр.',
      messages: [{ role: 'user', content: prompt }],
      effort: 'high',
      maxTokens: 20000,
      onDelta,
    });
    if (text) return { text, engine: 'claude' };
  }
  const text = offlineReport(s);
  if (onDelta) for (const line of text.split('\n')) onDelta(line + '\n');
  return { text, engine: 'offline' };
}

// ---------- активность во времени ----------
/** Активность по 15-минутным интервалам (по часам мероприятия) и распределение оценок. */
export function activity() {
  const rows = [
    ...all('SELECT at FROM questions WHERE at IS NOT NULL').map((r) => ['questions', r.at]),
    ...all('SELECT at FROM chat_log WHERE at IS NOT NULL').map((r) => ['chat', r.at]),
    ...all('SELECT at FROM feedback WHERE at IS NOT NULL').map((r) => ['feedback', r.at]),
    ...all('SELECT at FROM poll_votes WHERE at IS NOT NULL').map((r) => ['polls', r.at]),
  ];
  const bucketOf = (at) => {
    const m = Number(at.slice(14, 16));
    return `${at.slice(11, 13)}:${String(m - (m % 15)).padStart(2, '0')}`;
  };
  const talks = getTalks();
  const first = talks[0]?.start.slice(11, 16) || '09:00';
  const nowBucket = bucketOf(now());
  const start = bucketOf(`0000-00-00T${first}`);
  const buckets = [];
  for (let h = Number(start.slice(0, 2)), m = Number(start.slice(3)); ; ) {
    const label = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    buckets.push({ t: label, questions: 0, chat: 0, feedback: 0, polls: 0 });
    if (label >= nowBucket || buckets.length > 96) break;
    m += 15;
    if (m === 60) {
      m = 0;
      h++;
    }
  }
  const idx = Object.fromEntries(buckets.map((b, i) => [b.t, i]));
  for (const [kind, at] of rows) {
    const i = idx[bucketOf(at)];
    if (i !== undefined) buckets[i][kind]++;
  }
  const ratings = [1, 2, 3, 4, 5].map((r) => get('SELECT COUNT(*) c FROM feedback WHERE rating = ?', r).c);
  return { buckets, ratings };
}

// ---------- выгрузка CSV (для Excel: UTF-8 BOM и разделитель «;») ----------
function csv(header, rows) {
  const cell = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    const formula = typeof v === 'string' && /^[\s\uFEFF]*[=+\-@＝＋－＠]/u.test(s);
    // Excel-oriented mitigation: keep formula-looking text inside a quoted, tab-prefixed field.
    if (formula) s = '\t' + s;
    return formula || /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n');
}

export function exportCsv(what) {
  if (what === 'questions') {
    return csv(
      ['id', 'доклад', 'время', 'автор', 'вопрос', 'статус', 'метка AI', 'причина', 'голоса', 'тема'],
      all('SELECT q.*, t.title FROM questions q LEFT JOIN talks t ON t.id = q.talk_id ORDER BY q.talk_id, q.votes DESC').map((q) => [q.id, q.title, q.at, q.author, q.text, q.status, q.ai_label, q.ai_reason, q.votes, q.topic]),
    );
  }
  if (what === 'feedback') {
    return csv(
      ['доклад', 'спикеры', 'оценка', 'комментарий', 'тональность', 'время'],
      all('SELECT f.*, t.title, t.speakers FROM feedback f LEFT JOIN talks t ON t.id = f.talk_id ORDER BY t.start').map((f) => [f.title, JSON.parse(f.speakers || '[]').map((s) => s.name).join(', '), f.rating, f.comment, f.sentiment, f.at]),
    );
  }
  if (what === 'polls') {
    const rows = [];
    for (const p of all('SELECT p.*, t.title FROM polls p LEFT JOIN talks t ON t.id = p.talk_id ORDER BY p.id')) {
      const options = JSON.parse(p.options || '[]');
      const votes = all('SELECT choice, text FROM poll_votes WHERE poll_id = ?', p.id);
      if (p.kind === 'choice') options.forEach((o, i) => rows.push([p.title, p.question, o, votes.filter((v) => v.choice === i).length]));
      else for (const v of votes) rows.push([p.title, p.question, v.text, 1]);
    }
    return csv(['доклад', 'опрос', 'ответ', 'голоса'], rows);
  }
  if (what === 'talks') {
    return csv(
      ['время', 'доклад', 'зал', 'спикеры', 'избранное', 'вопросы', 'голоса', 'отзывы', 'оценка', 'тональность'],
      stats().perTalk.map((t) => [t.start.replace('T', ' '), t.title, t.room, t.speakers, t.favorites, t.questions, t.votes, t.feedback, t.rating, t.sentiment]),
    );
  }
  throw Object.assign(new Error('Неизвестная выгрузка'), { status: 404 });
}
