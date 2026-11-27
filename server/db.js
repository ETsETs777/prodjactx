// Хранилище на встроенном в Node.js SQLite (node:sqlite) — без внешних зависимостей.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, floor TEXT, capacity INTEGER,
  description TEXT, sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS talks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, abstract TEXT DEFAULT '', track TEXT DEFAULT '',
  room_id TEXT, start TEXT NOT NULL, end TEXT NOT NULL, kind TEXT DEFAULT 'talk',
  level TEXT DEFAULT '', tags TEXT DEFAULT '[]', speakers TEXT DEFAULT '[]',
  summary TEXT, transcript TEXT
);
CREATE TABLE IF NOT EXISTS attendees (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT DEFAULT '', company TEXT DEFAULT '',
  about TEXT DEFAULT '', looking_for TEXT DEFAULT '', offering TEXT DEFAULT '',
  interests TEXT DEFAULT '[]', contact TEXT DEFAULT '', visible INTEGER DEFAULT 1,
  is_demo INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS favorites (
  attendee_id TEXT NOT NULL, talk_id TEXT NOT NULL, PRIMARY KEY (attendee_id, talk_id)
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, talk_id TEXT NOT NULL, attendee_id TEXT,
  author TEXT DEFAULT '', text TEXT NOT NULL, status TEXT DEFAULT 'visible',
  ai_label TEXT DEFAULT 'ok', ai_reason TEXT DEFAULT '', ai_engine TEXT DEFAULT 'offline',
  duplicate_of INTEGER, topic TEXT DEFAULT '', pinned INTEGER DEFAULT 0, votes INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_questions_talk ON questions(talk_id);
CREATE TABLE IF NOT EXISTS votes (
  question_id INTEGER NOT NULL, attendee_id TEXT NOT NULL, PRIMARY KEY (question_id, attendee_id)
);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT, talk_id TEXT NOT NULL, attendee_id TEXT NOT NULL,
  rating INTEGER NOT NULL, comment TEXT DEFAULT '', sentiment REAL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')), UNIQUE (talk_id, attendee_id)
);
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
  message TEXT DEFAULT '', status TEXT DEFAULT 'pending', slot TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')), UNIQUE (from_id, to_id)
);
CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, level TEXT DEFAULT 'info',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, attendee_id TEXT, question TEXT, answer TEXT,
  engine TEXT, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ai_cache (key TEXT PRIMARY KEY, value TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS polls (
  id INTEGER PRIMARY KEY AUTOINCREMENT, talk_id TEXT NOT NULL, question TEXT NOT NULL,
  kind TEXT DEFAULT 'choice', options TEXT DEFAULT '[]', status TEXT DEFAULT 'draft',
  ai_engine TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id INTEGER NOT NULL, attendee_id TEXT NOT NULL, choice INTEGER, text TEXT DEFAULT '', at TEXT,
  PRIMARY KEY (poll_id, attendee_id)
);
CREATE TABLE IF NOT EXISTS checkins (
  attendee_id TEXT PRIMARY KEY, talk_id TEXT NOT NULL, at TEXT
);
`);

// Миграции для баз, созданных предыдущими версиями
function addColumn(table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
}
// «at» — время по часам мероприятия (с учётом демо-времени) для графиков активности
addColumn('questions', 'at', 'TEXT');
addColumn('feedback', 'at', 'TEXT');
addColumn('chat_log', 'at', 'TEXT');

const stmtCache = new Map();
function stmt(sql) {
  let s = stmtCache.get(sql);
  if (!s) stmtCache.set(sql, (s = db.prepare(sql)));
  return s;
}
export const all = (sql, ...p) => stmt(sql).all(...p).map((r) => ({ ...r }));
export const get = (sql, ...p) => {
  const r = stmt(sql).get(...p);
  return r ? { ...r } : null;
};
export const run = (sql, ...p) => stmt(sql).run(...p);

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

// ---------- meta ----------
export function getMeta(key, fallback = null) {
  const r = get('SELECT value FROM meta WHERE key = ?', key);
  return r ? parse(r.value, fallback) : fallback;
}
export function setMeta(key, value) {
  run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
}

// ---------- кэш AI-результатов ----------
export function cacheGet(key) {
  const r = get('SELECT value FROM ai_cache WHERE key = ?', key);
  return r ? parse(r.value, null) : null;
}
export function cacheSet(key, value) {
  run('INSERT INTO ai_cache(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = datetime(\'now\')', key, JSON.stringify(value));
}
export function cacheDrop(prefix) {
  run('DELETE FROM ai_cache WHERE key LIKE ?', `${prefix}%`);
}

// ---------- доменные выборки ----------
export const getEvent = () => getMeta('event', { name: 'Мероприятие', faq: [] });

export const getRooms = () => all('SELECT * FROM rooms ORDER BY sort, name');

const hydrateTalk = (t) =>
  t && { ...t, tags: parse(t.tags, []), speakers: parse(t.speakers, []), summary: parse(t.summary, null), transcript: undefined, hasTranscript: Boolean(t.transcript) };

export const getTalks = () => all('SELECT * FROM talks ORDER BY start, room_id').map(hydrateTalk);
export const getTalk = (id) => hydrateTalk(get('SELECT * FROM talks WHERE id = ?', id));
export const getTranscript = (id) => get('SELECT transcript FROM talks WHERE id = ?', id)?.transcript || '';

const hydrateAttendee = (a) => a && { ...a, interests: parse(a.interests, []), visible: Boolean(a.visible), is_demo: Boolean(a.is_demo) };
export const getAttendees = () => all('SELECT * FROM attendees ORDER BY created_at').map(hydrateAttendee);
export const getAttendee = (id) => hydrateAttendee(get('SELECT * FROM attendees WHERE id = ?', id));

export const getQuestions = (talkId) =>
  all('SELECT * FROM questions WHERE talk_id = ? ORDER BY pinned DESC, votes DESC, id ASC', talkId);
export const getQuestion = (id) => get('SELECT * FROM questions WHERE id = ?', id);

const hydratePoll = (p) => p && { ...p, options: parse(p.options, []) };
export const getPoll = (id) => hydratePoll(get('SELECT * FROM polls WHERE id = ?', id));
export const getPolls = (talkId) => all('SELECT * FROM polls WHERE talk_id = ? ORDER BY id DESC', talkId).map(hydratePoll);

export const getFavorites = (attendeeId) => all('SELECT talk_id FROM favorites WHERE attendee_id = ?', attendeeId).map((r) => r.talk_id);
