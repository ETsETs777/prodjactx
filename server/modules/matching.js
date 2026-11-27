// AI-нетворкинг. Идея вдохновлена Gismo (open-source движок рекомендаций Swapcard:
// TF-IDF + random walk) и дополнена «взаимодополняемостью» запросов:
//   score = 0.45 · complementarity  (что A ищет ↔ что B предлагает, и наоборот)
//         + 0.30 · similarity       (общие интересы)
//         + 0.25 · graph            (personalized PageRank по графу участник↔тема↔доклад)
// Claude генерирует объяснение «почему вам стоит познакомиться» и ледокол для начала разговора.
import { z } from 'zod';
import { TfIdfIndex, cosine } from '../ai/vectors.js';
import { surfaceMap } from '../ai/text.js';
import { llm } from '../ai/llm.js';
import { all, get, run, getAttendee, getAttendees, cacheGet, cacheSet } from '../db.js';
import { knowledge, roomName } from './knowledge.js';
import { now, hhmm } from '../clock.js';
import { publish } from '../bus.js';

const W = { complementarity: 0.45, similarity: 0.3, graph: 0.25 };

const profileText = (a) => [a.role, a.company, a.about, a.interests.join(' '), a.offering].join(' ');
const needText = (a) => a.looking_for || '';
const offerText = (a) => [a.offering, a.role, a.about].join(' ');

function buildModel() {
  const people = getAttendees().filter((a) => a.visible);
  const index = new TfIdfIndex();
  for (const a of people) {
    index.add(`p:${a.id}`, profileText(a));
    index.add(`n:${a.id}`, needText(a));
  }
  index.build();
  const vec = {};
  for (const a of people) {
    vec[a.id] = {
      profile: index.vectorOf(`p:${a.id}`),
      need: index.vectorOf(`n:${a.id}`),
      offer: index.vector(offerText(a)),
      interests: index.vector(a.interests.join(' ')),
    };
  }
  const favs = all('SELECT attendee_id, talk_id FROM favorites');
  return { people, index, vec, favs };
}

/** Personalized PageRank (random walk with restart) на двудольном графе. */
export function personalizedPageRank(edges, source, { alpha = 0.85, iterations = 30 } = {}) {
  // edges: Map<node, Map<node, weight>> (неориентированный граф)
  const outSum = new Map();
  for (const [n, nb] of edges) {
    let s = 0;
    for (const w of nb.values()) s += w;
    outSum.set(n, s);
  }
  let rank = new Map([[source, 1]]);
  for (let it = 0; it < iterations; it++) {
    const next = new Map([[source, 1 - alpha]]);
    for (const [n, r] of rank) {
      const nb = edges.get(n);
      const total = outSum.get(n);
      if (!nb || !total) continue;
      for (const [m, w] of nb) next.set(m, (next.get(m) || 0) + (alpha * r * w) / total);
    }
    rank = next;
  }
  return rank;
}

function buildGraph(model) {
  const edges = new Map();
  const link = (a, b, w) => {
    if (!edges.has(a)) edges.set(a, new Map());
    if (!edges.has(b)) edges.set(b, new Map());
    edges.get(a).set(b, (edges.get(a).get(b) || 0) + w);
    edges.get(b).set(a, (edges.get(b).get(a) || 0) + w);
  };
  for (const a of model.people) {
    const v = model.vec[a.id];
    for (const [t, w] of v.profile) link(`a:${a.id}`, `t:${t}`, w);
    for (const [t, w] of v.need) link(`a:${a.id}`, `t:${t}`, w * 0.7);
  }
  for (const f of model.favs) link(`a:${f.attendee_id}`, `k:${f.talk_id}`, 0.35);
  return edges;
}

let modelCache = null;
let modelStamp = '';
function model() {
  const stamp = JSON.stringify(get("SELECT COUNT(*) c, MAX(created_at) m, (SELECT COUNT(*) FROM favorites) f, (SELECT group_concat(id || length(about || looking_for || offering || interests), ',') FROM attendees) h FROM attendees"));
  if (!modelCache || stamp !== modelStamp) {
    modelCache = buildModel();
    modelCache.graph = buildGraph(modelCache);
    modelStamp = stamp;
  }
  return modelCache;
}

export function invalidateMatching() {
  modelCache = null;
}

function readable(terms, surface, limit = 4) {
  return [...new Set(terms.map((t) => surface.get(t) || t))].slice(0, limit);
}

export function findMatches(attendeeId, { limit = 8 } = {}) {
  const m = model();
  const me = m.people.find((p) => p.id === attendeeId) || getAttendee(attendeeId);
  if (!me) return [];
  const mine = m.vec[me.id] || {
    profile: m.index.vector(profileText(me)),
    need: m.index.vector(needText(me)),
    offer: m.index.vector(offerText(me)),
    interests: m.index.vector(me.interests.join(' ')),
  };

  const ppr = personalizedPageRank(m.graph, `a:${me.id}`);
  const others = m.people.filter((p) => p.id !== me.id);
  const graphMax = Math.max(1e-9, ...others.map((o) => ppr.get(`a:${o.id}`) || 0));

  const statuses = Object.fromEntries(
    all('SELECT from_id, to_id, status FROM meetings WHERE from_id = ? OR to_id = ?', me.id, me.id).map((r) => [
      r.from_id === me.id ? r.to_id : r.from_id,
      { status: r.status, outgoing: r.from_id === me.id },
    ]),
  );

  const scored = others.map((o) => {
    const ov = m.vec[o.id];
    const iNeedTheyOffer = cosine(mine.need, ov.offer);
    const theyNeedIOffer = cosine(ov.need, mine.offer);
    const complementarity = 0.6 * iNeedTheyOffer + 0.4 * theyNeedIOffer;
    const similarity = cosine(mine.profile, ov.profile);
    const graph = (ppr.get(`a:${o.id}`) || 0) / graphMax;
    const score = W.complementarity * Math.min(1, complementarity * 1.6) + W.similarity * Math.min(1, similarity * 1.4) + W.graph * graph;

    const surface = surfaceMap(o.offering, o.looking_for, o.about, o.interests.join(' '), me.looking_for, me.offering);
    const reasons = [];
    if (iNeedTheyOffer > 0.08) {
      const t = readable(TfIdfIndex.sharedTerms(mine.need, ov.offer), surface);
      if (t.length) reasons.push(`Вы ищете ${t.join(', ')} — ${o.name.split(' ')[0]} может с этим помочь`);
    }
    if (theyNeedIOffer > 0.08) {
      const t = readable(TfIdfIndex.sharedTerms(ov.need, mine.offer), surface);
      if (t.length) reasons.push(`${o.name.split(' ')[0]} ищет то, что предлагаете вы: ${t.join(', ')}`);
    }
    const shared = readable(TfIdfIndex.sharedTerms(mine.interests.size ? mine.interests : mine.profile, ov.interests.size ? ov.interests : ov.profile, 5), surface, 5);
    if (shared.length) reasons.push(`Общие интересы: ${shared.join(', ')}`);
    if (!reasons.length && graph > 0.5) reasons.push('Похожий круг тем и докладов — алгоритм видит вас в одном «кластере»');

    return {
      attendee: publicProfile(o),
      score: +score.toFixed(3),
      breakdown: { complementarity: +Math.min(1, complementarity * 1.6).toFixed(2), similarity: +Math.min(1, similarity * 1.4).toFixed(2), graph: +graph.toFixed(2) },
      reasons,
      shared,
      meeting: statuses[o.id] || null,
    };
  });

  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

export const publicProfile = (a) => ({
  id: a.id,
  name: a.name,
  role: a.role,
  company: a.company,
  about: a.about,
  looking_for: a.looking_for,
  offering: a.offering,
  interests: a.interests,
});

/** Ближайший слот для встречи: перерыв/нетворкинг, где у обоих нет избранных докладов. */
export function suggestSlot(aId, bId) {
  const { talks } = knowledge();
  const at = now();
  const favs = new Set(all('SELECT talk_id FROM favorites WHERE attendee_id IN (?, ?)', aId, bId).map((r) => r.talk_id));
  const busy = talks.filter((t) => favs.has(t.id));
  const slot = talks
    .filter((t) => (t.kind === 'break' || t.kind === 'networking') && t.end > at)
    .find((s) => !busy.some((b) => b.start < s.end && s.start < b.end));
  return slot ? { start: slot.start, end: slot.end, title: slot.title, place: slot.room_id ? roomName(slot.room_id) : 'Нетворкинг-зона у кофе-поинта' } : null;
}

export async function icebreaker(aId, bId) {
  const a = getAttendee(aId);
  const b = getAttendee(bId);
  if (!a || !b) return null;
  const key = `ice:${aId}:${bId}:${(a.about + a.looking_for + a.interests).length}:${(b.about + b.offering + b.interests).length}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const match = findMatches(aId, { limit: 50 }).find((x) => x.attendee.id === bId);
  const slot = suggestSlot(aId, bId);
  let result = null;

  if (llm.enabled) {
    const schema = z.object({
      why: z.string().describe('Почему им стоит познакомиться — 1–2 предложения, конкретно'),
      icebreaker: z.string().describe('Первое сообщение от лица участника A участнику B, 1–3 предложения, на «вы», без лести'),
      topics: z.array(z.string()).describe('3 темы для разговора'),
    });
    result = await llm.json({
      task: 'icebreaker',
      system: 'Ты — тактичный нетворкинг-ассистент деловой конференции. Помогаешь людям начать полезный разговор.',
      prompt: `Участник A (тот, кто пишет):
${describe(a)}

Участник B (кому пишем):
${describe(b)}

Сигналы алгоритма: ${match?.reasons.join('; ') || 'нет'}`,
      schema,
      effort: 'low',
      maxTokens: 2000,
    });
    if (result) result.engine = 'claude';
  }

  if (!result) {
    const first = b.name.split(' ')[0];
    const topic = match?.shared?.[0] || b.interests[0] || 'ИИ';
    // Строчная только первая буква, и не у аббревиатур: «B2B-продукт», «ML Engineer» сохраняют вид
    const soften = (s) => (/^[A-ZА-ЯЁ]{2}/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));
    const theyOffer = b.offering ? soften(b.offering.split(/[,.;]/)[0].trim()) : '';
    const myRole = a.role ? soften(a.role) : '';
    result = {
      why: match?.reasons.join('. ') || `У вас пересекаются интересы в теме «${topic}».`,
      // Формулировки без рода («вижу», а не «увидел/увидела»): пол собеседника неизвестен
      icebreaker: `Здравствуйте, ${first}! Я ${a.name.split(' ')[0]}${myRole ? `, ${myRole}` : ''}${a.company ? ` в ${a.company}` : ''}. Вижу, что вам близка тема «${topic}»${theyOffer ? `, а ещё вы готовы поделиться опытом: ${theyOffer}` : ''}. Было бы здорово пообщаться 15 минут в перерыве — у меня есть пара вопросов по теме.`,
      topics: [...new Set([...(match?.shared || []), ...b.interests])].slice(0, 3),
      engine: 'offline',
    };
  }
  result.slot = slot;
  cacheSet(key, result);
  return result;
}

const describe = (a) =>
  `${a.name}, ${a.role || 'роль не указана'}${a.company ? ` (${a.company})` : ''}
О себе: ${a.about || '—'}
Ищет: ${a.looking_for || '—'}
Может предложить: ${a.offering || '—'}
Интересы: ${a.interests.join(', ') || '—'}`;

// ---------- запросы на встречу ----------
export function requestMeeting(fromId, toId, message = '') {
  if (fromId === toId) throw new Error('Нельзя назначить встречу с собой');
  const from = getAttendee(fromId);
  const to = getAttendee(toId);
  if (!from || !to) throw new Error('Участник не найден');
  const reverse = get('SELECT * FROM meetings WHERE from_id = ? AND to_id = ?', toId, fromId);
  const slot = suggestSlot(fromId, toId);
  const slotText = slot ? `${hhmm(slot.start)}, ${slot.place}` : '';
  if (reverse && reverse.status === 'pending') {
    run("UPDATE meetings SET status = 'accepted', slot = ? WHERE id = ?", slotText, reverse.id);
    publish('meeting', { type: 'accepted', with: publicProfile(from), slot: slotText }, { to: toId });
    publish('meeting', { type: 'accepted', with: publicProfile(to), slot: slotText }, { to: fromId });
    return { status: 'accepted', mutual: true, slot: slotText };
  }
  run(
    "INSERT INTO meetings(from_id, to_id, message, slot) VALUES (?, ?, ?, ?) ON CONFLICT(from_id, to_id) DO UPDATE SET message = excluded.message, status = 'pending'",
    fromId,
    toId,
    message.slice(0, 600),
    slotText,
  );
  publish('meeting', { type: 'request', from: publicProfile(from), message, slot: slotText }, { to: toId });
  return { status: 'pending', slot: slotText };
}

export function respondMeeting(meetingId, attendeeId, accept) {
  const m = get('SELECT * FROM meetings WHERE id = ?', meetingId);
  if (!m || m.to_id !== attendeeId) throw new Error('Запрос не найден');
  const status = accept ? 'accepted' : 'declined';
  run('UPDATE meetings SET status = ? WHERE id = ?', status, meetingId);
  const me = getAttendee(attendeeId);
  publish('meeting', { type: status, with: publicProfile(me), slot: m.slot }, { to: m.from_id });
  return { status };
}

export function listMeetings(attendeeId) {
  return all('SELECT * FROM meetings WHERE from_id = ? OR to_id = ? ORDER BY created_at DESC', attendeeId, attendeeId).map((m) => {
    const otherId = m.from_id === attendeeId ? m.to_id : m.from_id;
    const other = getAttendee(otherId);
    return { ...m, incoming: m.to_id === attendeeId, other: other ? publicProfile(other) : null };
  });
}
