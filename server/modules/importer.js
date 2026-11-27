// Импорт программы: родной формат EventMind и формат schedule.json из pretalx / frab
// (используется на CCC, FOSDEM-подобных и многих open-source конференциях).
import { tx, run, setMeta, getEvent } from '../db.js';
import { toLocalString, parseLocal } from '../clock.js';
import { invalidateKnowledge } from './knowledge.js';
import { invalidateMatching } from './matching.js';

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-zа-я0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'room';

function addMinutes(local, minutes) {
  return toLocalString(new Date(parseLocal(local).getTime() + minutes * 60_000));
}

function durationToMinutes(d) {
  if (typeof d === 'number') return d > 600 ? Math.round(d / 60) : d;
  const parts = String(d || '0:30').split(':').map(Number);
  if (parts.length === 3) return parts[0] * 60 + parts[1] + Math.round(parts[2] / 60);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(d) || 30;
}

const kindFrom = (type = '', title = '') => {
  const s = `${type} ${title}`.toLowerCase();
  if (/keynote|ключев|открыти/.test(s)) return 'keynote';
  if (/workshop|воркшоп|мастер-класс|hands-on/.test(s)) return 'workshop';
  if (/panel|панел|дискусс/.test(s)) return 'panel';
  if (/break|lunch|coffee|перерыв|обед|кофе/.test(s)) return 'break';
  if (/network|нетворк/.test(s)) return 'networking';
  return 'talk';
};

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** pretalx/frab schedule.json → { event, rooms, talks } */
export function fromFrab(json) {
  const conf = json.schedule?.conference;
  if (!conf?.days) throw new Error('Не похоже на schedule.json формата pretalx/frab');
  const rooms = new Map();
  const roomIds = new Set();
  const addRoom = (name, description = '') => {
    if (rooms.has(name)) return rooms.get(name);
    const base = slug(name);
    let id = base;
    let suffix = 1;
    while (roomIds.has(id)) {
      const ending = `-${++suffix}`;
      id = base.slice(0, 40 - ending.length) + ending;
    }
    const room = { id, name, description: stripHtml(description), sort: rooms.size };
    roomIds.add(id);
    rooms.set(name, room);
    return room;
  };
  (conf.rooms || []).forEach((r) => addRoom(r.name, r.description));
  const talks = [];
  for (const day of conf.days) {
    for (const [roomName, events] of Object.entries(day.rooms || {})) {
      addRoom(roomName);
      for (const e of events) {
        const start = e.date ? String(e.date).slice(0, 16) : `${day.date}T${e.start}`;
        talks.push({
          id: `p${e.id ?? e.guid ?? talks.length}`,
          title: e.title,
          abstract: stripHtml([e.subtitle, e.abstract, e.description].filter(Boolean).join('. ')).slice(0, 2000),
          track: e.track || '',
          room_id: rooms.get(roomName).id,
          start,
          end: addMinutes(start, durationToMinutes(e.duration)),
          kind: kindFrom(e.type, e.title),
          level: '',
          tags: [e.track, e.language].filter(Boolean),
          speakers: (e.persons || []).map((p) => ({ name: p.public_name || p.name || p.full_public_name || 'Спикер', bio: stripHtml(p.biography).slice(0, 400) })),
        });
      }
    }
  }
  return {
    event: { name: conf.title, tagline: conf.acronym, date: conf.start, faq: [] },
    rooms: [...rooms.values()],
    talks,
  };
}

function shiftToDate(data, date) {
  const days = [...new Set(data.talks.map((t) => t.start.slice(0, 10)))].sort();
  const base = parseLocal(`${days[0]}T00:00`);
  const target = parseLocal(`${date}T00:00`);
  const shiftDays = Math.round((target - base) / 86_400_000);
  const shift = (s) => toLocalString(new Date(parseLocal(s).getTime() + shiftDays * 86_400_000));
  for (const t of data.talks) {
    t.start = shift(t.start);
    t.end = shift(t.end);
  }
  return data;
}

/** Загрузить программу в БД. replace=true — заменить текущую. */
export function importProgram(input, { shiftToToday = false, keepEvent = false } = {}) {
  let data = input;
  if (input?.schedule?.conference) data = fromFrab(input);
  if (!Array.isArray(data?.talks) || !data.talks.length) throw new Error('В файле нет докладов');
  if (shiftToToday) shiftToDate(data, toLocalString(new Date()).slice(0, 10));

  tx(() => {
    run('DELETE FROM talks');
    run('DELETE FROM rooms');
    (data.rooms || []).forEach((r, i) =>
      run('INSERT INTO rooms(id, name, floor, capacity, description, sort) VALUES (?, ?, ?, ?, ?, ?)', r.id, r.name, r.floor || '', r.capacity || null, r.description || '', r.sort ?? i),
    );
    for (const t of data.talks) {
      run(
        'INSERT INTO talks(id, title, abstract, track, room_id, start, end, kind, level, tags, speakers, summary, transcript) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        String(t.id),
        t.title,
        t.abstract || '',
        t.track || '',
        t.room_id || null,
        t.start,
        t.end,
        t.kind || kindFrom('', t.title),
        t.level || '',
        JSON.stringify(t.tags || []),
        JSON.stringify(t.speakers || []),
        t.summary ? JSON.stringify(t.summary) : null,
        t.transcript || null,
      );
    }
    if (data.event && !keepEvent) setMeta('event', { ...getEvent(), ...data.event, date: data.talks[0].start.slice(0, 10) });
  });
  invalidateKnowledge();
  invalidateMatching();
  return { rooms: (data.rooms || []).length, talks: data.talks.length };
}
