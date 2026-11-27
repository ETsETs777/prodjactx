// AI-консьерж: отвечает на вопросы участников строго по данным мероприятия.
// Claude получает весь контекст мероприятия (кэшируемый системный промпт) + «живую» сводку.
// Офлайн — интент-детектор + TF-IDF поиск по программе и FAQ.
import { knowledge, eventContext, formatTalkLine, roomName } from './knowledge.js';
import { llm } from '../ai/llm.js';
import { terms, normalize, trigrams, jaccard } from '../ai/text.js';
import { now, liveStatus, hhmm, minutesBetween } from '../clock.js';
import { getAttendee, getFavorites, run, all } from '../db.js';

const SYSTEM = `Ты — EventMind, дружелюбный AI-консьерж мероприятия. Помогаешь участникам ориентироваться в программе, на площадке и в нетворкинге.

Правила:
- Отвечай только на основе данных о мероприятии ниже и «живой» сводки в сообщении пользователя. Если информации нет — честно скажи об этом и предложи обратиться на стойку регистрации или к волонтёрам.
- Отвечай на языке вопроса. Коротко и по делу: 2–6 предложений или компактный список.
- Когда упоминаешь доклад, ставь его ссылку в формате [[talk:ID]] (например [[talk:t07]]) — интерфейс превратит её в карточку. Не выдумывай ID.
- Учитывай текущее время мероприятия: не советуй уже закончившиеся доклады, если не спросили специально.
- Если известны интересы участника — персонализируй рекомендации и объясняй, почему доклад подходит.
- Можно использовать **жирный** для времени и залов. Не используй заголовки и таблицы.`;

function liveSummary(at) {
  const { talks, rooms } = knowledge();
  const live = liveStatus(talks, rooms, at);
  const lines = live.rooms.map(({ room, current, next }) => {
    const cur = current ? `сейчас [${current.id}] «${current.title}» до ${hhmm(current.end)}` : 'сейчас свободно';
    const nxt = next ? `; далее в ${hhmm(next.start)} [${next.id}] «${next.title}»` : '';
    return `— ${room.name}: ${cur}${nxt}`;
  });
  for (const g of live.global) lines.push(`— Для всех: [${g.id}] «${g.title}» до ${hhmm(g.end)}`);
  return lines.join('\n');
}

function profileSummary(attendeeId) {
  const a = attendeeId && getAttendee(attendeeId);
  if (!a) return '';
  const fav = getFavorites(a.id);
  return `Участник: ${a.name}${a.role ? `, ${a.role}` : ''}${a.company ? ` (${a.company})` : ''}. Интересы: ${[...a.interests, a.about].filter(Boolean).join(', ') || 'не указаны'}.${fav.length ? ` В избранном: ${fav.join(', ')}.` : ''}`;
}

// ---------- офлайн-движок ----------
const has = (q, re) => re.test(normalize(q));

function speakerMatches(question) {
  const { talks } = knowledge();
  const qGrams = trigrams(question);
  const qTerms = new Set(terms(question));
  const hits = [];
  for (const t of talks) {
    for (const s of t.speakers || []) {
      const nameTerms = terms(s.name);
      const surname = nameTerms[nameTerms.length - 1];
      if ((surname && qTerms.has(surname)) || jaccard(qGrams, trigrams(s.name)) > 0.35) hits.push({ talk: t, speaker: s });
    }
  }
  return hits;
}

function upcomingTalks(at, limit = 4) {
  const { talks } = knowledge();
  return talks.filter((t) => t.kind !== 'break' && t.start > at).slice(0, limit);
}

export function offlineAnswer(question, { attendeeId } = {}) {
  const at = now();
  const { talks, rooms, talkIndex, faqIndex, event } = knowledge();
  const q = normalize(question);
  const qTerms = new Set(terms(question));
  const refs = new Set();
  const parts = [];
  const ref = (t) => {
    refs.add(t.id);
    return `[[talk:${t.id}]]`;
  };

  const live = liveStatus(talks, rooms, at);

  // 1. «Что идёт сейчас»
  if (has(q, /(сейчас|прямо|в данный момент|now|идет|идёт|happening)/) && !has(q, /(где|wifi|wi-fi)/)) {
    const cur = live.rooms.filter((r) => r.current);
    if (cur.length) {
      parts.push(`Сейчас (**${hhmm(at)}**) идут:`);
      for (const r of cur) parts.push(ref(r.current));
    } else {
      const next = upcomingTalks(at, 3);
      parts.push(next.length ? `Прямо сейчас в залах пауза. Ближайшее:` : 'Сейчас ничего не идёт, программа на сегодня завершена.');
      for (const t of next) parts.push(ref(t));
    }
  }

  // 2. «Что дальше / следующий»
  else if (has(q, /(дальше|следующ|потом|после этого|next|скоро|ближайш)/)) {
    const next = upcomingTalks(at, 4);
    parts.push(next.length ? 'Ближайшее в программе:' : 'Дальше в программе ничего нет — до встречи на следующем мероприятии!');
    for (const t of next) parts.push(`Через ${minutesBetween(at, t.start)} мин: ${ref(t)}`);
  }

  // 3. Еда / перерывы
  if (!parts.length && (qTerms.has('food') || has(q, /(перерыв|брейк|break)/))) {
    const breaks = talks.filter((t) => t.kind === 'break' && t.end > at);
    if (breaks.length) {
      parts.push('Ближайшие перерывы:');
      for (const b of breaks.slice(0, 3)) parts.push(`• **${hhmm(b.start)}–${hhmm(b.end)}** — ${b.title}${b.abstract ? `: ${b.abstract}` : ''}`);
    }
  }

  // 4. Спикеры
  if (!parts.length) {
    const sp = speakerMatches(question);
    if (sp.length) {
      const seen = new Set();
      for (const { talk, speaker } of sp) {
        if (seen.has(talk.id)) continue;
        seen.add(talk.id);
        parts.push(`**${speaker.name}**${speaker.title ? ` (${speaker.title}${speaker.company ? `, ${speaker.company}` : ""})` : ""} выступает в **${hhmm(talk.start)}**, ${roomName(talk.room_id)}:`, ref(talk));
      }
    }
  }

  // 5. FAQ и навигация
  const faqHits = faqIndex.search(question, { k: 2, minScore: 0.18 });
  const logistic = ['wifi', 'location', 'food'].some((x) => qTerms.has(x)) || has(q, /(регистрац|бейдж|гардероб|парков|туалет|трансляц|запис|презентац|слайд|сертификат|афтепати|afterparty|вечеринк|правил|контакт)/);
  if (faqHits.length && (logistic || !parts.length)) {
    const best = faqHits[0].meta;
    if (best.faq) parts.push(best.faq.a);
    else if (best.room) parts.push(`**${best.room.name}** — ${best.room.floor || ''}. ${best.room.description || ''}`.trim());
  }

  // 6. Тематический поиск по программе
  if (!parts.length) {
    const a = attendeeId && getAttendee(attendeeId);
    const personal = has(q, /(мне|мои|моим|посоветуй|рекоменд|интерес|стоит|куда пойти|выбрать|подойдет|подойдёт)/);
    const profileText = a ? [a.interests.join(' '), a.about, a.looking_for].join(' ').trim() : '';
    const query = personal && profileText ? `${question} ${profileText}` : question;
    const hits = talkIndex.search(query, { k: 6, minScore: 0.06 });
    const upcoming = hits.filter((h) => h.meta.talk.end > at);
    const past = hits.filter((h) => h.meta.talk.end <= at);
    const list = [...upcoming.slice(0, 3), ...past.slice(0, Math.max(0, 2 - upcoming.length))];
    if (list.length) {
      parts.push(personal && profileText ? 'Под ваши интересы подойдут:' : 'По этой теме в программе:');
      for (const h of list) {
        const t = h.meta.talk;
        const past = t.end <= at ? ' _(уже прошёл — конспект в карточке)_' : '';
        parts.push(`${ref(t)}${past}`);
      }
    } else if (personal) {
      // Интересы неизвестны — предлагаем самое популярное из оставшегося
      const popular = all('SELECT talk_id, COUNT(*) c FROM favorites GROUP BY talk_id ORDER BY c DESC')
        .map((r) => knowledge().talkById[r.talk_id])
        .filter((t) => t && t.start > at)
        .slice(0, 3);
      parts.push('Я пока не знаю ваших интересов. Вот самые популярные доклады из оставшихся:');
      for (const t of popular.sort((x, y) => (x.start < y.start ? -1 : 1))) parts.push(ref(t));
      parts.push('Напишите, что вам интересно (например, «доклады про RAG и безопасность»), или соберите маршрут во вкладке «Мой день».');
    }
  }

  if (!parts.length) {
    parts.push(
      `Не нашёл ответа в материалах ${event.name ? `«${event.name}»` : 'мероприятия'}. Попробуйте переформулировать или спросите у волонтёров на стойке регистрации. Я могу рассказать, что идёт сейчас, кто выступает, где залы и как устроены перерывы.`,
    );
  }
  return { text: parts.join('\n'), refs: [...refs], engine: 'offline' };
}

// ---------- основной вход ----------
export async function answer({ message, history = [], attendeeId }, onDelta) {
  const at = now();
  let result;
  if (llm.enabled) {
    const userContent = `Текущее время мероприятия: ${at.replace('T', ' ')}
Живая сводка по залам:
${liveSummary(at)}
${profileSummary(attendeeId)}

Вопрос участника: ${message}`;
    const messages = [
      ...history
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && h.content)
        .slice(-8)
        .map((h) => ({ role: h.role, content: String(h.content).slice(0, 2000) })),
      { role: 'user', content: userContent },
    ];
    if (messages[0].role !== 'user') messages.shift();
    const text = await llm.stream({
      task: 'concierge',
      system: [
        { type: 'text', text: SYSTEM },
        { type: 'text', text: eventContext(), cache_control: { type: 'ephemeral' } },
      ],
      messages,
      effort: 'low',
      maxTokens: 4000,
      onDelta,
    });
    if (text) {
      const refs = [...text.matchAll(/\[\[talk:([\w-]+)\]\]/g)].map((m) => m[1]);
      result = { text, refs: [...new Set(refs)], engine: 'claude' };
    }
  }
  if (!result) {
    result = offlineAnswer(message, { attendeeId });
    // Имитируем потоковую печать, чтобы UX был одинаковым
    if (onDelta) {
      for (const chunk of result.text.match(/.{1,24}(\s|$)|\S+/gs) || []) {
        onDelta(chunk);
        await new Promise((r) => setTimeout(r, 12));
      }
    }
  }
  run('INSERT INTO chat_log(attendee_id, question, answer, engine, at) VALUES (?, ?, ?, ?, ?)', attendeeId || null, message, result.text, result.engine, at);
  return result;
}

export { formatTalkLine };
