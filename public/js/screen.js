// Экран зала: обновляется по событиям сервера и раз в 15 секунд.
import { $, esc, hhmm, api, live, setRooms, roomColor } from './common.js';

let data = null;
let rooms = [];

const parseLocal = (s) => {
  const [d, t] = s.split('T');
  const [y, m, dd] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, m - 1, dd, hh, mm);
};
const progress = (t, at) => Math.max(0, Math.min(1, (parseLocal(at) - parseLocal(t.start)) / (parseLocal(t.end) - parseLocal(t.start))));

async function load() {
  if (!rooms.length) {
    const ev = await api('/api/event');
    rooms = ev.rooms;
    setRooms(rooms);
  }
  data = await api('/api/screen');
  render();
}

function render() {
  const d = data;
  const at = d.clock.now;
  $('#s-name').textContent = d.event.name;
  $('#s-sub').textContent = [d.event.tagline, d.event.venue].filter(Boolean).join(', ');
  $('#s-clock').textContent = at.slice(11);
  $('#s-url').textContent = d.joinUrl.replace(/^https?:\/\//, '');

  // Залы
  $('#s-rooms').innerHTML = d.live.rooms
    .map(({ room, current, next }) => {
      const t = current || next;
      return `<article class="s-room" style="--room:${roomColor(room.id)}">
        <div class="s-room-name"><span>${esc(room.name)}</span>${current ? `<span class="on-air">в эфире до ${hhmm(current.end)}</span>` : next ? `<span>с ${hhmm(next.start)}</span>` : ''}</div>
        ${t ? `<div class="s-room-title">${esc(t.title)}</div><div class="s-room-speaker">${esc(t.speakers.map((s) => s.name).join(', '))}</div>` : '<div class="s-room-title" style="color:var(--ink-2)">Свободно</div>'}
        ${current ? occHtml(d.occupancy?.[room.id], current.id) : ''}
        ${current && next ? `<div class="s-room-next">Далее в ${hhmm(next.start)}: ${esc(next.title)}</div>` : ''}
        ${current ? `<i class="progress" style="width:calc(${Math.round(progress(current, at) * 100)}% - 0.45em)"></i>` : ''}
      </article>`;
    })
    .join('');

  // Вопросы
  const f = d.focus;
  if (!f) {
    $('#s-qa-head').innerHTML = '';
    $('#s-questions').innerHTML = '';
  } else {
    $('#s-qa-head').innerHTML = `<h2>Вопросы из зала, ${f.total}</h2><b>${esc(f.talk.title)}</b>`;
    $('#s-pinned').innerHTML = f.pinned ? `<div class="s-pinned"><small>Сейчас отвечаем</small><p>${esc(f.pinned.text)}</p></div>` : '';
    $('#s-poll').innerHTML = f.poll ? pollHtml(f.poll) : '';
    const room = f.poll ? (f.pinned ? 1 : 3) : f.pinned ? 4 : 6;
    const list = f.questions.filter((q) => !f.pinned || q.id !== f.pinned.id).slice(0, room);
    renderCaptions(f.talk.id, f.captions);
    const prev = new Set([...document.querySelectorAll('.s-q')].map((el) => el.dataset.id));
    $('#s-questions').innerHTML = list.length
      ? list
          .map(
            (q) => `<li class="s-q" data-id="${q.id}" style="${prev.has(String(q.id)) ? 'animation:none' : ''}">
            <div class="s-q-votes">${q.votes}<small>голосов</small></div>
            <div><div class="s-q-text">${esc(q.text)}</div><div class="s-q-meta">${esc(q.author)}${q.topic ? `, тема: ${esc(q.topic)}` : ''}</div></div>
          </li>`,
          )
          .join('')
      : '<li class="s-empty">Вопросов пока нет. Задайте первый — отсканируйте QR-код справа.</li>';
  }

  // Облако тем
  const max = Math.max(1, ...d.cloud.map((c) => c.count));
  const palette = ['var(--r0)', 'var(--r1)', 'var(--r2)', 'var(--r3)', 'var(--r4)', 'var(--ink)'];
  $('#s-cloud').innerHTML = d.cloud
    .slice(0, 22)
    .map((c, i) => `<span style="font-size:${0.9 + (c.count / max) * 1.5}em;color:${palette[i % palette.length]};opacity:${0.6 + (c.count / max) * 0.4}">${esc(c.term)}</span>`)
    .join('');

  $('#s-stats').innerHTML = `
    <div><b>${d.stats.attendees}</b><span>участников</span></div>
    <div><b>${d.stats.questions}</b><span>вопросов</span></div>
    <div><b>${d.stats.meetings}</b><span>знакомств</span></div>`;

  // Бегущая строка
  const a = d.announcements[0];
  const ticker = $('#s-ticker');
  ticker.className = `s-ticker ${a?.level === 'urgent' ? 'urgent' : ''}`;
  const text = a ? a.text : 'Скачивать ничего не нужно: приложение открывается в браузере по QR-коду. Программа, AI-ассистент, вопросы спикерам и нетворкинг.';
  if (ticker.dataset.text !== text) {
    ticker.dataset.text = text;
    ticker.innerHTML = `<span class="tag">${a?.level === 'urgent' ? 'Срочно' : 'Объявление'}</span><span style="overflow:hidden;flex:1"><span class="run">${esc(text)}</span></span>`;
  }
}

function occHtml(o, talkId) {
  if (!o || o.talkId !== talkId || o.ratio == null) return '';
  const pct = Math.round(o.ratio * 100);
  const text = o.risk === 'over' ? 'зал переполнен' : o.risk === 'high' ? 'мест мало' : `занято ~${pct}% мест`;
  return `<div class="s-occ s-occ-${o.risk}"><span class="s-occ-bar"><i style="width:${Math.min(100, pct)}%"></i></span><span>${text}</span></div>`;
}

function pollHtml(p) {
  const head = `<div class="s-poll-head"><span class="on-air">опрос</span><span>${p.total} ответов</span></div><div class="s-poll-q">${esc(p.question)}</div>`;
  if (p.kind === 'choice') {
    const max = Math.max(1, ...p.counts);
    return `<div class="s-poll">${head}${p.options
      .map((o, i) => {
        const pct = p.total ? Math.round((p.counts[i] / p.total) * 100) : 0;
        return `<div class="s-poll-opt ${p.counts[i] === max && p.total ? 'is-top' : ''}"><i style="width:${pct}%"></i><span>${esc(o)}</span><b>${pct}%</b></div>`;
      })
      .join('')}</div>`;
  }
  const max = Math.max(1, ...(p.words || []).map((w) => w.count));
  return `<div class="s-poll">${head}<div class="s-poll-words">${(p.words || [])
    .slice(0, 18)
    .map((w) => `<span style="font-size:${1 + (w.count / max) * 1.6}em;opacity:${0.55 + (w.count / max) * 0.45}">${esc(w.term)}</span>`)
    .join('')}</div></div>`;
}

let captionTimer;
function renderCaptions(talkId, c) {
  const box = $('#s-captions');
  box.dataset.talk = talkId;
  if (!c || (!c.lines?.length && !c.interim) || c.active === false || c.stopped) {
    box.classList.add('hidden');
    return;
  }
  const last = c.lines?.at(-1) || '';
  box.innerHTML = `${c.interim ? `<span class="prev">${esc(last)}</span> ${esc(c.interim)}` : esc(last)}`;
  box.classList.remove('hidden');
  clearTimeout(captionTimer);
  captionTimer = setTimeout(() => box.classList.add('hidden'), 15_000);
}

let timer;
const refresh = () => {
  clearTimeout(timer);
  timer = setTimeout(() => load().catch(() => {}), 400);
};

live({
  question: refresh,
  poll: refresh,
  occupancy: refresh,
  announcement: refresh,
  'announcement:removed': refresh,
  clock: refresh,
  screen: refresh,
  program: () => ((rooms = []), refresh()),
  caption: (c) => {
    if (data?.focus?.talk.id === c.talkId) renderCaptions(c.talkId, c);
  },
});
load().catch((e) => ($('#s-questions').innerHTML = `<li class="s-empty">Нет связи с сервером: ${esc(e.message)}</li>`));
setInterval(() => load().catch(() => {}), 15_000);
