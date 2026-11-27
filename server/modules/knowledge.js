// База знаний мероприятия: индексы докладов и FAQ + компактный контекст для LLM.
import { TfIdfIndex } from '../ai/vectors.js';
import { getTalks, getRooms, getEvent } from '../db.js';
import { hhmm } from '../clock.js';

let version = 0;
let cache = null;

export function invalidateKnowledge() {
  version++;
  cache = null;
}

export const talkText = (t) =>
  [
    t.title,
    t.title,
    t.abstract,
    t.track,
    (t.tags || []).join(' '),
    (t.speakers || []).map((s) => `${s.name} ${s.title || ''} ${s.company || ''}`).join(' '),
    t.summary?.tldr || '',
  ].join(' \n');

function build() {
  const talks = getTalks();
  const rooms = getRooms();
  const event = getEvent();
  const roomById = Object.fromEntries(rooms.map((r) => [r.id, r]));

  const talkIndex = new TfIdfIndex();
  for (const t of talks) if (t.kind !== 'break') talkIndex.add(t.id, talkText(t), { talk: t });
  talkIndex.build();

  const faqIndex = new TfIdfIndex();
  (event.faq || []).forEach((f, i) => faqIndex.add(`faq${i}`, `${f.q} ${f.q} ${f.a}`, { faq: f }));
  rooms.forEach((r) => faqIndex.add(`room:${r.id}`, `${r.name} зал где находится ${r.floor || ''} ${r.description || ''}`, { room: r }));
  faqIndex.build();

  return { version, talks, rooms, roomById, event, talkIndex, faqIndex, talkById: Object.fromEntries(talks.map((t) => [t.id, t])) };
}

export function knowledge() {
  if (!cache) cache = build();
  return cache;
}

export const roomName = (id) => knowledge().roomById[id]?.name || 'Общая зона';

export function formatTalkLine(t, { withAbstract = false } = {}) {
  const speakers = (t.speakers || []).map((s) => `${s.name}${s.company ? ` (${s.company})` : ''}`).join(', ');
  return (
    `[${t.id}] ${hhmm(t.start)}–${hhmm(t.end)} · ${roomName(t.room_id)} · ${t.kind}` +
    `${t.track ? ` · трек «${t.track}»` : ''}${t.level ? ` · уровень ${t.level}` : ''}\n` +
    `  «${t.title}»${speakers ? ` — ${speakers}` : ''}` +
    (withAbstract && t.abstract ? `\n  ${t.abstract.replace(/\s+/g, ' ').slice(0, 420)}` : '') +
    (withAbstract && t.tags?.length ? `\n  теги: ${t.tags.join(', ')}` : '')
  );
}

/** Стабильный контекст мероприятия для системного промпта (кэшируется на стороне Claude). */
export function eventContext() {
  const { event, rooms, talks } = knowledge();
  const faq = (event.faq || []).map((f) => `— ${f.q}\n  ${f.a}`).join('\n');
  const roomsText = rooms.map((r) => `— ${r.name}: ${r.floor || ''}. ${r.description || ''}`).join('\n');
  const program = talks.map((t) => formatTalkLine(t, { withAbstract: true })).join('\n');
  return `# Мероприятие
${event.name}${event.tagline ? ` — ${event.tagline}` : ''}
Дата: ${event.date || ''}. Площадка: ${event.venue || ''}${event.address ? `, ${event.address}` : ''}.
${event.description || ''}

# Залы
${roomsText}

# Справочная информация (FAQ)
${faq}

# Программа (id в квадратных скобках)
${program}`;
}
