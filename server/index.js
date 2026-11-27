// EventMind — HTTP API + статика + SSE.
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import { config, ROOT } from './config.js';
import { all, get, run, getEvent, getRooms, getTalks, getTalk, getAttendee, getFavorites, getMeta, setMeta } from './db.js';
import { now, clockState, setDemoTime, liveStatus } from './clock.js';
import { subscribe, publish, onlineCount } from './bus.js';
import { llm } from './ai/llm.js';
import { knowledge, invalidateKnowledge } from './modules/knowledge.js';
import * as concierge from './modules/concierge.js';
import { buildAgenda } from './modules/agenda.js';
import * as matching from './modules/matching.js';
import * as qa from './modules/qa.js';
import * as insights from './modules/insights.js';
import { importProgram } from './modules/importer.js';
import * as polls from './modules/polls.js';
import * as crowd from './modules/crowd.js';
import * as liveMod from './modules/live.js';
import { icsForAttendee } from './modules/calendar.js';
import { seedDemo } from './seed/seed.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '5mb' }));

// Заголовки безопасности: CSP разрешает только свои скрипты и шрифты Google
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
  });
  next();
});

// ---------- утилиты ----------
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const httpError = (status, message) => Object.assign(new Error(message), { status });

const buckets = new Map();
function rateLimit(key, limit, windowMs = 60_000) {
  const t = Date.now();
  const b = buckets.get(key)?.filter((x) => t - x < windowMs) || [];
  if (b.length >= limit) throw httpError(429, 'Слишком много запросов, подождите немного');
  b.push(t);
  buckets.set(key, b);
}

function requireAdmin(req, _res, next) {
  const token = req.get('x-admin-token') || req.query.token;
  if (token !== config.adminToken) return next(httpError(401, 'Нужен токен организатора'));
  next();
}

function lanUrl() {
  if (config.publicUrl) return config.publicUrl.replace(/\/$/, '');
  // Предпочитаем домашние/офисные сети (192.168.*, 10.*) виртуальным адаптерам Docker/WSL (172.*)
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 3 : 2);
  const ips = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254'))
    .map((i) => i.address)
    .sort((a, b) => rank(a) - rank(b));
  return `http://${ips[0] || 'localhost'}:${config.port}`;
}

function sseStart(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  return (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ---------- публичное API ----------
app.get('/api/health', (_req, res) => res.json({ ok: true, ai: llm.enabled ? 'claude' : 'offline', talks: get('SELECT COUNT(*) c FROM talks').c }));

app.get('/api/event', (_req, res) => {
  const event = getEvent();
  res.json({ event, rooms: getRooms(), ai: { provider: llm.enabled ? 'claude' : 'offline', model: llm.enabled ? config.ai.model : null }, clock: { now: now(), ...clockState() }, joinUrl: lanUrl() });
});

app.get('/api/talks', (_req, res) => {
  const counts = Object.fromEntries(all("SELECT talk_id, COUNT(*) c FROM questions WHERE status IN ('visible','answered') GROUP BY talk_id").map((r) => [r.talk_id, r.c]));
  res.json(getTalks().map((t) => ({ ...t, questions: counts[t.id] || 0 })));
});

app.get('/api/talks/:id', (req, res) => {
  const talk = getTalk(req.params.id);
  if (!talk) throw httpError(404, 'Доклад не найден');
  const fb = get('SELECT COUNT(*) n, AVG(rating) avg FROM feedback WHERE talk_id = ?', talk.id);
  const mine = req.query.attendee ? get('SELECT rating, comment FROM feedback WHERE talk_id = ? AND attendee_id = ?', talk.id, req.query.attendee) : null;
  res.json({ ...talk, feedback: { count: fb.n, avg: fb.avg ? +fb.avg.toFixed(2) : null, mine } });
});

app.get('/api/live', (_req, res) => {
  const { talks, rooms } = knowledge();
  res.json(liveStatus(talks, rooms));
});

app.get('/api/stream', (req, res) => subscribe(req, res, { attendeeId: req.query.attendee || null }));

// Профиль участника
app.post('/api/attendees', (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 80);
  if (!name) throw httpError(400, 'Укажите имя');
  const interests = (Array.isArray(b.interests) ? b.interests : String(b.interests || '').split(','))
    .map((x) => str(x, 40))
    .filter(Boolean)
    .slice(0, 12);
  const fields = [name, str(b.role, 80), str(b.company, 80), str(b.about, 600), str(b.looking_for, 400), str(b.offering, 400), JSON.stringify(interests), str(b.contact, 120), b.visible === false ? 0 : 1];
  let id = str(b.id, 64);
  if (id && getAttendee(id)) {
    run('UPDATE attendees SET name = ?, role = ?, company = ?, about = ?, looking_for = ?, offering = ?, interests = ?, contact = ?, visible = ? WHERE id = ?', ...fields, id);
  } else {
    rateLimit(`reg:${req.ip}`, 20);
    id = `u_${crypto.randomUUID().slice(0, 12)}`;
    run('INSERT INTO attendees(name, role, company, about, looking_for, offering, interests, contact, visible, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ...fields, id);
  }
  matching.invalidateMatching();
  res.json(getAttendee(id));
});

app.get('/api/attendees/:id', (req, res) => {
  const a = getAttendee(req.params.id);
  if (!a) throw httpError(404, 'Профиль не найден');
  res.json({ ...a, favorites: getFavorites(a.id) });
});

app.post('/api/attendees/:id/favorites/:talkId', (req, res) => {
  if (!getAttendee(req.params.id)) throw httpError(404, 'Профиль не найден');
  const on = req.body?.on !== false;
  if (on) run('INSERT OR IGNORE INTO favorites(attendee_id, talk_id) VALUES (?, ?)', req.params.id, req.params.talkId);
  else run('DELETE FROM favorites WHERE attendee_id = ? AND talk_id = ?', req.params.id, req.params.talkId);
  matching.invalidateMatching();
  res.json({ favorites: getFavorites(req.params.id) });
});

// AI-консьерж (потоковый ответ)
app.post('/api/chat', async (req, res) => {
  const message = str(req.body?.message, 1000);
  if (!message) throw httpError(400, 'Пустой вопрос');
  rateLimit(`chat:${req.body?.attendeeId || req.ip}`, 12);
  const send = sseStart(res);
  try {
    const result = await concierge.answer(
      { message, history: Array.isArray(req.body?.history) ? req.body.history : [], attendeeId: req.body?.attendeeId },
      (text) => send('delta', { text }),
    );
    const talks = result.refs.map((id) => getTalk(id)).filter(Boolean).map((t) => ({ id: t.id, title: t.title, start: t.start, end: t.end, room_id: t.room_id, kind: t.kind }));
    send('done', { engine: result.engine, refs: talks, text: result.text });
  } catch (e) {
    send('error', { message: e.message });
  }
  res.end();
});

// Персональная программа
app.post('/api/agenda', async (req, res) => {
  rateLimit(`agenda:${req.body?.attendeeId || req.ip}`, 8);
  res.json(await buildAgenda({ attendeeId: req.body?.attendeeId, interests: str(req.body?.interests, 600), includePast: Boolean(req.body?.includePast) }));
});

// Нетворкинг
app.get('/api/match/:id', (req, res) => {
  if (!getAttendee(req.params.id)) throw httpError(404, 'Сначала заполните профиль');
  res.json(matching.findMatches(req.params.id, { limit: 12 }));
});
app.get('/api/match/:id/:other/icebreaker', async (req, res) => {
  rateLimit(`ice:${req.params.id}`, 20);
  const r = await matching.icebreaker(req.params.id, req.params.other);
  if (!r) throw httpError(404, 'Участник не найден');
  res.json(r);
});
app.post('/api/meetings', (req, res) => {
  rateLimit(`meet:${req.body?.from}`, 20);
  res.json(matching.requestMeeting(str(req.body?.from, 64), str(req.body?.to, 64), str(req.body?.message, 600)));
});
app.get('/api/meetings/:id', (req, res) => res.json(matching.listMeetings(req.params.id)));
app.post('/api/meetings/:id/respond', (req, res) => res.json(matching.respondMeeting(Number(req.params.id), str(req.body?.attendeeId, 64), Boolean(req.body?.accept))));

// Q&A
app.get('/api/talks/:id/questions', (req, res) => res.json(qa.listPublic(req.params.id, req.query.attendee)));
app.get('/api/talks/:id/questions/similar', (req, res) => res.json(qa.findSimilar(req.params.id, str(req.query.text, 500)).map((q) => qa.publicQuestion(q, req.query.attendee))));
app.post('/api/talks/:id/questions', async (req, res) => {
  const b = req.body || {};
  const a = b.attendeeId ? getAttendee(b.attendeeId) : null;
  rateLimit(`q:${b.attendeeId || req.ip}`, 6);
  res.json(await qa.submitQuestion({ talkId: req.params.id, text: b.text, attendeeId: a?.id, author: b.anonymous ? '' : a?.name?.split(' ')[0] || str(b.author, 40) }));
});
app.post('/api/questions/:id/vote', (req, res) => res.json(qa.vote(Number(req.params.id), str(req.body?.attendeeId, 64))));

// Отзывы
app.post('/api/talks/:id/feedback', (req, res) => res.json(insights.submitFeedback({ talkId: req.params.id, attendeeId: str(req.body?.attendeeId, 64), rating: req.body?.rating, comment: req.body?.comment })));

app.get('/api/announcements', (_req, res) => res.json(all('SELECT * FROM announcements ORDER BY id DESC LIMIT 20')));

// Живые опросы
app.get('/api/polls/active', (req, res) => res.json(polls.activePolls(req.query.attendee)));
app.get('/api/talks/:id/polls', (req, res) => res.json(polls.listPolls(req.params.id, req.query.attendee).filter((p) => p.status !== 'draft')));
app.post('/api/polls/:id/vote', (req, res) => {
  rateLimit(`poll:${req.body?.attendeeId || req.ip}`, 20);
  res.json(polls.votePoll(Number(req.params.id), str(req.body?.attendeeId, 64), { choice: req.body?.choice, text: req.body?.text }));
});

// «Я в зале», заполненность, субтитры, «я опоздал»
app.post('/api/talks/:id/checkin', (req, res) => {
  if (!getAttendee(str(req.body?.attendeeId, 64))) throw httpError(400, 'Нужен профиль участника');
  res.json(crowd.checkin(str(req.body.attendeeId, 64), req.params.id));
});
app.post('/api/checkout', (req, res) => res.json(crowd.checkout(str(req.body?.attendeeId, 64))));
app.get('/api/occupancy', (_req, res) => res.json(crowd.liveOccupancy()));
app.get('/api/talks/:id/live', (req, res) => {
  const occ = crowd.occupancy(req.params.id);
  res.json({
    captions: liveMod.captionState(req.params.id),
    occupancy: occ && { ratio: occ.ratio, risk: occ.risk, expected: occ.expected, live: occ.live, capacity: occ.capacity },
    checkedIn: req.query.attendee ? crowd.myCheckin(req.query.attendee) === req.params.id : false,
    hasTranscript: Boolean(get("SELECT 1 FROM talks WHERE id = ? AND length(coalesce(transcript, '')) > 200", req.params.id)),
  });
});
app.post('/api/talks/:id/catchup', async (req, res) => {
  rateLimit(`catchup:${req.body?.attendeeId || req.ip}`, 6);
  res.json(await liveMod.catchUp(req.params.id));
});

// Календарь
app.get('/api/attendees/:id/calendar.ics', (req, res) => {
  const ids = str(req.query.ids, 2000).split(',').map((s) => s.trim()).filter(Boolean);
  const name = (getEvent().name || 'event').replace(/[^\wа-яё -]/gi, '').trim().replace(/\s+/g, '-');
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}.ics` });
  res.send(icsForAttendee(req.params.id, ids));
});

// Большой экран
function screenFocusTalk() {
  const { talks, rooms } = knowledge();
  const forced = getMeta('screen', {}).talkId;
  if (forced) return getTalk(forced);
  const live = liveStatus(talks, rooms);
  const main = live.rooms[0]?.current;
  if (main) return main;
  const at = now();
  const recent = talks.filter((t) => t.kind !== 'break' && t.start <= at).reverse();
  return recent.find((t) => get("SELECT 1 FROM questions WHERE talk_id = ? AND status = 'visible'", t.id)) || recent[0] || talks[0];
}

app.get('/api/screen', (_req, res) => {
  const { talks, rooms } = knowledge();
  const focus = screenFocusTalk();
  const questions = focus ? qa.listPublic(focus.id).filter((q) => q.status === 'visible') : [];
  const texts = all("SELECT text FROM questions WHERE status = 'visible' ORDER BY id DESC LIMIT 300").map((r) => r.text);
  const chat = all('SELECT question FROM chat_log ORDER BY id DESC LIMIT 200').map((r) => r.question);
  const poll = focus ? polls.listPolls(focus.id).find((p) => p.status === 'open') || null : null;
  res.json({
    event: getEvent(),
    clock: { now: now(), ...clockState() },
    live: liveStatus(talks, rooms),
    occupancy: crowd.liveOccupancy(),
    focus: focus
      ? { talk: focus, questions: questions.slice(0, 6), pinned: questions.find((q) => q.pinned) || null, total: questions.length, poll, captions: liveMod.captionState(focus.id) }
      : null,
    cloud: insights.topTopics([...texts, ...chat], 28),
    announcements: all('SELECT * FROM announcements ORDER BY id DESC LIMIT 3'),
    stats: { online: onlineCount(), attendees: get('SELECT COUNT(*) c FROM attendees').c, questions: get('SELECT COUNT(*) c FROM questions').c, meetings: get("SELECT COUNT(*) c FROM meetings WHERE status = 'accepted'").c },
    joinUrl: lanUrl(),
  });
});

app.get('/api/qr.svg', async (req, res) => {
  const target = `${lanUrl()}${str(req.query.path || '/', 200).startsWith('/') ? str(req.query.path || '/', 200) : '/'}`;
  const svg = await QRCode.toString(target, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0b10', light: '#ffffff' } });
  res.type('image/svg+xml').send(svg);
});

// ---------- API организатора ----------
const admin = express.Router();
admin.use(requireAdmin);

admin.get('/overview', (_req, res) => res.json({ ...insights.stats(), ai: llm.status(), clock: { now: now(), ...clockState() }, qa: getMeta('qa', { premoderation: false }), screen: getMeta('screen', {}) }));

admin.get('/questions', (req, res) => {
  const rows = req.query.talk ? all('SELECT * FROM questions WHERE talk_id = ? ORDER BY pinned DESC, votes DESC, id', req.query.talk) : all('SELECT * FROM questions ORDER BY id DESC LIMIT 300');
  res.json(rows);
});
admin.post('/questions/:id', (req, res) => res.json(qa.moderate(Number(req.params.id), { status: req.body?.status, pinned: req.body?.pinned })));
admin.get('/talks/:id/digest', async (req, res) => res.json(await qa.digest(req.params.id, { force: req.query.force === '1' })));
admin.get('/talks/:id/comments', (req, res) => res.json(insights.comments(req.params.id)));
admin.post('/talks/:id/summary', async (req, res) => res.json(await insights.summarizeTalk(req.params.id, req.body?.transcript)));

admin.post('/announcements', async (req, res) => {
  let text = str(req.body?.text, 600);
  if (!text) throw httpError(400, 'Пустое объявление');
  const level = req.body?.level === 'urgent' ? 'urgent' : 'info';
  const info = run('INSERT INTO announcements(text, level) VALUES (?, ?)', text, level);
  const a = get('SELECT * FROM announcements WHERE id = ?', Number(info.lastInsertRowid));
  publish('announcement', a);
  res.json(a);
});
admin.post('/announcements/polish', async (req, res) => res.json(await insights.polishAnnouncement(str(req.body?.text, 600))));
admin.delete('/announcements/:id', (req, res) => {
  run('DELETE FROM announcements WHERE id = ?', Number(req.params.id));
  publish('announcement:removed', { id: Number(req.params.id) });
  res.json({ ok: true });
});

admin.post('/clock', (req, res) => {
  const state = setDemoTime(req.body?.time || null);
  publish('clock', { now: now(), ...state });
  res.json({ now: now(), ...state });
});
admin.post('/settings', (req, res) => {
  if (req.body?.premoderation !== undefined) setMeta('qa', { premoderation: Boolean(req.body.premoderation) });
  if (req.body?.expectedAttendance !== undefined) {
    const n = Math.max(0, Math.min(100_000, Math.round(Number(req.body.expectedAttendance) || 0)));
    setMeta('event', { ...getEvent(), expected_attendance: n });
  }
  if (req.body?.screenTalk !== undefined) {
    setMeta('screen', { talkId: req.body.screenTalk || null });
    publish('screen', {});
  }
  res.json({ qa: getMeta('qa', {}), screen: getMeta('screen', {}) });
});

admin.post('/import', async (req, res) => {
  let data = req.body?.data;
  if (req.body?.url) {
    const url = new URL(str(req.body.url, 1000));
    if (!/^https?:$/.test(url.protocol)) throw httpError(400, 'Нужна http(s)-ссылка');
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw httpError(400, `Не удалось скачать: HTTP ${r.status}`);
    data = await r.json();
  }
  if (typeof data === 'string') data = JSON.parse(data);
  const result = importProgram(data, { shiftToToday: Boolean(req.body?.shiftToToday) });
  publish('program', {});
  res.json(result);
});

admin.post('/reset-demo', (_req, res) => {
  const r = seedDemo({ reset: true });
  publish('program', {});
  publish('clock', { now: now(), ...clockState() });
  res.json(r);
});

admin.get('/chat-log', (_req, res) => res.json(all('SELECT * FROM chat_log ORDER BY id DESC LIMIT 200')));

// Опросы
admin.get('/talks/:id/polls', (req, res) => res.json(polls.listPolls(req.params.id)));
admin.post('/polls', (req, res) => {
  const b = req.body || {};
  res.json(polls.createPoll({ talkId: str(b.talkId, 64), question: b.question, kind: b.kind, options: Array.isArray(b.options) ? b.options : [], status: b.status, engine: str(b.engine, 20) }));
});
admin.post('/polls/suggest', async (req, res) => res.json(await polls.suggestPolls(str(req.body?.talkId, 64))));
admin.post('/polls/:id', (req, res) => res.json(polls.setPollStatus(Number(req.params.id), str(req.body?.status, 20))));
admin.delete('/polls/:id', (req, res) => {
  polls.deletePoll(Number(req.params.id));
  res.json({ ok: true });
});

// Залы: прогноз заполненности и обмен залами
admin.get('/crowd', (_req, res) => {
  const rows = crowd.forecast();
  res.json({ expected: crowd.expectedAttendance(), rows, suggestions: crowd.swapSuggestions(rows) });
});
admin.post('/crowd/swap', (req, res) => res.json(crowd.swapRooms(str(req.body?.a, 64), str(req.body?.b, 64))));

// Активность и выгрузки
admin.get('/activity', (_req, res) => res.json(insights.activity()));
admin.get('/export/:file', (req, res) => {
  const what = req.params.file.replace(/\.csv$/, '');
  const body = insights.exportCsv(what);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="eventmind-${what}.csv"` });
  res.send(body);
});

// Живые субтитры (страница спикера)
admin.post('/captions', (req, res) => res.json(liveMod.pushCaption(str(req.body?.talkId, 64), req.body?.text, Boolean(req.body?.final))));
admin.post('/captions/stop', (req, res) => {
  liveMod.stopCaptions(str(req.body?.talkId, 64));
  res.json({ ok: true });
});

admin.post('/report', async (_req, res) => {
  const send = sseStart(res);
  try {
    const r = await insights.report((text) => send('delta', { text }));
    send('done', { engine: r.engine, text: r.text });
  } catch (e) {
    send('error', { message: e.message });
  }
  res.end();
});

app.use('/api/admin', admin);

// ---------- статика ----------
const pub = path.join(ROOT, 'public');
app.use(express.static(pub, { extensions: ['html'] }));
app.get('/admin', (_req, res) => res.sendFile(path.join(pub, 'admin.html')));
app.get('/screen', (_req, res) => res.sendFile(path.join(pub, 'screen.html')));
app.get('/speaker', (_req, res) => res.sendFile(path.join(pub, 'speaker.html')));

app.use('/api', (_req, _res, next) => next(httpError(404, 'Не найдено')));
app.use((err, _req, res, _next) => {
  const status = err.status || (err instanceof SyntaxError ? 400 : 500);
  if (status >= 500) console.error(err);
  if (res.headersSent) return res.end();
  res.status(status).json({ error: err.message || 'Ошибка сервера' });
});

// ---------- запуск ----------
if (!get('SELECT COUNT(*) c FROM talks').c) {
  const r = seedDemo({ reset: true });
  console.log(`Загружено демо-мероприятие: ${r.talks} слотов, ${r.attendees} участников`);
}
invalidateKnowledge();

app.listen(config.port, config.host, () => {
  const ai = llm.status();
  const url = `http://localhost:${config.port}`;
  console.log(`
  ┌──────────────────────────────────────────────────────────┐
     EventMind — AI-копилот мероприятия «${getEvent().name}»
  └──────────────────────────────────────────────────────────┘
   Участник:     ${url}
   Организатор:  ${url}/admin   (токен: ${config.adminToken === 'demo' ? 'demo' : 'из ADMIN_TOKEN'})
   Экран зала:   ${url}/screen
   В сети:       ${lanUrl()}
   AI-движок:    ${ai.provider === 'claude' ? `Claude (${ai.model})` : 'офлайн (добавьте ANTHROPIC_API_KEY для Claude)'}
   Время:        ${now().replace('T', ' ')}${clockState().demo ? ' (демо-время, меняется в /admin)' : ''}
`);
});
