// Приложение участника EventMind.
import { $, $$, esc, hhmm, api, streamPost, live, setRooms, roomColor, md, toast, initials, plural, store, KIND_LABEL, aiMark } from './common.js';

const state = {
  event: null,
  rooms: [],
  talks: [],
  me: null, // профиль участника
  favorites: new Set(),
  clockOffset: 0,
  demo: false,
  view: 'program',
  roomFilter: new Set(),
  sheetTalk: null,
  chat: store.get('chat', []),
};

const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
const UP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3l5 7H3z"/></svg>';

// ---------- время мероприятия ----------
const pad = (n) => String(n).padStart(2, '0');
const toLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const parseLocal = (s) => {
  const [date, time] = s.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm);
};
const nowLocal = () => toLocal(new Date(Date.now() + state.clockOffset));
function syncClock(clock) {
  state.clockOffset = parseLocal(clock.now) - Date.now() + new Date().getSeconds() * 1000;
  state.demo = clock.demo;
  $('#clock-demo').classList.toggle('hidden', !clock.demo);
}
const progress = (t, at) => Math.max(0, Math.min(1, (parseLocal(at) - parseLocal(t.start)) / (parseLocal(t.end) - parseLocal(t.start))));
const roomName = (id) => state.rooms.find((r) => r.id === id)?.name || 'Общая зона';
const avatarColor = (s) => `var(--r${[...String(s)].reduce((a, c) => a + c.charCodeAt(0), 0) % 5})`;

// ---------- профиль ----------
async function ensureMe() {
  if (state.me) return state.me;
  const me = await api('/api/attendees', { method: 'POST', body: { name: 'Гость', visible: false } });
  setMe(me);
  return me;
}

function setMe(me) {
  state.me = me;
  store.set('me', { id: me.id });
  if (me.favorites) state.favorites = new Set(me.favorites);
  connectLive();
}

async function loadMe() {
  const saved = store.get('me');
  if (!saved?.id) return;
  try {
    const me = await api(`/api/attendees/${saved.id}`);
    state.me = me;
    state.favorites = new Set(me.favorites);
  } catch {
    store.set('me', null);
  }
}

// ---------- загрузка ----------
async function loadEvent() {
  const data = await api('/api/event');
  state.event = data.event;
  state.rooms = data.rooms;
  setRooms(data.rooms);
  syncClock(data.clock);
  $('#event-name').textContent = data.event.name;
  $('#event-meta').textContent = [data.event.venue, data.ai.provider === 'claude' ? 'ассистент на Claude' : 'ассистент в офлайн-режиме'].filter(Boolean).join(', ');
  document.title = `${data.event.name} — EventMind`;
}

async function loadTalks() {
  state.talks = await api('/api/talks');
}

// ---------- «сейчас в залах» ----------
async function loadOccupancy() {
  state.occupancy = await api('/api/occupancy').catch(() => state.occupancy || {});
}

function occLabel(roomId, talkId) {
  const o = state.occupancy?.[roomId];
  if (!o || o.talkId !== talkId || o.ratio == null) return '';
  if (o.risk === 'over') return '<span class="occ occ-over">зал переполнен</span>';
  if (o.risk === 'high') return '<span class="occ occ-high">мест мало</span>';
  return '';
}

function renderNow() {
  const at = nowLocal();
  $('#clock').textContent = at.slice(11);
  const cards = state.rooms.map((room) => {
    const list = state.talks.filter((t) => t.room_id === room.id);
    const cur = list.find((t) => t.start <= at && at < t.end);
    const next = list.find((t) => t.start > at);
    const t = cur || next;
    if (!t) return '';
    return `<button class="now-card" style="--room:${roomColor(room.id)}" data-talk="${t.id}">
      <span class="room" style="--room:${roomColor(room.id)}">${esc(room.name)}</span>
      ${cur ? `<span class="on-air">в эфире до <time>${hhmm(cur.end)}</time></span>` : `<span class="muted small">с <time>${hhmm(next.start)}</time></span>`}
      <span class="t">${esc(t.title)}</span>
      ${cur ? occLabel(room.id, cur.id) : ''}
      ${cur && next ? `<span class="next">Далее в ${hhmm(next.start)}: ${esc(next.title)}</span>` : ''}
      ${cur ? `<i class="progress" style="width:${Math.round(progress(cur, at) * 100)}%"></i>` : ''}
    </button>`;
  });
  const common = state.talks.find((t) => !t.room_id && t.start <= at && at < t.end);
  if (common) {
    cards.unshift(`<button class="now-card" style="--room:var(--rx)" data-talk="${common.id}">
      <span class="room" style="--room:var(--rx)">Для всех</span>
      <span class="on-air">сейчас до <time>${hhmm(common.end)}</time></span>
      <span class="t">${esc(common.title)}</span></button>`);
  }
  $('#now-strip').innerHTML = cards.join('') || '<div class="muted small">Программа на сегодня завершена. Спасибо, что были с нами!</div>';
}

// ---------- программа ----------
function renderRoomFilter() {
  $('#room-filter').innerHTML = state.rooms
    .map((r) => `<button class="chip" style="--room:${roomColor(r.id)}" data-room="${r.id}" aria-pressed="${state.roomFilter.has(r.id)}"><i class="dot"></i>${esc(r.name)}</button>`)
    .join('');
}

function talkRow(t, at) {
  if (t.kind === 'break' || t.kind === 'networking') {
    return `<button class="talk-break" data-talk="${t.id}">${esc(t.title)} <span class="muted small">до ${hhmm(t.end)}</span></button>`;
  }
  const isLive = t.start <= at && at < t.end;
  const fav = state.favorites.has(t.id);
  const speakers = t.speakers.map((s) => s.name).join(', ');
  return `<div class="talk ${isLive ? 'is-live' : ''}" style="--room:${roomColor(t.room_id)}" role="button" tabindex="0" data-talk="${t.id}">
    <div class="talk-title">${esc(t.title)}</div>
    <div class="talk-meta">
      <span class="room" style="--room:${roomColor(t.room_id)}">${esc(roomName(t.room_id))}</span>
      ${speakers ? `<span>${esc(speakers)}</span>` : ''}
      ${t.kind !== 'talk' ? `<span>${KIND_LABEL[t.kind] || ''}</span>` : ''}
      ${isLive ? '<span class="on-air">в эфире</span>' : ''}
    </div>
    <div class="talk-side">
      <button class="star" data-star="${t.id}" aria-pressed="${fav}" aria-label="${fav ? 'Убрать из избранного' : 'В избранное'}">${STAR}</button>
      ${t.questions ? `<span class="qcount">${t.questions} ${plural(t.questions, 'вопрос', 'вопроса', 'вопросов')}</span>` : ''}
    </div>
    ${isLive ? `<i class="progress" style="width:${Math.round(progress(t, at) * 100)}%"></i>` : ''}
  </div>`;
}

function renderProgram() {
  const at = nowLocal();
  const q = $('#search').value.trim().toLowerCase();
  const onlyFav = $('#only-fav').checked;
  const list = state.talks.filter((t) => {
    if (state.roomFilter.size && t.room_id && !state.roomFilter.has(t.room_id)) return false;
    if (state.roomFilter.size && !t.room_id && q) return false;
    if (onlyFav && !state.favorites.has(t.id)) return false;
    if (!q) return true;
    const hay = `${t.title} ${t.abstract} ${t.track} ${t.tags.join(' ')} ${t.speakers.map((s) => `${s.name} ${s.company}`).join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
  if (!list.length) {
    $('#program').innerHTML = `<div class="empty">${onlyFav ? 'В избранном пока пусто — отмечайте доклады звёздочкой.' : 'Ничего не нашлось. Попробуйте другой запрос или спросите ассистента.'}</div>`;
    return;
  }
  const groups = [];
  for (const t of list) {
    const g = groups.at(-1);
    if (g && g.start === t.start) g.items.push(t);
    else groups.push({ start: t.start, items: [t] });
  }
  let needleDone = false;
  const html = [];
  for (const g of groups) {
    if (!needleDone && g.start > at) {
      html.push(`<div class="needle" aria-label="Сейчас ${at.slice(11)}"><span>${at.slice(11)}</span></div>`);
      needleDone = true;
    }
    const past = g.items.every((t) => t.end <= at);
    html.push(`<div class="slot ${past ? 'is-past' : ''}"><time>${hhmm(g.start)}</time><div class="slot-items">${g.items.map((t) => talkRow(t, at)).join('')}</div></div>`);
  }
  $('#program').innerHTML = html.join('');
}

async function toggleFavorite(id) {
  await ensureMe();
  const on = !state.favorites.has(id);
  if (on) askNotifications();
  const r = await api(`/api/attendees/${state.me.id}/favorites/${id}`, { method: 'POST', body: { on } });
  state.favorites = new Set(r.favorites);
  renderProgram();
  if (state.sheetTalk?.id === id) renderSheetHead();
}

// ---------- лист доклада ----------
async function openTalk(id) {
  const talk = await api(`/api/talks/${id}${state.me ? `?attendee=${state.me.id}` : ''}`);
  state.sheetTalk = { ...talk, tab: talk.kind === 'break' ? 'info' : 'questions' };
  $('#sheet').classList.remove('hidden');
  $('#scrim').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  renderSheet();
  $('#sheet').focus?.();
}

function closeSheet() {
  state.sheetTalk = null;
  $('#sheet').classList.add('hidden');
  $('#scrim').classList.add('hidden');
  document.body.style.overflow = '';
}

function renderSheetHead() {
  const t = state.sheetTalk;
  const fav = state.favorites.has(t.id);
  const at = nowLocal();
  const isLive = t.start <= at && at < t.end;
  $('#sheet-head').innerHTML = `
    <div class="sheet-when">
      <time>${hhmm(t.start)}–${hhmm(t.end)}</time>
      <span class="room" style="--room:${roomColor(t.room_id)}">${esc(roomName(t.room_id))}</span>
      ${isLive ? '<span class="on-air">в эфире</span>' : ''}
      <span class="muted small">${KIND_LABEL[t.kind] || ''}${t.level && t.level !== 'Все' ? `, уровень ${esc(t.level)}` : ''}</span>
    </div>
    <h2 id="sheet-title">${esc(t.title)}</h2>
    ${t.speakers.length ? `<div class="speakers">${t.speakers.map((s) => `<div class="speaker"><span class="avatar" style="--av:${avatarColor(s.name)}">${initials(s.name)}</span><div><b>${esc(s.name)}</b><div class="muted small">${esc([s.title, s.company].filter(Boolean).join(', '))}</div></div></div>`).join('')}</div>` : ''}
    ${t.kind !== 'break' && t.kind !== 'networking' ? `<div class="row"><button class="btn btn-ghost btn-small" data-star="${t.id}" aria-pressed="${fav}">${fav ? 'В избранном' : 'Добавить в избранное'}</button></div>` : ''}`;
}

function renderSheet() {
  const t = state.sheetTalk;
  const interactive = t.kind !== 'break' && t.kind !== 'networking';
  $('#sheet').innerHTML = `
    <button class="sheet-grip" data-close aria-label="Закрыть"></button>
    <div id="sheet-head" class="sheet-head"></div>
    <div class="sheet-body">
      ${interactive ? '<div id="sheet-live" class="sheet-live"></div><div id="sheet-polls"></div>' : ''}
      ${t.abstract ? `<p>${esc(t.abstract)}</p>` : ''}
      ${t.summary ? summaryBlock(t.summary) : ''}
      ${interactive ? `<div class="segmented" role="tablist">
        <button role="tab" data-tab="questions" aria-selected="${t.tab === 'questions'}">Вопросы спикеру</button>
        <button role="tab" data-tab="feedback" aria-selected="${t.tab === 'feedback'}">Оценить доклад</button>
      </div><div id="sheet-tab"></div>` : ''}
    </div>`;
  renderSheetHead();
  if (interactive) {
    (t.tab === 'questions' ? renderQuestionsTab : renderFeedbackTab)();
    renderSheetLive();
    renderSheetPolls();
  }
}

// ---------- «я в зале», заполненность, субтитры, «я опоздал» ----------
const RISK_TEXT = { over: 'зал переполнен', high: 'мест мало', ok: 'есть места', low: 'много свободных мест' };

async function renderSheetLive() {
  const t = state.sheetTalk;
  const host = $('#sheet-live');
  if (!t || !host) return;
  const at = nowLocal();
  const isLive = t.start <= at && at < t.end;
  const soon = !isLive && t.start > at && (parseLocal(t.start) - parseLocal(at)) / 60000 <= 15;
  const isPast = t.end <= at;
  let info;
  try {
    info = await api(`/api/talks/${t.id}/live${state.me ? `?attendee=${state.me.id}` : ''}`);
  } catch {
    return;
  }
  if (state.sheetTalk?.id !== t.id) return;
  state.sheetLive = info;
  const occ = info.occupancy;
  const parts = [];
  if (isLive || soon) {
    parts.push(`<div class="live-row">
      <button class="btn btn-small ${info.checkedIn ? '' : 'btn-ghost'}" data-checkin="${t.id}" aria-pressed="${info.checkedIn}">${info.checkedIn ? 'Вы в зале' : 'Я в зале'}</button>
      ${occ?.ratio != null ? `<span class="occ occ-${occ.risk}" title="Оценка по отметкам и избранному">${Math.round(occ.ratio * 100)}% мест, ${RISK_TEXT[occ.risk] || ''}</span>` : ''}
    </div>`);
  }
  parts.push(`<div id="captions" class="captions ${info.captions.active ? '' : 'hidden'}" aria-live="polite">${captionsHtml(info.captions)}</div>`);
  if ((isLive || isPast) && info.hasTranscript) {
    parts.push(`<div><button class="btn btn-ai btn-small" data-catchup="${t.id}">${isLive ? 'Я опоздал — о чём уже говорили?' : 'Кратко: о чём говорили на докладе'}</button><div id="catchup"></div></div>`);
  }
  host.innerHTML = parts.join('');
}

function captionsHtml(c) {
  return `<div class="captions-head"><span class="on-air">субтитры</span><span class="muted small">автоматическое распознавание речи</span></div>
    ${c.lines.map((l) => `<p>${esc(l)}</p>`).join('')}${c.interim ? `<p class="interim">${esc(c.interim)}</p>` : ''}`;
}

async function checkin(talkId) {
  await ensureMe();
  if (state.sheetLive?.checkedIn) await api('/api/checkout', { method: 'POST', body: { attendeeId: state.me.id } });
  else await api(`/api/talks/${talkId}/checkin`, { method: 'POST', body: { attendeeId: state.me.id } });
  toast(state.sheetLive?.checkedIn ? 'Отметка снята' : 'Отметили: вы в зале. Это помогает организаторам следить за заполненностью');
  renderSheetLive();
}

async function catchUp(talkId) {
  const box = $('#catchup');
  box.innerHTML = '<div class="ai-block" style="margin-top:10px"><span class="spinner"></span> Слушаю расшифровку…</div>';
  try {
    const r = await api(`/api/talks/${talkId}/catchup`, { method: 'POST', body: { attendeeId: state.me?.id } });
    box.innerHTML = `<div class="ai-block prose" style="margin-top:10px">
      <div class="row" style="justify-content:space-between;margin-bottom:6px"><b>Что уже прозвучало</b>${aiMark(r.engine)}</div>
      <p>${esc(r.text)}</p>${r.points?.length ? `<ul>${r.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      <p class="small muted">По автоматической расшифровке, ${r.chars} символов.</p></div>`;
  } catch (err) {
    box.innerHTML = `<div class="ai-block" style="margin-top:10px">${esc(err.message)}</div>`;
  }
}

// ---------- опросы ----------
async function renderSheetPolls() {
  const t = state.sheetTalk;
  const host = $('#sheet-polls');
  if (!t || !host) return;
  const list = await api(`/api/talks/${t.id}/polls${state.me ? `?attendee=${state.me.id}` : ''}`).catch(() => []);
  if (state.sheetTalk?.id !== t.id) return;
  const open = list.filter((p) => p.status === 'open');
  const closed = list.filter((p) => p.status === 'closed').slice(0, 1);
  host.innerHTML = [...open, ...closed].map(pollHtml).join('');
}

function pollHtml(p) {
  const voted = p.myVote !== null && p.myVote !== undefined;
  const closed = p.status !== 'open';
  const showResults = voted || closed;
  let body;
  if (p.kind === 'choice') {
    body = `<div class="poll-opts">${p.options
      .map((o, i) => {
        const pct = p.total ? Math.round((p.counts[i] / p.total) * 100) : 0;
        return `<button class="poll-opt ${p.myVote === i ? 'is-mine' : ''}" ${closed ? 'disabled' : ''} data-poll="${p.id}" data-choice="${i}" aria-pressed="${p.myVote === i}">
          ${showResults ? `<i class="poll-bar" style="width:${pct}%"></i>` : ''}
          <span class="poll-label">${esc(o)}</span>${showResults ? `<span class="poll-pct">${pct}%</span>` : ''}
        </button>`;
      })
      .join('')}</div>`;
  } else {
    const max = Math.max(1, ...(p.words || []).map((w) => w.count));
    body = `${closed ? '' : `<form class="poll-words" data-poll-words="${p.id}"><input class="input" name="text" maxlength="40" placeholder="Одно-два слова" value="${voted ? esc(p.myVote) : ''}" /><button class="btn btn-small" type="submit">${voted ? 'Изменить' : 'Ответить'}</button></form>`}
      ${showResults ? `<div class="word-cloud">${(p.words || []).map((w) => `<span style="font-size:${14 + Math.round((w.count / max) * 16)}px">${esc(w.term)}</span>`).join('') || '<span class="muted small">Ответов пока нет</span>'}</div>` : ''}`;
  }
  return `<section class="poll ${closed ? 'is-closed' : ''}" aria-label="Опрос">
    <div class="poll-head"><span class="${closed ? 'muted small' : 'on-air'}">${closed ? 'Опрос завершён' : 'Идёт опрос'}</span><span class="muted small">${p.total} ${plural(p.total, 'ответ', 'ответа', 'ответов')}</span></div>
    <h3 class="poll-q">${esc(p.question)}</h3>
    ${body}
    ${!showResults ? '<div class="muted small">Результаты появятся после ответа</div>' : ''}
  </section>`;
}

async function votePoll(pollId, payload) {
  await ensureMe();
  try {
    await api(`/api/polls/${pollId}/vote`, { method: 'POST', body: { attendeeId: state.me.id, ...payload } });
    await renderSheetPolls();
    loadPollBanner();
  } catch (err) {
    toast(err.message, { level: 'urgent' });
  }
}

async function loadPollBanner() {
  const polls = await api(`/api/polls/active${state.me ? `?attendee=${state.me.id}` : ''}`).catch(() => []);
  const pending = polls.filter((p) => p.myVote === null || p.myVote === undefined);
  const fav = pending.find((p) => state.favorites.has(p.talk_id));
  const p = fav || pending[0];
  const host = $('#poll-banner');
  if (!p) return host.classList.add('hidden');
  const t = state.talks.find((x) => x.id === p.talk_id);
  host.classList.remove('hidden');
  host.style.setProperty('--room', roomColor(t?.room_id));
  host.innerHTML = `<div><span class="on-air">опрос</span> <span class="muted small">${esc(roomName(t?.room_id))}</span><div class="poll-banner-q">${esc(p.question)}</div></div><button class="btn btn-small" data-talk="${p.talk_id}">Ответить</button>`;
}

function summaryBlock(s) {
  return `<div class="ai-block prose">
    <div class="row" style="justify-content:space-between;margin-bottom:6px"><b>Конспект доклада</b>${aiMark(s.engine)}</div>
    ${s.tldr ? `<p>${esc(s.tldr)}</p>` : ''}
    ${s.key_points?.length ? `<ul>${s.key_points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${s.takeaways?.length ? `<p><b>Что применить:</b></p><ul>${s.takeaways.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${s.keywords?.length ? `<p class="small muted">Ключевые слова: ${s.keywords.map(esc).join(', ')}</p>` : ''}
  </div>`;
}

async function renderQuestionsTab() {
  const t = state.sheetTalk;
  const host = $('#sheet-tab');
  host.innerHTML = `
    <form class="ask" id="ask-form">
      <label class="sr-only" for="ask-input">Ваш вопрос</label>
      <textarea id="ask-input" class="input" rows="2" maxlength="500" placeholder="Задайте вопрос спикеру"></textarea>
      <div id="similar"></div>
      <div class="row">
        <button class="btn" type="submit">Отправить вопрос</button>
        <label class="toggle small"><input type="checkbox" id="ask-anon" /> <span>Анонимно</span></label>
      </div>
    </form>
    <ul class="questions" id="questions"><li class="empty"><span class="spinner"></span></li></ul>`;
  await refreshQuestions();
}

async function refreshQuestions() {
  const t = state.sheetTalk;
  if (!t || t.tab !== 'questions' || !$('#questions')) return;
  const list = await api(`/api/talks/${t.id}/questions${state.me ? `?attendee=${state.me.id}` : ''}`);
  $('#questions').innerHTML = list.length
    ? list.map(questionRow).join('')
    : '<li class="empty">Вопросов пока нет. Ваш может стать первым.</li>';
}

function questionRow(q) {
  const flags = [];
  if (q.pinned) flags.push('<span class="q-pinned">на экране зала</span>');
  if (q.status === 'answered') flags.push('<span>отвечен</span>');
  if (q.status === 'pending') flags.push('<span class="q-flag">на модерации</span>');
  if (q.duplicate_of) flags.push(`<span>похож на вопрос #${q.duplicate_of}</span>`);
  return `<li class="q">
    <div>
      <div class="q-text">${esc(q.text)}</div>
      <div class="q-meta"><span>${esc(q.author)}</span>${q.topic ? `<span>тема: ${esc(q.topic)}</span>` : ''}${flags.join('')}</div>
    </div>
    <button class="vote" data-vote="${q.id}" aria-pressed="${q.voted}" aria-label="Поддержать вопрос, сейчас ${q.votes}" ${q.status !== 'visible' ? 'disabled' : ''}>${UP}<span>${q.votes}</span></button>
  </li>`;
}

let similarTimer;
function onAskInput() {
  clearTimeout(similarTimer);
  const text = $('#ask-input').value.trim();
  if (text.length < 12) return ($('#similar').innerHTML = '');
  similarTimer = setTimeout(async () => {
    const list = await api(`/api/talks/${state.sheetTalk.id}/questions/similar?text=${encodeURIComponent(text)}${state.me ? `&attendee=${state.me.id}` : ''}`);
    const strong = list.filter((q) => q.similarity === undefined || true).slice(0, 2);
    $('#similar').innerHTML = strong.length
      ? `<div class="similar">Похожие вопросы уже задали — можно поддержать их, и модератор быстрее их заметит.${strong
          .map((q) => `<div class="similar-item"><span>«${esc(q.text)}»</span><button type="button" class="btn btn-small" data-vote="${q.id}" aria-pressed="${q.voted}">${q.voted ? 'Поддержано' : `Поддержать (${q.votes})`}</button></div>`)
          .join('')}</div>`
      : '';
  }, 450);
}

async function submitQuestion(e) {
  e.preventDefault();
  const text = $('#ask-input').value.trim();
  if (text.length < 5) return toast('Сформулируйте вопрос чуть подробнее');
  await ensureMe();
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const q = await api(`/api/talks/${state.sheetTalk.id}/questions`, { method: 'POST', body: { text, attendeeId: state.me.id, anonymous: $('#ask-anon').checked } });
    $('#ask-input').value = '';
    $('#similar').innerHTML = '';
    toast(q.status === 'pending' ? 'Вопрос отправлен на модерацию' : q.duplicate_of ? `Вопрос опубликован. Он похож на вопрос #${q.duplicate_of} — модератор объединит их` : 'Вопрос опубликован');
    await refreshQuestions();
  } catch (err) {
    toast(err.message, { level: 'urgent' });
  } finally {
    btn.disabled = false;
  }
}

async function vote(id) {
  await ensureMe();
  await api(`/api/questions/${id}/vote`, { method: 'POST', body: { attendeeId: state.me.id } });
  await refreshQuestions();
  if ($('#ask-input')?.value) onAskInput();
}

function renderFeedbackTab() {
  const t = state.sheetTalk;
  const mine = t.feedback?.mine;
  let rating = mine?.rating || 0;
  $('#sheet-tab').innerHTML = `
    <form id="fb-form" class="ask">
      <div class="muted small">${t.feedback?.count ? `Средняя оценка ${t.feedback.avg} по ${t.feedback.count} ${plural(t.feedback.count, 'отзыву', 'отзывам', 'отзывам')}` : 'Отзывов ещё нет'}</div>
      <div class="stars" role="radiogroup" aria-label="Оценка">
        ${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-rate="${n}" aria-pressed="${n <= rating}" aria-label="${n} из 5">${n}</button>`).join('')}
      </div>
      <label class="sr-only" for="fb-comment">Комментарий</label>
      <textarea id="fb-comment" class="input" rows="3" maxlength="1000" placeholder="Что понравилось, чего не хватило? Отзыв увидят только организаторы.">${esc(mine?.comment || '')}</textarea>
      <div class="row"><button class="btn" type="submit">${mine ? 'Обновить отзыв' : 'Отправить отзыв'}</button></div>
    </form>`;
  $$('#fb-form [data-rate]').forEach((b) =>
    b.addEventListener('click', () => {
      rating = Number(b.dataset.rate);
      $$('#fb-form [data-rate]').forEach((x) => x.setAttribute('aria-pressed', String(Number(x.dataset.rate) <= rating)));
    }),
  );
  $('#fb-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!rating) return toast('Поставьте оценку от 1 до 5');
    await ensureMe();
    await api(`/api/talks/${t.id}/feedback`, { method: 'POST', body: { attendeeId: state.me.id, rating, comment: $('#fb-comment').value } });
    toast('Спасибо! Отзыв отправлен');
    state.sheetTalk.feedback = { ...(t.feedback || {}), mine: { rating, comment: $('#fb-comment').value } };
  });
}

// ---------- чат ----------
const SUGGEST = ['Что идёт сейчас?', 'Посоветуй доклады под мои интересы', 'Где и когда обед?', 'Какой пароль от Wi-Fi?', 'Когда выступает Ольга Новикова?', 'Будут ли записи докладов?'];

function talkChip(id) {
  const t = state.talks.find((x) => x.id === id);
  if (!t) return '';
  const at = nowLocal();
  const status = t.start <= at && at < t.end ? '<span class="on-air">в эфире</span>' : '';
  return `<button class="talk-chip" style="--room:${roomColor(t.room_id)}" data-talk="${t.id}"><time>${hhmm(t.start)}–${hhmm(t.end)}</time><span class="talk-chip-body"><b>${esc(t.title)}</b><span class="muted small">${esc(roomName(t.room_id))} ${status}</span></span></button>`;
}

function renderChat() {
  const log = $('#chat-log');
  if (!state.chat.length) {
    log.innerHTML = `<div class="chat-hello">
      <h2>Спросите что угодно о мероприятии</h2>
      <p class="muted">Ассистент знает программу, залы, перерывы и правила площадки. Ответы — только по данным организаторов.</p>
      <div class="suggest">${SUGGEST.map((s) => `<button class="chip" data-ask="${esc(s)}">${esc(s)}</button>`).join('')}</div>
    </div>`;
    return;
  }
  log.innerHTML = state.chat.map(chatMsg).join('');
}

function chatMsg(m) {
  if (m.role === 'user') return `<div class="msg-user">${esc(m.content)}</div>`;
  return `<div class="msg-ai ai-block prose"><div class="ai-head"><b>EventMind</b>${m.engine ? aiMark(m.engine) : '<span class="spinner"></span>'}</div>${md(m.content || '…', talkChip)}</div>`;
}

async function ask(text) {
  text = text.trim();
  if (!text) return;
  if (state.view !== 'chat') show('chat');
  const history = state.chat.slice(-8).map(({ role, content }) => ({ role, content }));
  state.chat.push({ role: 'user', content: text });
  const answer = { role: 'assistant', content: '' };
  state.chat.push(answer);
  renderChat();
  const last = () => $('#chat-log').lastElementChild;
  last().scrollIntoView({ block: 'end', behavior: 'smooth' });
  try {
    await streamPost('/api/chat', { message: text, history, attendeeId: state.me?.id }, (type, data) => {
      if (type === 'delta') {
        answer.content += data.text;
        last().outerHTML = chatMsg(answer);
      } else if (type === 'done') {
        answer.content = data.text;
        answer.engine = data.engine;
        last().outerHTML = chatMsg(answer);
      } else if (type === 'error') throw new Error(data.message);
    });
  } catch (err) {
    answer.content = `Не получилось ответить: ${err.message}`;
    answer.engine = 'offline';
    last().outerHTML = chatMsg(answer);
  }
  state.chat = state.chat.slice(-30);
  store.set('chat', state.chat);
  $('#chat-log').lastElementChild?.scrollIntoView({ block: 'end', behavior: 'smooth' });
}

// ---------- мой день ----------
async function buildDay(e) {
  e?.preventDefault();
  const btn = $('#day-form button[type=submit]');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Собираю маршрут';
  try {
    if (state.me || $('#day-interests').value.trim()) store.set('interests', $('#day-interests').value);
    const plan = await api('/api/agenda', { method: 'POST', body: { attendeeId: state.me?.id, interests: $('#day-interests').value, includePast: $('#day-past').checked } });
    renderDay(plan);
  } catch (err) {
    toast(err.message, { level: 'urgent' });
  } finally {
    btn.disabled = false;
    btn.textContent = 'Собрать маршрут';
  }
}

function renderDay(plan) {
  if (!plan.items.length) {
    $('#day-result').innerHTML = `<div class="ai-block">${esc(plan.intro)}</div>`;
    return;
  }
  const stops = [];
  plan.items.forEach((it, i) => {
    const prev = plan.items[i - 1];
    const gap = prev && plan.gaps.find((g) => g.from === prev.end && g.to === it.start);
    if (gap) {
      stops.push(`<li class="stop gap"><time>${hhmm(gap.from)}</time><div class="stop-line"></div><div class="stop-body">Окно ${gap.minutes} мин: обед, кофе или встреча из раздела «Люди»</div></li>`);
    }
    const talk = state.talks.find((t) => t.id === it.id);
    stops.push(`<li class="stop" style="--room:${roomColor(talk?.room_id)}">
      <time>${hhmm(it.start)}</time>
      <div class="stop-line"></div>
      <div class="stop-body">
        <button class="title" data-talk="${it.id}">${esc(it.title)}</button>
        <span class="room" style="--room:${roomColor(talk?.room_id)}">${esc(it.room)}, до ${hhmm(it.end)}</span>
        <span class="stop-reason">${esc(it.reason)}</span>
        ${it.alternatives.length ? `<span class="stop-alt">В это же время: ${it.alternatives.map((a) => `<button data-talk="${a.id}">${esc(a.title)}</button>`).join(', ')}</span>` : ''}
      </div>
    </li>`);
  });
  $('#day-result').innerHTML = `
    <div class="ai-block prose">
      <div class="row" style="justify-content:space-between;margin-bottom:6px"><b>Ваш маршрут</b>${aiMark(plan.engine)}</div>
      <p>${esc(plan.intro)}</p>
      ${plan.tips?.length ? `<ul>${plan.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
      <div class="row"><button class="btn btn-small" id="day-fav">Добавить маршрут в избранное</button><button class="btn btn-small btn-ghost" data-ics="${plan.items.map((i) => i.id).join(',')}">Скачать в календарь</button></div>
    </div>
    <ol class="route">${stops.join('')}</ol>`;
  $('#day-fav').addEventListener('click', async () => {
    await ensureMe();
    for (const it of plan.items) {
      if (!state.favorites.has(it.id)) await api(`/api/attendees/${state.me.id}/favorites/${it.id}`, { method: 'POST', body: { on: true } });
      state.favorites.add(it.id);
    }
    toast('Маршрут добавлен в избранное');
    renderProgram();
  });
}

// ---------- люди ----------
function profileForm(me = {}) {
  const named = me.name && me.name !== 'Гость';
  return `<div class="pane">
    <h2>${named ? 'Профиль для нетворкинга' : 'Познакомьтесь с нужными людьми'}</h2>
    <p class="muted">Расскажите, кто вы, что ищете и чем можете помочь. AI подберёт собеседников, у которых запросы совпадают с вашими, и подскажет, с чего начать разговор.</p>
    <form id="profile-form">
      <label class="field"><span>Имя и фамилия</span><input class="input" name="name" required maxlength="80" value="${esc(named ? me.name : '')}" /></label>
      <label class="field"><span>Роль</span><input class="input" name="role" maxlength="80" placeholder="ML Engineer, основатель, инвестор…" value="${esc(me.role || '')}" /></label>
      <label class="field"><span>Компания</span><input class="input" name="company" maxlength="80" value="${esc(me.company || '')}" /></label>
      <label class="field"><span>О себе</span><textarea class="input" name="about" rows="2" maxlength="600" placeholder="Чем занимаетесь сейчас">${esc(me.about || '')}</textarea></label>
      <label class="field"><span>Кого или что ищу</span><textarea class="input" name="looking_for" rows="2" maxlength="400" placeholder="Инвестора на pre-seed, опыт внедрения RAG, работу в AI…">${esc(me.looking_for || '')}</textarea></label>
      <label class="field"><span>Чем могу помочь</span><textarea class="input" name="offering" rows="2" maxlength="400" placeholder="Опыт, экспертиза, вакансии, инвестиции…">${esc(me.offering || '')}</textarea></label>
      <label class="field"><span>Интересы</span><input class="input" name="interests" maxlength="300" placeholder="Через запятую: агенты, RAG, медицина" value="${esc((me.interests || []).join(', '))}" /></label>
      <label class="field"><span>Контакт для связи</span><input class="input" name="contact" maxlength="120" placeholder="@telegram" value="${esc(me.contact || '')}" /><small>Покажем только тем, с кем вы договоритесь о встрече.</small></label>
      <label class="toggle field"><input type="checkbox" name="visible" ${me.visible !== false || !named ? 'checked' : ''} /> <span>Показывать мой профиль другим участникам</span></label>
      <div class="row"><button class="btn" type="submit">Сохранить и найти людей</button>${named ? '<button class="btn btn-ghost" type="button" data-cancel-edit>Отмена</button>' : ''}</div>
    </form>
  </div>`;
}

async function renderPeople(edit = false) {
  const host = $('#people');
  const me = state.me;
  if (!me || me.name === 'Гость' || edit) {
    host.innerHTML = profileForm(me || {});
    $('#profile-form').addEventListener('submit', saveProfile);
    $('[data-cancel-edit]')?.addEventListener('click', () => renderPeople());
    return;
  }
  host.innerHTML = `
    <div class="profile-card">
      <span class="avatar" style="--av:${avatarColor(me.name)}">${initials(me.name)}</span>
      <div><b>${esc(me.name)}</b><div class="muted small">${esc([me.role, me.company].filter(Boolean).join(', '))}${me.visible ? '' : ' (профиль скрыт)'}</div></div>
      <button class="btn btn-ghost btn-small" data-edit-profile>Изменить</button>
    </div>
    <div id="inbox" class="inbox"></div>
    <h2 class="section-title">Рекомендуем познакомиться</h2>
    <div class="legend"><span style="--c:var(--r0)">взаимная польза</span><span style="--c:var(--r1)">общие интересы</span><span style="--c:var(--r2)">общий круг тем</span></div>
    <div id="matches"><div class="empty"><span class="spinner"></span></div></div>`;
  $('[data-edit-profile]').addEventListener('click', () => renderPeople(true));
  const [matches, meetings] = await Promise.all([api(`/api/match/${me.id}`), api(`/api/meetings/${me.id}`)]);
  renderInbox(meetings);
  $('#matches').innerHTML = matches.length ? matches.map(personRow).join('') : '<div class="empty">Пока некого предложить — заполните «ищу» и «чем могу помочь» подробнее.</div>';
}

function renderInbox(meetings) {
  const pending = meetings.filter((m) => m.incoming && m.status === 'pending');
  const accepted = meetings.filter((m) => m.status === 'accepted');
  const badge = $('#people-badge');
  badge.textContent = pending.length;
  badge.classList.toggle('hidden', !pending.length);
  $('#inbox').innerHTML = [
    ...pending.map(
      (m) => `<div class="inbox-item"><div><b>${esc(m.other?.name)}</b> хочет познакомиться${m.slot ? `, предлагаемое время: ${esc(m.slot)}` : ''}</div>
      ${m.message ? `<div class="small">«${esc(m.message)}»</div>` : ''}
      <div class="row"><button class="btn btn-small" data-respond="${m.id}" data-accept="1">Принять</button><button class="btn btn-ghost btn-small" data-respond="${m.id}" data-accept="0">Отклонить</button></div></div>`,
    ),
    ...accepted.map(
      (m) => `<div class="inbox-item accepted"><div>Встреча с <b>${esc(m.other?.name)}</b> подтверждена${m.slot ? `: ${esc(m.slot)}` : ''}</div>${m.other?.contact ? `<div class="small">Контакт: ${esc(m.other.contact)}</div>` : ''}</div>`,
    ),
  ].join('');
}

function personRow(m) {
  const p = m.attendee;
  const b = m.breakdown;
  const total = b.complementarity * 0.45 + b.similarity * 0.3 + b.graph * 0.25 || 1;
  const seg = (v, w, c) => `<i style="width:${((v * w) / Math.max(total, 1)) * 100}%;background:${c}"></i>`;
  const status = m.meeting?.status;
  const meetBtn =
    status === 'accepted'
      ? '<span class="on-air" style="color:var(--ok)">Встреча подтверждена</span>'
      : status === 'pending' && m.meeting.outgoing
        ? '<span class="muted small">Запрос отправлен</span>'
        : `<button class="btn btn-small" data-meet="${p.id}">${status === 'pending' ? 'Принять знакомство' : 'Предложить встречу'}</button>`;
  return `<article class="person" data-person="${p.id}">
    <div class="person-head">
      <span class="avatar" style="--av:${avatarColor(p.name)}">${initials(p.name)}</span>
      <div><div class="person-name">${esc(p.name)}</div><div class="muted small">${esc([p.role, p.company].filter(Boolean).join(', '))}</div></div>
      <div class="score" title="Совпадение">${Math.round(m.score * 100)}<small>%</small></div>
    </div>
    <div class="match-bar" aria-hidden="true">${seg(b.complementarity, 0.45, 'var(--r0)')}${seg(b.similarity, 0.3, 'var(--r1)')}${seg(b.graph, 0.25, 'var(--r2)')}</div>
    ${m.reasons.length ? `<ul class="reasons">${m.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <div class="ice" id="ice-${p.id}"></div>
    <div class="row"><button class="btn btn-ai btn-small" data-ice="${p.id}">С чего начать разговор</button>${meetBtn}</div>
  </article>`;
}

async function saveProfile(e) {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = Object.fromEntries(f.entries());
  body.visible = f.get('visible') === 'on';
  body.interests = String(body.interests || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (state.me) body.id = state.me.id;
  const me = await api('/api/attendees', { method: 'POST', body });
  setMe({ ...me, favorites: [...state.favorites] });
  toast('Профиль сохранён');
  if (!$('#day-interests').value) $('#day-interests').value = [...me.interests, me.looking_for].filter(Boolean).join(', ');
  renderPeople();
}

async function showIcebreaker(otherId) {
  const box = $(`#ice-${otherId}`);
  box.innerHTML = '<div class="ai-block"><span class="spinner"></span> Готовлю подсказку…</div>';
  try {
    const r = await api(`/api/match/${state.me.id}/${otherId}/icebreaker`);
    box.innerHTML = `<div class="ai-block prose">
      <div class="row" style="justify-content:space-between;margin-bottom:6px"><b>Почему вам стоит поговорить</b>${aiMark(r.engine)}</div>
      <p>${esc(r.why)}</p>
      <p><b>Первое сообщение:</b> ${esc(r.icebreaker)}</p>
      ${r.topics?.length ? `<p class="small">Темы для разговора: ${r.topics.map(esc).join(', ')}</p>` : ''}
      ${r.slot ? `<p class="small">Удобное время: <time>${hhmm(r.slot.start)}</time>, ${esc(r.slot.title)}</p>` : ''}
      <div class="row"><button class="btn btn-small btn-ghost" data-copy="${esc(r.icebreaker)}">Скопировать текст</button><button class="btn btn-small" data-meet="${otherId}" data-message="${esc(r.icebreaker)}">Отправить с запросом встречи</button></div>
    </div>`;
  } catch (err) {
    box.innerHTML = `<div class="ai-block">${esc(err.message)}</div>`;
  }
}

async function requestMeeting(to, message = '') {
  const r = await api('/api/meetings', { method: 'POST', body: { from: state.me.id, to, message } });
  toast(r.mutual ? `Взаимно! Встреча подтверждена${r.slot ? `: ${r.slot}` : ''}` : 'Запрос на встречу отправлен', { level: r.mutual ? 'ai' : 'info' });
  renderPeople();
}

// ---------- навигация ----------
function show(view) {
  state.view = view;
  document.body.dataset.view = view;
  for (const v of ['program', 'chat', 'day', 'people']) $(`#view-${v}`).classList.toggle('hidden', v !== view);
  $$('.tabbar button').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
  $$('.tabbar button').forEach((b) => b.setAttribute('aria-current', b.dataset.view === view ? 'page' : 'false'));
  if (view === 'chat') {
    renderChat();
    setTimeout(() => $('#chat-input').focus(), 50);
  }
  if (view === 'people') renderPeople();
  if (view === 'day' && !$('#day-interests').value) {
    $('#day-interests').value = store.get('interests', '') || [...(state.me?.interests || []), state.me?.looking_for].filter(Boolean).join(', ');
  }
  history.replaceState(null, '', `#${view}`);
  window.scrollTo({ top: 0 });
}

// ---------- реальное время ----------
let es;
function connectLive() {
  es?.close();
  es = live(
    {
      announcement: (a) => toast(a.text, { level: a.level === 'urgent' ? 'urgent' : 'info', timeout: a.level === 'urgent' ? 15000 : 8000 }),
      poll: (p) => {
        if (state.sheetTalk?.id === p.talk_id) renderSheetPolls();
        clearTimeout(state.pollTimer);
        state.pollTimer = setTimeout(loadPollBanner, 400);
      },
      caption: (c) => {
        if (state.sheetTalk?.id !== c.talkId) return;
        const box = $('#captions');
        if (!box) return;
        box.classList.toggle('hidden', Boolean(c.stopped));
        box.innerHTML = captionsHtml(c);
      },
      occupancy: (o) => {
        if (state.sheetTalk?.id === o.talkId) {
          clearTimeout(state.occTimer);
          state.occTimer = setTimeout(renderSheetLive, 800);
        }
      },
      question: (e) => {
        if (state.sheetTalk?.id === e.talkId) refreshQuestions();
        const t = state.talks.find((x) => x.id === e.talkId);
        if (t && e.status === 'visible' && e.question && !t._seen?.has(e.id)) {
          t._seen ??= new Set();
          t._seen.add(e.id);
        }
      },
      meeting: (e) => {
        if (e.type === 'request') toast(`${e.from.name} хочет познакомиться`, { level: 'ai', timeout: 10000, action: { label: 'Открыть', run: () => show('people') } });
        if (e.type === 'accepted') toast(`${e.with.name} принял(а) приглашение${e.slot ? `: ${e.slot}` : ''}`, { level: 'ai', timeout: 10000 });
        if (e.type === 'declined') toast(`${e.with.name} сейчас не может встретиться`);
        if (state.view === 'people') renderPeople();
        else api(`/api/meetings/${state.me.id}`).then((m) => renderInboxBadge(m));
      },
      clock: (c) => {
        syncClock(c);
        renderNow();
        renderProgram();
      },
      program: async () => {
        await loadEvent();
        await loadTalks();
        renderRoomFilter();
        renderNow();
        renderProgram();
      },
    },
    state.me?.id,
  );
}

function renderInboxBadge(meetings) {
  const n = meetings.filter((m) => m.incoming && m.status === 'pending').length;
  $('#people-badge').textContent = n;
  $('#people-badge').classList.toggle('hidden', !n);
}

// ---------- события интерфейса ----------
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-star],[data-talk],[data-vote],[data-close],[data-tab],[data-ask],[data-room],[data-ice],[data-meet],[data-respond],[data-copy],[data-checkin],[data-catchup],[data-poll],[data-ics],.tabbar button');
  if (!el) return;
  try {
    if (el.dataset.checkin) return await checkin(el.dataset.checkin);
    if (el.dataset.catchup) return await catchUp(el.dataset.catchup);
    if (el.dataset.poll) return await votePoll(Number(el.dataset.poll), { choice: Number(el.dataset.choice) });
    if (el.dataset.ics !== undefined) return await downloadIcs(el.dataset.ics);
    if (el.dataset.star) {
      e.stopPropagation();
      return await toggleFavorite(el.dataset.star);
    }
    if (el.dataset.vote) return await vote(Number(el.dataset.vote));
    if (el.dataset.talk) return await openTalk(el.dataset.talk);
    if (el.dataset.close !== undefined) return closeSheet();
    if (el.dataset.tab) {
      state.sheetTalk.tab = el.dataset.tab;
      return renderSheet();
    }
    if (el.dataset.ask) return ask(el.dataset.ask);
    if (el.dataset.room) {
      state.roomFilter.has(el.dataset.room) ? state.roomFilter.delete(el.dataset.room) : state.roomFilter.add(el.dataset.room);
      renderRoomFilter();
      return renderProgram();
    }
    if (el.dataset.ice) return await showIcebreaker(el.dataset.ice);
    if (el.dataset.meet) return await requestMeeting(el.dataset.meet, el.dataset.message || '');
    if (el.dataset.respond) {
      await api(`/api/meetings/${el.dataset.respond}/respond`, { method: 'POST', body: { attendeeId: state.me.id, accept: el.dataset.accept === '1' } });
      return renderPeople();
    }
    if (el.dataset.copy) {
      await navigator.clipboard?.writeText(el.dataset.copy);
      return toast('Текст скопирован');
    }
    if (el.dataset.view) return show(el.dataset.view);
  } catch (err) {
    toast(err.message, { level: 'urgent' });
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.sheetTalk) closeSheet();
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.talk[role=button]')) {
    e.preventDefault();
    openTalk(e.target.dataset.talk);
  }
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'ask-input') onAskInput();
});
document.addEventListener('submit', (e) => {
  if (e.target.id === 'ask-form') submitQuestion(e);
  if (e.target.dataset.pollWords) {
    e.preventDefault();
    const text = new FormData(e.target).get('text');
    votePoll(Number(e.target.dataset.pollWords), { text });
  }
});

// ---------- календарь и напоминания ----------
async function downloadIcs(ids) {
  await ensureMe();
  const list = ids || [...state.favorites].join(',');
  if (!list) return toast('Сначала добавьте доклады в избранное');
  location.href = `/api/attendees/${state.me.id}/calendar.ics?ids=${encodeURIComponent(list)}`;
}

function askNotifications() {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
}

function checkReminders() {
  const at = nowLocal();
  const reminded = new Set(store.get('reminded', []));
  for (const id of state.favorites) {
    const t = state.talks.find((x) => x.id === id);
    if (!t || reminded.has(t.id) || t.start <= at) continue;
    const mins = Math.round((parseLocal(t.start) - parseLocal(at)) / 60000);
    if (mins > 5) continue;
    reminded.add(t.id);
    const text = `Через ${mins} мин: «${t.title}», ${roomName(t.room_id)}`;
    toast(text, { level: 'ai', timeout: 15000, action: { label: 'Открыть', run: () => openTalk(t.id) } });
    if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
      try {
        new Notification('Скоро начнётся доклад', { body: text, tag: t.id, icon: '/icon.svg' });
      } catch {
        /* мобильные браузеры показывают уведомления только из service worker */
      }
    }
  }
  store.set('reminded', [...reminded]);
}

// ---------- офлайн ----------
function setNet() {
  $('#net').classList.toggle('hidden', navigator.onLine);
}
window.addEventListener('online', setNet);
window.addEventListener('offline', setNet);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
$('#scrim').addEventListener('click', closeSheet);
window.addEventListener('hashchange', () => {
  const v = location.hash.slice(1);
  if (['program', 'chat', 'day', 'people'].includes(v) && v !== state.view) show(v);
});
$('#search').addEventListener('input', renderProgram);
$('#only-fav').addEventListener('change', renderProgram);
$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#chat-input').value;
  $('#chat-input').value = '';
  ask(v);
});
$('#day-form').addEventListener('submit', buildDay);

// ---------- старт ----------
(async function init() {
  try {
    await Promise.all([loadEvent(), loadMe()]);
    await loadTalks();
  } catch (err) {
    $('#program').innerHTML = `<div class="empty">Не удалось загрузить программу: ${esc(err.message)}. Проверьте подключение к Wi-Fi площадки.</div>`;
    return;
  }
  renderRoomFilter();
  await loadOccupancy();
  renderNow();
  renderProgram();
  connectLive();
  loadPollBanner();
  setNet();
  if (state.me) api(`/api/meetings/${state.me.id}`).then(renderInboxBadge).catch(() => {});
  const initial = location.hash.slice(1);
  if (['chat', 'day', 'people'].includes(initial)) show(initial);
  document.body.dataset.view = state.view;
  checkReminders();
  // Перерисовка «живых» элементов раз в 20 секунд
  setInterval(async () => {
    await loadOccupancy();
    renderNow();
    checkReminders();
    if (state.view === 'program' && !$('#search').matches(':focus')) renderProgram();
  }, 20_000);
})();
