// Персональная программа.
// 1) Релевантность доклада = косинус TF-IDF(интересы, доклад) (+ бонус за избранное).
// 2) Оптимальный набор непересекающихся докладов — weighted interval scheduling (DP, O(n log n)).
// 3) Claude (если доступен) пишет персональные объяснения; состав плана остаётся алгоритмическим,
//    поэтому пересечения по времени исключены гарантированно.
import { z } from 'zod';
import { knowledge, formatTalkLine, roomName } from './knowledge.js';
import { TfIdfIndex } from '../ai/vectors.js';
import { surfaceMap } from '../ai/text.js';
import { llm } from '../ai/llm.js';
import { getAttendee, getFavorites } from '../db.js';
import { hhmm, now, minutesBetween } from '../clock.js';

const MIN_RELEVANCE = 0.05;

/** Weighted interval scheduling: максимум суммарного веса без пересечений. */
export function scheduleBest(items) {
  const sorted = [...items].sort((a, b) => (a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  const n = sorted.length;
  // p[j] — последний интервал, заканчивающийся не позже начала j (бинарный поиск)
  const p = sorted.map((it, j) => {
    let lo = 0, hi = j - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].end <= it.start) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  });
  const dp = new Array(n + 1).fill(0);
  for (let j = 1; j <= n; j++) {
    const take = sorted[j - 1].weight + dp[p[j - 1] + 1];
    dp[j] = Math.max(dp[j - 1], take);
  }
  const chosen = [];
  for (let j = n; j > 0; ) {
    const take = sorted[j - 1].weight + dp[p[j - 1] + 1];
    if (take >= dp[j - 1] && take === dp[j]) {
      chosen.push(sorted[j - 1]);
      j = p[j - 1] + 1;
    } else j--;
  }
  return chosen.reverse();
}

export async function buildAgenda({ attendeeId, interests = '', includePast = false }) {
  const { talks, talkIndex } = knowledge();
  const a = attendeeId ? getAttendee(attendeeId) : null;
  const favorites = new Set(attendeeId ? getFavorites(attendeeId) : []);
  const profileText = [interests, a?.interests?.join(' '), a?.about, a?.looking_for, a?.role].filter(Boolean).join(' ');
  const at = now();

  if (!profileText.trim() && !favorites.size) {
    return { items: [], intro: 'Расскажите о своих интересах — и я соберу программу без пересечений.', engine: 'offline' };
  }

  const qv = talkIndex.vector(profileText || 'ai');
  const candidates = talks
    .filter((t) => t.kind !== 'break' && t.kind !== 'networking')
    .filter((t) => includePast || t.end > at)
    .map((t) => {
      const tv = talkIndex.vectorOf(t.id);
      let rel = 0;
      for (const [term, w] of qv) rel += w * (tv.get(term) || 0);
      const fav = favorites.has(t.id);
      const surface = surfaceMap(profileText, t.title, t.tags.join(' '), t.abstract);
      const matched = [...new Set(TfIdfIndex.sharedTerms(qv, tv, 4).map((x) => surface.get(x) || x))];
      // keynote интересны всем — небольшой бонус
      const weight = rel + (fav ? 1 : 0) + (t.kind === 'keynote' ? 0.04 : 0);
      return { talk: t, start: t.start, end: t.end, weight, relevance: rel, favorite: fav, matched };
    })
    .filter((c) => c.favorite || c.relevance >= MIN_RELEVANCE || c.talk.kind === 'keynote');

  const plan = scheduleBest(candidates);
  const planIds = new Set(plan.map((p) => p.talk.id));

  // Альтернативы — лучшие доклады, пересекающиеся с выбранным
  const items = plan.map((p) => {
    const alts = candidates
      .filter((c) => !planIds.has(c.talk.id) && c.start < p.end && p.start < c.end)
      .sort((x, y) => y.weight - x.weight)
      .slice(0, 2)
      .map((c) => ({ id: c.talk.id, title: c.talk.title, room: roomName(c.talk.room_id), relevance: +c.relevance.toFixed(3) }));
    const reason = p.favorite
      ? 'Вы добавили этот доклад в избранное.'
      : p.matched.length
        ? `Совпадает с вашими интересами: ${p.matched.join(', ')}.`
        : p.talk.kind === 'keynote'
          ? 'Ключевой доклад дня — задаёт контекст всей конференции.'
          : 'Близко к вашему профилю.';
    return {
      id: p.talk.id,
      title: p.talk.title,
      start: p.talk.start,
      end: p.talk.end,
      room: roomName(p.talk.room_id),
      kind: p.talk.kind,
      favorite: p.favorite,
      relevance: +p.relevance.toFixed(3),
      matched: p.matched,
      reason,
      alternatives: alts,
    };
  });

  // Свободные окна ≥ 30 мин — повод для нетворкинга
  const gaps = [];
  for (let i = 1; i < items.length; i++) {
    const gap = minutesBetween(items[i - 1].end, items[i].start);
    if (gap >= 30) gaps.push({ from: items[i - 1].end, to: items[i].start, minutes: gap });
  }

  let intro = items.length
    ? `Собрал ${items.length} ${plural(items.length, 'доклад', 'доклада', 'докладов')} без пересечений по времени.${gaps.length ? ` Есть ${gaps.length} ${plural(gaps.length, 'окно', 'окна', 'окон')} для нетворкинга.` : ''}`
    : 'Не нашёл подходящих докладов среди оставшихся. Попробуйте описать интересы шире.';
  let tips = gaps.map((g) => `${hhmm(g.from)}–${hhmm(g.to)}: свободно ${g.minutes} мин — загляните в «Нетворкинг», там подборка людей для встречи.`);
  let engine = 'offline';

  if (llm.enabled && items.length) {
    const schema = z.object({
      intro: z.string().describe('1–2 предложения: общая логика маршрута для этого участника'),
      reasons: z.array(z.object({ id: z.string(), reason: z.string().describe('Почему этот доклад полезен именно ему, 1 предложение') })),
      tips: z.array(z.string()).describe('До 3 практических советов на день (нетворкинг в окнах, что спросить у спикера и т.п.)'),
    });
    const prompt = `Профиль участника: ${profileText}
Текущее время: ${at.replace('T', ' ')}

Маршрут, подобранный алгоритмом (без пересечений):
${plan.map((p) => formatTalkLine(p.talk, { withAbstract: true })).join('\n')}

Свободные окна: ${gaps.map((g) => `${hhmm(g.from)}–${hhmm(g.to)}`).join(', ') || 'нет'}

Напиши персональные объяснения для каждого доклада (используй те же id), вступление и советы. Пиши по-русски, конкретно, без воды.`;
    const out = await llm.json({
      task: 'agenda',
      system: 'Ты — карьерный и контентный навигатор конференции. Помогаешь участнику извлечь максимум пользы из дня.',
      prompt,
      schema,
      effort: 'low',
      maxTokens: 4000,
    });
    if (out) {
      const byId = Object.fromEntries(out.reasons.map((r) => [r.id, r.reason]));
      for (const it of items) if (byId[it.id]) it.reason = byId[it.id];
      intro = out.intro || intro;
      tips = out.tips?.length ? out.tips : tips;
      engine = 'claude';
    }
  }

  return { items, gaps, intro, tips, engine };
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}
