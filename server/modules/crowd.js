// Заполненность залов.
// Прогноз: доля интереса к докладу среди параллельных (по избранному и маршрутам) × ожидаемая явка.
// Факт: отметки «я в зале», масштабированные на долю участников, пользующихся приложением.
// Рекомендации: обмен залами между параллельными докладами, если это снижает риск переполнения.
import { all, get, run, getEvent, getRooms, getTalks, getTalk } from '../db.js';
import { now, hhmm } from '../clock.js';
import { publish } from '../bus.js';
import { invalidateKnowledge } from './knowledge.js';

const PRESENCE = 0.85; // доля участников, которые в момент доклада сидят в залах, а не в холле

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

export function expectedAttendance() {
  const ev = getEvent();
  const inApp = get('SELECT COUNT(*) c FROM attendees').c;
  return Math.max(Number(ev.expected_attendance) || 0, inApp);
}

export function risk(ratio) {
  if (ratio === null) return 'unknown';
  if (ratio > 1) return 'over';
  if (ratio > 0.85) return 'high';
  if (ratio < 0.25) return 'low';
  return 'ok';
}

/** Прогноз и факт по всем докладам в залах. */
export function forecast({ talks = getTalks(), rooms = getRooms() } = {}) {
  const roomById = Object.fromEntries(rooms.map((r) => [r.id, r]));
  const fav = Object.fromEntries(all('SELECT talk_id, COUNT(*) c FROM favorites GROUP BY talk_id').map((r) => [r.talk_id, r.c]));
  const chk = Object.fromEntries(all('SELECT talk_id, COUNT(*) c FROM checkins GROUP BY talk_id').map((r) => [r.talk_id, r.c]));
  const expected = expectedAttendance();
  const inApp = Math.max(1, get('SELECT COUNT(*) c FROM attendees').c);
  const scale = expected / inApp;
  const at = now();

  const inRooms = talks.filter((t) => t.room_id && t.kind !== 'break' && t.kind !== 'networking');
  return inRooms.map((t) => {
    const parallel = inRooms.filter((x) => overlaps(x, t));
    // +1 сглаживание: доклад без избранного всё равно кто-то посетит; keynote весомее
    const weight = (x) => ((fav[x.id] || 0) + 1) * (x.kind === 'keynote' ? 2 : 1);
    const share = weight(t) / parallel.reduce((s, x) => s + weight(x), 0);
    const expectedAudience = Math.round(share * expected * PRESENCE);
    const capacity = roomById[t.room_id]?.capacity || null;
    const isLive = t.start <= at && at < t.end;
    const liveAudience = isLive && chk[t.id] ? Math.round(chk[t.id] * scale) : null;
    const basis = liveAudience ?? expectedAudience;
    const ratio = capacity ? +(basis / capacity).toFixed(2) : null;
    return {
      id: t.id,
      title: t.title,
      kind: t.kind,
      start: t.start,
      end: t.end,
      room_id: t.room_id,
      room: roomById[t.room_id]?.name || '',
      capacity,
      favorites: fav[t.id] || 0,
      checkins: chk[t.id] || 0,
      expected: expectedAudience,
      live: liveAudience,
      ratio,
      risk: risk(ratio),
      isLive,
    };
  });
}

/** Предложения поменять залы местами для параллельных докладов. */
export function swapSuggestions(rows = forecast()) {
  const out = [];
  const seen = new Set();
  for (const a of rows) {
    if (a.risk !== 'over' && a.risk !== 'high') continue;
    for (const b of rows) {
      if (a.id === b.id || !overlaps(a, b) || !a.capacity || !b.capacity || b.capacity <= a.capacity) continue;
      const key = [a.id, b.id].sort().join(':');
      if (seen.has(key)) continue;
      const basisA = a.live ?? a.expected;
      const basisB = b.live ?? b.expected;
      const before = Math.max(basisA / a.capacity, basisB / b.capacity);
      const after = Math.max(basisA / b.capacity, basisB / a.capacity);
      if (after < before - 0.15 && after <= 1.05) {
        seen.add(key);
        out.push({
          a: { id: a.id, title: a.title, room: a.room, expected: basisA, capacity: a.capacity },
          b: { id: b.id, title: b.title, room: b.room, expected: basisB, capacity: b.capacity },
          before: +before.toFixed(2),
          after: +after.toFixed(2),
          note: a.kind === 'workshop' || b.kind === 'workshop' ? 'Один из слотов — воркшоп: проверьте, что в новом зале есть столы и розетки.' : '',
          text: `«${a.title}» ожидает ~${basisA} чел. при вместимости ${a.capacity}, а «${b.title}» — ~${basisB} при ${b.capacity}. Если поменять залы, максимальная загрузка снизится с ${Math.round(before * 100)}% до ${Math.round(after * 100)}%.`,
        });
      }
    }
  }
  return out.sort((x, y) => y.before - y.after - (x.before - x.after));
}

/** Поменять залы двух докладов и подготовить текст объявления. */
export function swapRooms(aId, bId) {
  const a = getTalk(aId);
  const b = getTalk(bId);
  if (!a || !b) throw new Error('Доклад не найден');
  if (!overlaps(a, b)) throw new Error('Доклады идут не одновременно');
  run('UPDATE talks SET room_id = ? WHERE id = ?', b.room_id, a.id);
  run('UPDATE talks SET room_id = ? WHERE id = ?', a.room_id, b.id);
  invalidateKnowledge();
  publish('program', {});
  const rooms = Object.fromEntries(getRooms().map((r) => [r.id, r.name]));
  return {
    announcement: `Смена залов в ${hhmm(a.start)}: «${a.title}» пройдёт в зале «${rooms[b.room_id]}», а «${b.title}» — в зале «${rooms[a.room_id]}». Программа в приложении уже обновлена.`,
  };
}

// ---------- отметки «я в зале» ----------
export function checkin(attendeeId, talkId) {
  const talk = getTalk(talkId);
  if (!talk) throw new Error('Доклад не найден');
  if (!attendeeId) throw new Error('Нужен профиль участника');
  run('INSERT INTO checkins(attendee_id, talk_id, at) VALUES (?, ?, ?) ON CONFLICT(attendee_id) DO UPDATE SET talk_id = excluded.talk_id, at = excluded.at', attendeeId, talkId, now());
  publish('occupancy', { talkId });
  return occupancy(talkId);
}

export function checkout(attendeeId) {
  run('DELETE FROM checkins WHERE attendee_id = ?', attendeeId);
  return { ok: true };
}

export function myCheckin(attendeeId) {
  return get('SELECT talk_id FROM checkins WHERE attendee_id = ?', attendeeId)?.talk_id || null;
}

export function occupancy(talkId) {
  return forecast().find((r) => r.id === talkId) || null;
}

/** Короткая сводка для экрана и приложения: заполненность идущих докладов. */
export function liveOccupancy() {
  return Object.fromEntries(
    forecast()
      .filter((r) => r.isLive)
      .map((r) => [r.room_id, { talkId: r.id, ratio: r.ratio, risk: r.risk, live: r.live, expected: r.expected, capacity: r.capacity }]),
  );
}
