// «Часы мероприятия». Время докладов хранится как локальное 'YYYY-MM-DDTHH:MM'.
// Организатор может включить демо-время (сдвиг), чтобы показать live-функции
// в любое время суток — сдвиг применяется ко всем клиентам и экрану.
import { getMeta, setMeta } from './db.js';

const pad = (n) => String(n).padStart(2, '0');

export function toLocalString(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseLocal(s) {
  const [date, time = '00:00'] = String(s).split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm);
}

export function clockState() {
  return getMeta('clock', { offsetMin: 0, demo: false });
}

export function nowDate() {
  const { offsetMin } = clockState();
  return new Date(Date.now() + (offsetMin || 0) * 60_000);
}

export const now = () => toLocalString(nowDate());

/** Установить демо-время: target = 'YYYY-MM-DDTHH:MM' или null для реального времени. */
export function setDemoTime(target) {
  if (!target) {
    setMeta('clock', { offsetMin: 0, demo: false });
  } else {
    const offsetMin = Math.round((parseLocal(target).getTime() - Date.now()) / 60_000);
    setMeta('clock', { offsetMin, demo: true });
  }
  return clockState();
}

export const minutesBetween = (a, b) => Math.round((parseLocal(b) - parseLocal(a)) / 60_000);
export const hhmm = (s) => String(s).slice(11, 16);

/** Что идёт сейчас и что следующее — по каждому залу. */
export function liveStatus(talks, rooms, at = now()) {
  const byRoom = rooms.map((room) => {
    const list = talks.filter((t) => t.room_id === room.id);
    const current = list.find((t) => t.start <= at && at < t.end) || null;
    const next = list.find((t) => t.start > at) || null;
    return { room, current, next };
  });
  const global = talks.filter((t) => !t.room_id && t.start <= at && at < t.end);
  return { now: at, rooms: byRoom, global };
}
