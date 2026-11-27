// Экспорт личной программы в календарь (iCalendar, RFC 5545) с напоминанием за 5 минут.
import { getEvent, getTalk, getFavorites } from '../db.js';
import { roomName } from './knowledge.js';

const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
const dt = (local) => local.replace(/[-:]/g, '') + '00'; // 2026-11-15T10:50 → 20261115T105000 (плавающее локальное время)

/** Перенос длинных строк по 75 октетов, не разрывая UTF-8 символы. */
export function fold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let current = '';
  let size = 0;
  for (const ch of line) {
    const len = Buffer.byteLength(ch, 'utf8');
    const limit = parts.length ? 74 : 75; // продолжение начинается с пробела
    if (size + len > limit) {
      parts.push(current);
      current = '';
      size = 0;
    }
    current += ch;
    size += len;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

export function buildIcs(talkIds, { attendeeId = 'guest' } = {}) {
  const event = getEvent();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//EventMind//RU', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${esc(event.name)}`];
  for (const id of new Set(talkIds.map(String))) {
    const t = getTalk(id);
    if (!t) continue;
    const speakers = t.speakers.map((s) => s.name).join(', ');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${esc(`${t.id}-${attendeeId}@eventmind`)}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${dt(t.start)}`,
      `DTEND:${dt(t.end)}`,
      `SUMMARY:${esc(t.title)}`,
      `LOCATION:${esc([roomName(t.room_id), event.venue, event.address].filter(Boolean).join(', '))}`,
      `DESCRIPTION:${esc([speakers, t.abstract].filter(Boolean).join('\n\n'))}`,
      'BEGIN:VALARM',
      'TRIGGER:-PT5M',
      'ACTION:DISPLAY',
      `DESCRIPTION:${esc(`Через 5 минут: ${t.title}`)}`,
      'END:VALARM',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

export function icsForAttendee(attendeeId, ids) {
  const list = ids?.length ? ids : getFavorites(attendeeId);
  return buildIcs(list, { attendeeId });
}
