// Режим спикера: таймер слота, вопросы, опрос и живые субтитры (Web Speech API).
import { $, esc, hhmm, api, live, store, toast, aiMark, plural } from './common.js';

const S = { token: store.get('adminToken', ''), talks: [], talkId: null, now: null, clockOffset: 0, poll: null };
const A = (path, opts = {}) => api(`/api/admin${path}`, { ...opts, token: S.token });

const pad = (n) => String(n).padStart(2, '0');
const parseLocal = (s) => {
  const [d, t] = s.split('T');
  const [y, m, dd] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, m - 1, dd, hh, mm);
};
const eventNow = () => new Date(Date.now() + S.clockOffset);
const talk = () => S.talks.find((t) => t.id === S.talkId);

// ---------- вход ----------
async function login(token) {
  S.token = token;
  try {
    await A('/overview');
  } catch (e) {
    if (e.status === 401) {
      $('#login').classList.remove('hidden');
      $('#app').classList.add('hidden');
      if (token) toast('Неверный токен', { level: 'urgent' });
      return false;
    }
    throw e;
  }
  store.set('adminToken', token);
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  return true;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (await login($('#token').value.trim())) init();
});

// ---------- данные ----------
async function loadBase() {
  const [ev, talks] = await Promise.all([api('/api/event'), api('/api/talks')]);
  S.clockOffset = parseLocal(ev.clock.now) - Date.now() + new Date().getSeconds() * 1000;
  S.talks = talks.filter((t) => t.kind !== 'break' && t.kind !== 'networking');
  const params = new URLSearchParams(location.search);
  if (!S.talkId) {
    const at = ev.clock.now;
    const room = params.get('room');
    S.talkId =
      params.get('talk') ||
      S.talks.find((t) => t.start <= at && at < t.end && (!room || t.room_id === room))?.id ||
      S.talks.find((t) => t.start > at)?.id ||
      S.talks[0]?.id;
  }
  $('#talk').innerHTML = S.talks.map((t) => `<option value="${t.id}" ${t.id === S.talkId ? 'selected' : ''}>${hhmm(t.start)}–${hhmm(t.end)}  ${esc(t.title)}</option>`).join('');
}

// ---------- таймер ----------
function tick() {
  const t = talk();
  const now = eventNow();
  $('#now').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  if (!t) return;
  const start = parseLocal(t.start);
  const end = parseLocal(t.end);
  const box = $('.sp-timer');
  box.classList.remove('is-warn', 'is-last', 'is-over');
  let value, label;
  if (now < start) {
    const s = Math.round((start - now) / 1000);
    value = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
    label = `до начала доклада, слот ${hhmm(t.start)}–${hhmm(t.end)}`;
    $('#timer-bar').style.width = '0%';
  } else {
    const left = Math.round((end - now) / 1000);
    const total = (end - start) / 1000;
    $('#timer-bar').style.width = `${Math.min(100, ((total - Math.max(left, 0)) / total) * 100)}%`;
    if (left >= 0) {
      value = `${pad(Math.floor(left / 60))}:${pad(left % 60)}`;
      label = left <= 60 ? 'последняя минута — время для финального слайда' : left <= 300 ? 'осталось меньше 5 минут: пора к вопросам' : 'до конца слота';
      if (left <= 60) box.classList.add('is-last');
      else if (left <= 300) box.classList.add('is-warn');
    } else {
      const over = -left;
      value = `+${pad(Math.floor(over / 60))}:${pad(over % 60)}`;
      label = 'время слота вышло';
      box.classList.add('is-over');
    }
  }
  $('#timer').textContent = value;
  $('#timer-label').textContent = label;
}

// ---------- вопросы ----------
async function renderQuestions() {
  const qs = (await A(`/questions?talk=${S.talkId}`)).filter((q) => q.status === 'visible');
  $('#q-count').textContent = `${qs.length} ${plural(qs.length, 'вопрос', 'вопроса', 'вопросов')}`;
  $('#questions').innerHTML = qs.length
    ? qs
        .slice(0, 10)
        .map(
          (q) => `<li class="sp-q ${q.pinned ? 'is-pinned' : ''}">
          <div class="sp-q-votes">${q.votes}</div>
          <div>
            <div class="sp-q-text">${esc(q.text)}</div>
            <div class="muted small">${esc(q.author || 'аноним')}${q.duplicate_of ? `, похож на #${q.duplicate_of}` : ''}${q.pinned ? ', сейчас на экране зала' : ''}</div>
            <div class="sp-q-actions">
              <button class="btn btn-small" data-answered="${q.id}">Ответил(а)</button>
              <button class="btn btn-ghost btn-small" data-pin="${q.id}" data-on="${q.pinned ? 0 : 1}">${q.pinned ? 'Убрать с экрана' : 'Показать на экране'}</button>
            </div>
          </div>
        </li>`,
        )
        .join('')
    : '<li class="muted" style="padding:12px 0">Вопросов пока нет. Участники задают их в приложении по QR-коду на экране.</li>';
}

// ---------- опрос ----------
async function renderPoll() {
  const list = await A(`/talks/${S.talkId}/polls`);
  const p = list.find((x) => x.status === 'open') || list.find((x) => x.status === 'closed');
  S.poll = p;
  if (!p) {
    $('#poll').innerHTML = '<p class="muted">Опросов пока нет. Запустите опрос, чтобы оживить зал.</p>';
    return;
  }
  const body =
    p.kind === 'choice'
      ? p.options
          .map((o, i) => {
            const pct = p.total ? Math.round((p.counts[i] / p.total) * 100) : 0;
            return `<div class="sp-poll-opt"><i style="width:${pct}%"></i><span>${esc(o)}</span><span class="tab-num">${pct}%</span></div>`;
          })
          .join('')
      : `<div class="sp-words">${(p.words || []).map((w) => `<span style="font-size:${14 + Math.min(20, w.count * 3)}px">${esc(w.term)}</span>`).join('') || '<span class="muted">Ответов пока нет</span>'}</div>`;
  $('#poll').innerHTML = `<p><b>${esc(p.question)}</b></p>${body}
    <div class="row" style="justify-content:space-between;margin-top:8px"><span class="muted small">${p.total} ${plural(p.total, 'ответ', 'ответа', 'ответов')}, ${p.status === 'open' ? 'идёт сейчас' : 'завершён'}</span>
    <button class="btn btn-ghost btn-small" data-poll-status="${p.id}" data-status="${p.status === 'open' ? 'closed' : 'open'}">${p.status === 'open' ? 'Завершить' : 'Открыть снова'}</button></div>`;
}

async function suggestPolls() {
  const box = $('#poll-suggestions');
  box.innerHTML = '<p class="muted"><span class="spinner"></span> Придумываю вопросы…</p>';
  const list = await A('/polls/suggest', { method: 'POST', body: { talkId: S.talkId } });
  S.suggestions = list;
  box.innerHTML = list
    .map(
      (p, i) => `<div class="sp-sugg"><b>${esc(p.question)}</b>${p.kind === 'choice' ? `<span class="muted small">${p.options.map(esc).join(' / ')}</span>` : '<span class="muted small">ответ одним словом, облако слов</span>'}
      <div class="row" style="margin-top:6px;justify-content:space-between">${aiMark(p.engine)}<button class="btn btn-small" data-launch="${i}">Запустить</button></div></div>`,
    )
    .join('');
}

// ---------- живые субтитры ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
let running = false;
let lastInterimSent = 0;
let demoTimer = null;
const capLines = [];

function showCaption(text, final) {
  if (final) {
    capLines.push(text);
    if (capLines.length > 3) capLines.shift();
  }
  $('#cap-live').innerHTML = capLines.map((l) => `<div>${esc(l)}</div>`).join('') + (!final && text ? `<div class="interim">${esc(text)}</div>` : '');
}

async function sendCaption(text, final) {
  if (!final && Date.now() - lastInterimSent < 400) return;
  if (!final) lastInterimSent = Date.now();
  try {
    await A('/captions', { method: 'POST', body: { talkId: S.talkId, text, final } });
  } catch (e) {
    toast(e.message, { level: 'urgent' });
  }
}

function setCapUi(on) {
  $('#cap-start').classList.toggle('hidden', on);
  $('#cap-stop').classList.toggle('hidden', !on);
  $('#cap-demo').disabled = on;
}

function startCaptions() {
  if (!SR) return toast('Этот браузер не поддерживает распознавание речи — используйте Chrome или Edge', { level: 'urgent' });
  rec = new SR();
  rec.lang = $('#lang').value;
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      const text = r[0].transcript.trim();
      if (!text) continue;
      showCaption(text, r.isFinal);
      sendCaption(text, r.isFinal);
    }
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      running = false;
      setCapUi(false);
      toast('Нет доступа к микрофону. Разрешите его в настройках браузера.', { level: 'urgent' });
    }
  };
  // Распознавание периодически останавливается само — перезапускаем, пока спикер не нажал «Остановить»
  rec.onend = () => running && rec.start();
  running = true;
  rec.start();
  setCapUi(true);
}

async function stopCaptions() {
  running = false;
  rec?.stop();
  clearInterval(demoTimer);
  demoTimer = null;
  setCapUi(false);
  await A('/captions/stop', { method: 'POST', body: { talkId: S.talkId } }).catch(() => {});
}

/** Пример без микрофона: «произносит» описание доклада по словам. */
function demoCaptions() {
  const t = talk();
  const sentences = `${t.abstract} Спасибо за внимание, переходим к вопросам из зала.`.split(/(?<=[.!?])\s+/);
  let si = 0;
  let wi = 0;
  setCapUi(true);
  demoTimer = setInterval(() => {
    const words = sentences[si].split(' ');
    wi = Math.min(words.length, wi + 3);
    const text = words.slice(0, wi).join(' ');
    const final = wi >= words.length;
    showCaption(text, final);
    sendCaption(text, final);
    if (final) {
      si++;
      wi = 0;
      if (si >= sentences.length) stopCaptions();
    }
  }, 700);
}

// ---------- события ----------
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-answered],[data-pin],[data-poll-status],[data-launch]');
  if (!el) return;
  try {
    if (el.dataset.answered) await A(`/questions/${el.dataset.answered}`, { method: 'POST', body: { status: 'answered' } });
    if (el.dataset.pin) await A(`/questions/${el.dataset.pin}`, { method: 'POST', body: { pinned: el.dataset.on === '1' } });
    if (el.dataset.pollStatus) await A(`/polls/${el.dataset.pollStatus}`, { method: 'POST', body: { status: el.dataset.status } });
    if (el.dataset.launch) {
      const p = S.suggestions[Number(el.dataset.launch)];
      await A('/polls', { method: 'POST', body: { talkId: S.talkId, question: p.question, kind: p.kind, options: p.options, status: 'open', engine: p.engine } });
      $('#poll-suggestions').innerHTML = '';
      toast('Опрос запущен: он уже на телефонах участников и на экране зала');
    }
    renderQuestions();
    renderPoll();
  } catch (err) {
    toast(err.message, { level: 'urgent' });
  }
});

$('#talk').addEventListener('change', async (e) => {
  if (running || demoTimer) await stopCaptions();
  S.talkId = e.target.value;
  history.replaceState(null, '', `?talk=${S.talkId}`);
  capLines.length = 0;
  $('#cap-live').innerHTML = '';
  tick();
  renderQuestions();
  renderPoll();
});
$('#poll-suggest').addEventListener('click', () => suggestPolls().catch((e) => toast(e.message, { level: 'urgent' })));
$('#cap-start').addEventListener('click', startCaptions);
$('#cap-stop').addEventListener('click', stopCaptions);
$('#cap-demo').addEventListener('click', demoCaptions);

async function init() {
  await loadBase();
  $('#cap-support').textContent = SR ? 'Распознавание работает в браузере (Chrome/Edge). Разрешите доступ к микрофону.' : 'Этот браузер не поддерживает распознавание речи. Откройте страницу в Chrome или Edge либо используйте «Пример без микрофона».';
  tick();
  setInterval(tick, 1000);
  renderQuestions();
  renderPoll();
  let qt, pt;
  live({
    question: (e) => {
      if (e.talkId !== S.talkId) return;
      clearTimeout(qt);
      qt = setTimeout(renderQuestions, 300);
    },
    poll: (p) => {
      if (p.talk_id !== S.talkId) return;
      clearTimeout(pt);
      pt = setTimeout(renderPoll, 300);
    },
    clock: async () => {
      await loadBase();
      tick();
    },
    program: () => loadBase(),
  });
}

(async () => {
  if (await login(S.token || 'demo').catch(() => false)) init();
})();
