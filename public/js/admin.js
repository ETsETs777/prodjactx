// Панель организатора EventMind.
import { $, $$, esc, hhmm, api, streamPost, live, setRooms, roomColor, md, toast, store, aiMark, plural } from './common.js';

const S = {
  token: store.get('adminToken', ''),
  section: 'overview',
  event: null,
  rooms: [],
  talks: [],
  overview: null,
  qaTalk: null,
  qaFilter: 'all',
  report: '',
};

const TITLES = { overview: 'Обзор', qa: 'Вопросы и опросы', crowd: 'Залы и заполненность', announce: 'Объявления', program: 'Программа и конспекты', report: 'Итоговый отчёт', settings: 'Настройки' };
const LABELS = { ok: 'норма', duplicate: 'дубликат', toxic: 'грубость', spam: 'спам', offtopic: 'не по теме' };
const STATUS = { visible: 'опубликован', pending: 'на модерации', hidden: 'скрыт', answered: 'отвечен' };

const A = (path, opts = {}) => api(`/api/admin${path}`, { ...opts, token: S.token });
const roomName = (id) => S.rooms.find((r) => r.id === id)?.name || 'Общая зона';
const talkById = (id) => S.talks.find((t) => t.id === id);

// ---------- вход ----------
async function login(token) {
  S.token = token;
  try {
    S.overview = await A('/overview');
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

// ---------- общие данные ----------
async function loadBase() {
  const [ev, talks] = await Promise.all([api('/api/event'), api('/api/talks')]);
  S.event = ev.event;
  S.rooms = ev.rooms;
  S.talks = talks;
  setRooms(ev.rooms);
  $('#ev-name').textContent = ev.event.name;
  setClock(ev.clock);
}

function setClock(c) {
  $('#clock').textContent = c.now.slice(11);
  $('#clock-demo').classList.toggle('hidden', !c.demo);
  S.clock = c;
}

function renderAiStatus(ai) {
  $('#ai-status').innerHTML =
    ai.provider === 'claude'
      ? `<b>AI: Claude</b>${esc(ai.model)}<br>${ai.calls} вызовов, ${Math.round((ai.inputTokens + ai.outputTokens) / 1000)}k токенов${ai.cacheReadTokens ? `, из кэша ${Math.round(ai.cacheReadTokens / 1000)}k` : ''}${ai.errors ? `<br><span style="color:var(--live)">ошибок: ${ai.errors}</span>` : ''}`
      : `<b>AI: офлайн-режим</b>TF-IDF, графовый подбор и эвристики. Для генерации текста добавьте ANTHROPIC_API_KEY.${ai.disabledReason ? `<br><span style="color:var(--live)">${esc(ai.disabledReason)}</span>` : ''}`;
}

function setPendingBadge(n) {
  $('#pending-badge').textContent = n;
  $('#pending-badge').classList.toggle('hidden', !n);
}

// ---------- обзор ----------
// ---------- графики (inline SVG, без библиотек) ----------
const SERIES = [
  ['questions', 'Вопросы спикерам', 'var(--c1)'],
  ['chat', 'Вопросы ассистенту', 'var(--c2)'],
  ['feedback', 'Отзывы', 'var(--c3)'],
  ['polls', 'Голоса в опросах', 'var(--c4)'],
];

const niceMax = (v) => {
  if (v <= 5) return 5;
  const p = 10 ** Math.floor(Math.log10(v));
  return Math.ceil(v / p / (v / p > 5 ? 2 : 1)) * p * (v / p > 5 ? 2 : 1);
};

function topRounded(x, y, w, h, r = 4) {
  r = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function activityChart(buckets) {
  const W = 720, H = 230, pl = 34, pr = 8, pt = 12, pb = 26;
  const totals = buckets.map((b) => SERIES.reduce((s, [k]) => s + b[k], 0));
  const max = niceMax(Math.max(1, ...totals));
  const iw = W - pl - pr, ih = H - pt - pb;
  const step = iw / buckets.length;
  const bw = Math.max(4, Math.min(22, step * 0.62));
  const y = (v) => pt + ih - (v / max) * ih;
  const grid = [0, max / 2, max]
    .map((v) => `<line x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}" class="viz-grid"/><text x="${pl - 6}" y="${y(v) + 4}" class="viz-tick" text-anchor="end">${v}</text>`)
    .join('');
  const bars = buckets
    .map((b, i) => {
      const x = pl + i * step + (step - bw) / 2;
      let base = 0;
      const top = SERIES.filter(([k]) => b[k] > 0).at(-1)?.[0];
      const segs = SERIES.map(([k, , color]) => {
        if (!b[k]) return '';
        const y0 = y(base + b[k]);
        const h = y(base) - y0;
        base += b[k];
        const gap = base > b[k] ? 2 : 0; // 2px разрыв между сегментами стека
        const hh = Math.max(1, h - gap);
        return k === top ? `<path d="${topRounded(x, y0, bw, hh)}" fill="${color}"/>` : `<rect x="${x}" y="${y0}" width="${bw}" height="${hh}" fill="${color}"/>`;
      }).join('');
      const label = b.t.endsWith(':00') ? `<text x="${x + bw / 2}" y="${H - 8}" class="viz-tick" text-anchor="middle">${b.t}</text>` : '';
      return `${segs}${label}<rect class="viz-hit" x="${pl + i * step}" y="${pt}" width="${step}" height="${ih}" data-i="${i}"/>`;
    })
    .join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="viz-svg" role="img" aria-label="Активность участников по 15-минутным интервалам">${grid}${bars}</svg>`;
}

function ratingChart(ratings) {
  const W = 320, H = 170, pl = 8, pr = 8, pt = 22, pb = 26;
  const max = Math.max(1, ...ratings);
  const step = (W - pl - pr) / 5;
  const bw = step * 0.56;
  const ih = H - pt - pb;
  return `<svg viewBox="0 0 ${W} ${H}" class="viz-svg" role="img" aria-label="Распределение оценок докладов">
    <line x1="${pl}" x2="${W - pr}" y1="${pt + ih}" y2="${pt + ih}" class="viz-grid"/>
    ${ratings
      .map((n, i) => {
        const h = (n / max) * ih;
        const x = pl + i * step + (step - bw) / 2;
        return `${n ? `<path d="${topRounded(x, pt + ih - h, bw, h)}" fill="var(--c1)"/>` : ''}
        <text x="${x + bw / 2}" y="${pt + ih - h - 6}" class="viz-val" text-anchor="middle">${n}</text>
        <text x="${x + bw / 2}" y="${H - 8}" class="viz-tick" text-anchor="middle">${i + 1} ★</text>`;
      })
      .join('')}
  </svg>`;
}

function bindTooltip(host, buckets) {
  const tip = host.querySelector('.viz-tip');
  host.querySelectorAll('.viz-hit').forEach((r) => {
    const show = () => {
      const b = buckets[Number(r.dataset.i)];
      tip.innerHTML = `<b>${b.t}</b>${SERIES.map(([k, name, color]) => `<div><i style="background:${color}"></i>${name}<span>${b[k]}</span></div>`).join('')}`;
      tip.hidden = false;
      const box = host.getBoundingClientRect();
      const rb = r.getBoundingClientRect();
      const left = rb.left - box.left + rb.width / 2;
      tip.style.left = `${Math.min(Math.max(left, 90), box.width - 90)}px`;
    };
    r.addEventListener('mouseenter', show);
    r.addEventListener('focus', show);
    r.addEventListener('mouseleave', () => (tip.hidden = true));
  });
}

async function renderOverview() {
  const [o, act] = await Promise.all([A('/overview'), A('/activity')]);
  S.overview = o;
  S.activity = act;
  renderAiStatus(o.ai);
  setPendingBadge(o.totals.pending);
  const t = o.totals;
  const maxTopic = Math.max(1, ...o.topics.map((x) => x.count));
  const rows = [...o.perTalk].sort((a, b) => a.start.localeCompare(b.start));
  const at = S.clock.now;
  const liveNow = S.talks.filter((x) => x.room_id && x.start <= at && at < x.end);
  $('#sec-overview').innerHTML = `
    <div class="kpis">
      <div class="kpi"><b>${t.attendees}</b><span>участников</span><span class="sub">${t.online} онлайн сейчас</span></div>
      <div class="kpi"><b>${t.questions}</b><span>вопросов</span><span class="sub">${t.votes} голосов</span></div>
      <div class="kpi"><b>${t.pending}</b><span>ждут модерации</span><span class="sub">AI отфильтровал ${t.flagged}</span></div>
      <div class="kpi"><b>${t.avgRating || '—'}</b><span>средняя оценка</span><span class="sub">${t.feedback} ${plural(t.feedback, 'отзыв', 'отзыва', 'отзывов')}</span></div>
      <div class="kpi"><b>${t.meetings}</b><span>запросов на встречу</span><span class="sub">${t.meetingsAccepted} подтверждено</span></div>
      <div class="kpi"><b>${t.chats}</b><span>вопросов ассистенту</span></div>
    </div>
    <div class="grid-charts">
      <div class="panel">
        <div class="panel-head"><h2>Активность по времени</h2><button class="btn btn-ghost btn-small" id="act-table-toggle" aria-pressed="false">Таблица</button></div>
        <div class="legend">${SERIES.map(([, name, color]) => `<span><i style="background:${color}"></i>${name}</span>`).join('')}</div>
        <div class="viz" id="act-viz">${activityChart(act.buckets)}<div class="viz-tip" hidden></div></div>
        <div class="table-wrap hidden" id="act-table"><table><thead><tr><th>Время</th>${SERIES.map(([, n]) => `<th class="num">${n}</th>`).join('')}</tr></thead>
          <tbody>${act.buckets.map((b) => `<tr><td class="num">${b.t}</td>${SERIES.map(([k]) => `<td class="num">${b[k]}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      </div>
      <div class="panel">
        <h2>Оценки докладов</h2>
        <div class="viz">${ratingChart(act.ratings)}</div>
        <p class="muted small">Всего ${t.feedback} ${plural(t.feedback, 'отзыв', 'отзыва', 'отзывов')}, средняя ${t.avgRating || '—'}.</p>
      </div>
    </div>
    <div class="grid-2">
      <div class="panel">
        <h2>Сейчас в залах</h2>
        ${liveNow.length ? liveNow.map((x) => `<div class="title-cell" style="--room:${roomColor(x.room_id)};margin:8px 0">${esc(x.title)}<div class="muted small">${esc(roomName(x.room_id))}, до ${hhmm(x.end)}, вопросов: ${x.questions}</div></div>`).join('') : '<p class="muted">В залах пауза.</p>'}
      </div>
      <div class="panel">
        <h2>О чём спрашивают участники</h2>
        <p class="muted small">Темы из вопросов спикерам и обращений к ассистенту — сигнал, чего не хватает в программе и навигации.</p>
        <div class="cloud">${o.topics.map((x) => `<span style="font-size:${13 + Math.round((x.count / maxTopic) * 15)}px;opacity:${0.55 + (x.count / maxTopic) * 0.45}">${esc(x.term)}</span>`).join('')}</div>
      </div>
    </div>
    <div class="panel">
      <h2>Доклады</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Время</th><th>Доклад</th><th class="num">В избранном</th><th class="num">Вопросы</th><th class="num">Голоса</th><th class="num">Отзывы</th><th class="num">Оценка</th><th class="num">Тональность</th></tr></thead>
        <tbody>${rows
          .map(
            (r) => `<tr>
          <td class="num">${hhmm(r.start)}</td>
          <td><div class="title-cell" style="--room:${roomColor(talkById(r.id)?.room_id)}">${esc(r.title)}<div class="muted small">${esc(r.speakers)}</div></div></td>
          <td class="num">${r.favorites}</td><td class="num">${r.questions}</td><td class="num">${r.votes}</td><td class="num">${r.feedback}</td>
          <td class="num">${r.rating ?? '—'}</td><td class="num" style="color:${r.sentiment > 0.2 ? 'var(--ok)' : r.sentiment < -0.1 ? 'var(--live)' : 'inherit'}">${r.sentiment ?? '—'}</td>
        </tr>`,
          )
          .join('')}</tbody>
      </table></div>
    </div>`;
  bindTooltip($('#act-viz'), act.buckets);
  $('#act-table-toggle').addEventListener('click', (e) => {
    const on = e.target.getAttribute('aria-pressed') !== 'true';
    e.target.setAttribute('aria-pressed', String(on));
    e.target.textContent = on ? 'График' : 'Таблица';
    $('#act-viz').classList.toggle('hidden', on);
    $('#act-table').classList.toggle('hidden', !on);
  });
}

// ---------- залы ----------
const RISK = { over: ['переполнение', 'risk-over'], high: ['мест мало', 'risk-high'], ok: ['норма', 'risk-ok'], low: ['полупусто', 'risk-low'], unknown: ['нет данных', 'risk-ok'] };

async function renderCrowd() {
  const c = await A('/crowd');
  const at = S.clock.now;
  const upcoming = c.rows.filter((r) => r.end > at);
  const overNow = c.rows.filter((r) => r.isLive && (r.risk === 'over' || r.risk === 'high'));
  setCrowdBadge(c.rows.filter((r) => r.end > at && r.risk === 'over').length);
  const groups = [];
  for (const r of upcoming) {
    const g = groups.find((x) => x.start === r.start);
    if (g) g.items.push(r);
    else groups.push({ start: r.start, items: [r] });
  }
  const bar = (r) => {
    const pct = r.ratio == null ? 0 : Math.round(r.ratio * 100);
    return `<div class="cap-bar ${RISK[r.risk][1]}" title="${pct}% вместимости"><i style="width:${Math.min(100, pct / 1.5)}%"></i><b style="left:${100 / 1.5}%"></b></div>`;
  };
  $('#sec-crowd').innerHTML = `
    <div class="panel">
      <p style="margin:0">Прогноз строится по интересу к параллельным докладам (избранное и маршруты участников) и ожидаемой явке <b>${c.expected}</b> чел. Во время доклада к нему добавляются отметки «я в зале», пересчитанные на всю аудиторию. Явку можно изменить в настройках.</p>
    </div>
    ${overNow.length ? `<div class="panel alert"><h2>Сейчас</h2>${overNow.map((r) => `<p><b>${esc(r.room)}</b>: «${esc(r.title)}» — ~${r.live ?? r.expected} чел. при ${r.capacity} местах. Попросите волонтёров направлять людей в другие залы и вывести трансляцию в холл.</p>`).join('')}</div>` : ''}
    <div class="panel">
      <h2>Рекомендации</h2>
      ${
        c.suggestions.length
          ? c.suggestions
              .map(
                (s) => `<div class="suggest-row"><div><p style="margin:0 0 4px">${esc(s.text)}</p>${s.note ? `<p class="muted small" style="margin:0">${esc(s.note)}</p>` : ''}</div>
                <button class="btn btn-small" data-swap="${s.a.id}" data-swap-b="${s.b.id}">Поменять залы</button></div>`,
              )
              .join('')
          : '<p class="muted">Рисков переполнения, которые решаются обменом залов, не видно.</p>'
      }
    </div>
    <div class="panel">
      <h2>Прогноз по слотам</h2>
      <div class="legend"><span><i class="sw risk-ok"></i>норма</span><span><i class="sw risk-high"></i>мест мало, от 85%</span><span><i class="sw risk-over"></i>переполнение, больше 100%</span><span>черта — вместимость зала</span></div>
      <div class="table-wrap"><table class="crowd-table">
        <thead><tr><th>Время</th><th>Доклад</th><th class="num">Мест</th><th class="num">Прогноз</th><th class="num">По отметкам</th><th>Загрузка</th><th>Статус</th></tr></thead>
        <tbody>${groups
          .map((g) =>
            g.items
              .map(
                (r, i) => `<tr class="${i === 0 ? 'slot-start' : ''}">
                <td class="num">${i === 0 ? hhmm(g.start) : ''}</td>
                <td><div class="title-cell" style="--room:${roomColor(r.room_id)}">${esc(r.title)}<div class="muted small">${esc(r.room)}${r.isLive ? ', идёт сейчас' : ''}</div></div></td>
                <td class="num">${r.capacity ?? '—'}</td><td class="num">${r.expected}</td><td class="num">${r.live ?? '—'}</td>
                <td>${bar(r)}</td>
                <td><span class="risk-label ${RISK[r.risk][1]}">${RISK[r.risk][0]}</span> <span class="tab-num muted">${r.ratio == null ? '' : `${Math.round(r.ratio * 100)}%`}</span></td>
              </tr>`,
              )
              .join(''),
          )
          .join('')}</tbody>
      </table></div>
    </div>`;
}

function setCrowdBadge(n) {
  $('#crowd-badge').textContent = n;
  $('#crowd-badge').classList.toggle('hidden', !n);
}

async function swapRooms(a, b) {
  const ta = talkById(a), tb = talkById(b);
  if (!confirm(`Поменять залы местами?\n«${ta?.title}» и «${tb?.title}»`)) return;
  const r = await A('/crowd/swap', { method: 'POST', body: { a, b } });
  await loadBase();
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog">
    <h2>Залы поменяли</h2>
    <p class="muted">Программа у участников уже обновилась. Отправьте объявление, чтобы люди пошли в нужный зал.</p>
    <label class="field"><span>Объявление</span><textarea id="swap-ann" class="input" rows="4">${esc(r.announcement)}</textarea></label>
    <div class="row"><button class="btn" type="button" id="swap-send">Отправить всем как срочное</button><button class="btn btn-ghost" value="close">Закрыть</button></div>
  </form>`;
  d.showModal();
  $('#swap-send').addEventListener('click', async () => {
    await A('/announcements', { method: 'POST', body: { text: $('#swap-ann').value, level: 'urgent' } });
    d.close();
    toast('Объявление отправлено');
  });
  renderCrowd();
}

// ---------- вопросы из зала ----------
async function renderQa() {
  const all = await A('/questions');
  const byTalk = {};
  for (const q of all) {
    byTalk[q.talk_id] ??= { n: 0, attn: 0 };
    byTalk[q.talk_id].n++;
    if (q.status === 'pending' || (q.ai_label !== 'ok' && q.ai_label !== 'duplicate' && q.status !== 'hidden')) byTalk[q.talk_id].attn++;
  }
  const talks = S.talks.filter((t) => t.kind !== 'break' && t.kind !== 'networking');
  if (!S.qaTalk) {
    const at = S.clock.now;
    S.qaTalk = (talks.find((t) => t.start <= at && at < t.end && byTalk[t.id]) || talks.find((t) => byTalk[t.id]?.attn) || talks.find((t) => byTalk[t.id]) || talks[0])?.id;
  }
  $('#sec-qa').innerHTML = `<div class="qa-layout">
    <div class="talk-list" role="list">${talks
      .map(
        (t) => `<button class="talk-pick ${t.id === S.qaTalk ? 'is-active' : ''}" style="--room:${roomColor(t.room_id)}" data-pick="${t.id}">
        <b>${esc(t.title)}</b>
        <span class="meta"><span>${hhmm(t.start)}, ${esc(roomName(t.room_id))}</span>${byTalk[t.id] ? `<span>${byTalk[t.id].n} вопр.</span>` : ''}${byTalk[t.id]?.attn ? `<span class="attn">${byTalk[t.id].attn} требуют внимания</span>` : ''}</span>
      </button>`,
      )
      .join('')}</div>
    <div class="sec" id="qa-main"></div>
  </div>`;
  await renderQaMain();
}

async function renderQaMain() {
  const t = talkById(S.qaTalk);
  if (!t) return;
  const qs = await A(`/questions?talk=${t.id}`);
  const filtered = qs.filter((q) => {
    if (S.qaFilter === 'attention') return q.status === 'pending' || ['toxic', 'spam', 'offtopic'].includes(q.ai_label);
    if (S.qaFilter === 'visible') return q.status === 'visible';
    return true;
  });
  const screenTalk = S.overview?.screen?.talkId;
  $('#qa-main').innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <div><h2>${esc(t.title)}</h2><div class="muted small">${hhmm(t.start)}–${hhmm(t.end)}, ${esc(roomName(t.room_id))}, ${esc(t.speakers.map((s) => s.name).join(', '))}</div></div>
        <button class="btn btn-ghost btn-small" data-screen="${screenTalk === t.id ? '' : t.id}">${screenTalk === t.id ? 'Вернуть экран в авто-режим' : 'Вывести на экран зала'}</button>
      </div>
      <div class="filters-row">
        ${[['all', `Все (${qs.length})`], ['attention', 'Требуют внимания'], ['visible', 'Опубликованные']].map(([k, l]) => `<button class="chip" data-filter="${k}" aria-pressed="${S.qaFilter === k}">${l}</button>`).join('')}
        <span style="flex:1"></span>
        <button class="btn btn-ai btn-small" data-digest="${t.id}">AI-дайджест для модератора</button>
      </div>
      <div id="digest"></div>
      <div>${filtered.length ? filtered.map(mqRow).join('') : '<p class="muted" style="padding:16px 0 0">Здесь пусто.</p>'}</div>
    </div>
    <div class="panel" id="polls-panel"></div>`;
  renderPollsPanel(t.id);
}

// ---------- опросы ----------
const POLL_STATUS = { draft: 'черновик', open: 'идёт', closed: 'завершён' };

async function renderPollsPanel(talkId) {
  const list = await A(`/talks/${talkId}/polls`);
  const host = $('#polls-panel');
  if (!host) return;
  host.innerHTML = `
    <div class="panel-head"><h2>Опросы</h2><button class="btn btn-ai btn-small" data-poll-suggest="${talkId}">Предложить с AI</button></div>
    <div id="poll-sugg"></div>
    ${list.length ? list.map(pollRow).join('') : '<p class="muted">Опросов для этого доклада ещё нет.</p>'}
    <details class="poll-create">
      <summary>Создать свой опрос</summary>
      <form id="poll-form">
        <label class="field"><span>Вопрос</span><input class="input" name="question" maxlength="240" required /></label>
        <label class="field"><span>Тип</span><select class="input" name="kind"><option value="choice">Выбор варианта</option><option value="words">Ответ одним словом (облако слов)</option></select></label>
        <label class="field"><span>Варианты ответа, по одному в строке</span><textarea class="input" name="options" rows="4"></textarea></label>
        <div class="row"><button class="btn" type="submit" name="status" value="open">Запустить сейчас</button><button class="btn btn-ghost" type="submit" name="status" value="draft">Сохранить черновик</button></div>
      </form>
    </details>`;
  $('#poll-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await A('/polls', {
        method: 'POST',
        body: { talkId, question: f.get('question'), kind: f.get('kind'), options: String(f.get('options') || '').split('\n').map((s) => s.trim()).filter(Boolean), status: e.submitter?.value || 'draft' },
      });
      toast(e.submitter?.value === 'open' ? 'Опрос запущен' : 'Черновик сохранён');
      renderPollsPanel(talkId);
    } catch (err) {
      toast(err.message, { level: 'urgent' });
    }
  });
}

function pollRow(p) {
  const results =
    p.kind === 'choice'
      ? p.options.map((o, i) => `${esc(o)}: <b class="tab-num">${p.total ? Math.round((p.counts[i] / p.total) * 100) : 0}%</b>`).join(', ')
      : (p.words || []).slice(0, 8).map((w) => `${esc(w.term)} (${w.count})`).join(', ') || 'ответов нет';
  return `<div class="poll-row">
    <div><div class="mq-text">${esc(p.question)}</div>
      <div class="mq-meta"><span class="label ${p.status === 'open' ? 'label-toxic' : ''}">${POLL_STATUS[p.status]}</span><span>${p.total} ответов</span><span>${results}</span></div></div>
    <div class="mq-actions">
      ${p.status !== 'open' ? `<button class="btn btn-small" data-poll-set="${p.id}" data-status="open">Запустить</button>` : `<button class="btn btn-ghost btn-small" data-poll-set="${p.id}" data-status="closed">Завершить</button>`}
      <button class="btn btn-ghost btn-small" data-poll-del="${p.id}">Удалить</button>
    </div>
  </div>`;
}

async function suggestPollsAdmin(talkId) {
  const box = $('#poll-sugg');
  box.innerHTML = '<div class="ai-block"><span class="spinner"></span> Придумываю опросы по содержанию доклада…</div>';
  const list = await A('/polls/suggest', { method: 'POST', body: { talkId } });
  S.pollSugg = { talkId, list };
  box.innerHTML = `<div class="ai-block">${list
    .map(
      (p, i) => `<div class="theme"><div class="theme-head"><b>${esc(p.question)}</b>${aiMark(p.engine)}</div>
      <div class="small muted">${p.kind === 'choice' ? p.options.map(esc).join(' / ') : 'ответ одним словом, облако слов'}</div>
      <div class="row" style="margin-top:6px"><button class="btn btn-small" data-sugg-launch="${i}" data-status="open">Запустить</button><button class="btn btn-ghost btn-small" data-sugg-launch="${i}" data-status="draft">В черновики</button></div></div>`,
    )
    .join('')}</div>`;
}

function mqRow(q) {
  return `<div class="mq ${q.status === 'pending' ? 'is-pending' : ''} ${q.status === 'hidden' ? 'is-hidden' : ''}">
    <div class="mq-votes">${q.votes}<small>голосов</small></div>
    <div>
      <div class="mq-text">${esc(q.text)}</div>
      <div class="mq-meta">
        <span class="label label-${q.ai_label}" title="${q.ai_engine === 'claude' ? 'Оценка Claude' : 'Офлайн-проверка'}">${LABELS[q.ai_label] || q.ai_label}</span>
        <span>${STATUS[q.status]}</span>
        ${q.ai_reason ? `<span>${esc(q.ai_reason)}</span>` : ''}
        ${q.topic ? `<span>тема: ${esc(q.topic)}</span>` : ''}
        <span>#${q.id}, ${esc(q.author || 'аноним')}</span>
        ${q.pinned ? '<span class="on-air">на экране</span>' : ''}
      </div>
    </div>
    <div class="mq-actions">
      ${q.status !== 'visible' ? `<button class="btn btn-small" data-mod="${q.id}" data-status="visible">Опубликовать</button>` : ''}
      ${q.status !== 'answered' && q.status !== 'hidden' ? `<button class="btn btn-ghost btn-small" data-mod="${q.id}" data-status="answered">Отвечен</button>` : ''}
      ${q.status !== 'hidden' ? `<button class="btn btn-ghost btn-small" data-mod="${q.id}" data-status="hidden">Скрыть</button>` : ''}
      ${q.status === 'visible' ? `<button class="btn btn-ghost btn-small" data-pin="${q.id}" data-on="${q.pinned ? 0 : 1}">${q.pinned ? 'Убрать с экрана' : 'На экран'}</button>` : ''}
    </div>
  </div>`;
}

async function showDigest(talkId, force = false) {
  const box = $('#digest');
  box.innerHTML = '<div class="ai-block" style="margin-top:14px"><span class="spinner"></span> Группирую вопросы…</div>';
  const d = await A(`/talks/${talkId}/digest${force ? '?force=1' : ''}`);
  box.innerHTML = `<div class="ai-block" style="margin-top:14px">
    <div class="panel-head" style="margin-bottom:4px"><b>${esc(d.opening)}</b>${aiMark(d.engine)}</div>
    ${d.themes
      .map(
        (th, i) => `<div class="theme">
        <div class="theme-head"><span class="muted small">Тема ${i + 1}: ${esc(th.title)}</span><span class="tab-num">${th.votes} голосов, ${th.question_ids.length} ${plural(th.question_ids.length, 'вопрос', 'вопроса', 'вопросов')}</span></div>
        <div class="theme-q">${esc(th.merged_question)}</div>
        ${th.summary ? `<div class="small muted">${esc(th.summary)}</div>` : ''}
        <div class="small muted">Вопросы: ${th.question_ids.map((id) => `#${id}`).join(', ')}</div>
      </div>`,
      )
      .join('')}
    <div class="row" style="margin-top:8px"><button class="btn btn-ghost btn-small" data-digest="${talkId}" data-force="1">Пересобрать</button></div>
  </div>`;
}

// ---------- объявления ----------
async function renderAnnounce() {
  const list = await api('/api/announcements');
  $('#sec-announce').innerHTML = `
    <div class="panel">
      <h2>Новое объявление</h2>
      <p class="muted small">Появится уведомлением у всех участников и бегущей строкой на экране зала.</p>
      <form id="ann-form">
        <label class="field"><span>Текст</span><textarea id="ann-text" class="input" rows="3" maxlength="600" placeholder="Например: обед переносится на 13:40, фуд-корт 1 этаж"></textarea></label>
        <div class="row">
          <label class="field" style="margin:0"><span class="sr-only">Важность</span>
            <select id="ann-level" class="input"><option value="info">Обычное</option><option value="urgent">Срочное</option></select>
          </label>
          <button class="btn btn-ghost" type="button" id="ann-polish">Улучшить текст с AI</button>
          <button class="btn" type="submit">Отправить всем</button>
        </div>
      </form>
    </div>
    <div class="panel">
      <h2>Отправленные</h2>
      ${list.length ? list.map((a) => `<div class="ann ${a.level}"><div><div class="ann-text">${esc(a.text)}</div><div class="muted small">${esc(a.created_at)} UTC${a.level === 'urgent' ? ', срочное' : ''}</div></div><button class="btn btn-ghost btn-small" data-del-ann="${a.id}">Удалить</button></div>`).join('') : '<p class="muted">Пока ничего не отправляли.</p>'}
    </div>`;
  $('#ann-polish').addEventListener('click', async (e) => {
    const text = $('#ann-text').value.trim();
    if (!text) return toast('Сначала напишите текст');
    e.target.disabled = true;
    const r = await A('/announcements/polish', { method: 'POST', body: { text } });
    e.target.disabled = false;
    $('#ann-text').value = r.text;
    if (r.engine === 'offline') toast('В офлайн-режиме текст не меняется — подключите Claude');
  });
  $('#ann-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#ann-text').value.trim();
    if (!text) return;
    await A('/announcements', { method: 'POST', body: { text, level: $('#ann-level').value } });
    toast('Объявление отправлено');
    renderAnnounce();
  });
}

// ---------- программа и конспекты ----------
function renderProgram() {
  const talks = S.talks.filter((t) => t.kind !== 'break' && t.kind !== 'networking');
  $('#sec-program').innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>Доклады (${talks.length})</h2></div>
      <p class="muted small">Вставьте расшифровку или заметки — AI сделает конспект, и он появится в карточке доклада у участников.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Время</th><th>Доклад</th><th>Конспект</th><th></th></tr></thead>
        <tbody>${talks
          .map(
            (t) => `<tr><td class="num">${hhmm(t.start)}</td>
            <td><div class="title-cell" style="--room:${roomColor(t.room_id)}">${esc(t.title)}<div class="muted small">${esc(roomName(t.room_id))}, ${esc(t.speakers.map((s) => s.name).join(', '))}</div></div></td>
            <td>${t.summary ? `<span class="ai-mark">${t.summary.engine === 'claude' ? 'Claude' : 'офлайн'}</span>` : '<span class="muted small">нет</span>'}</td>
            <td><button class="btn btn-ghost btn-small" data-summary="${t.id}">${t.summary ? 'Обновить' : 'Сделать конспект'}</button></td></tr>`,
          )
          .join('')}</tbody>
      </table></div>
    </div>
    <div class="panel">
      <h2>Импорт программы</h2>
      <p class="muted small">Поддерживается формат EventMind и <b>schedule.json из pretalx / frab</b> — его отдают многие open-source конференции (ссылка вида <code>https://pretalx.com/&lt;event&gt;/schedule/export/schedule.json</code>). Текущая программа будет заменена.</p>
      <form id="import-form">
        <label class="field"><span>Ссылка на schedule.json</span><input id="import-url" class="input" type="url" placeholder="https://…/schedule.json" /></label>
        <label class="field"><span>Или вставьте JSON</span><textarea id="import-json" class="input" rows="4" placeholder='{"schedule": {"conference": …}}'></textarea></label>
        <div class="row">
          <label class="toggle small"><input type="checkbox" id="import-shift" checked /> <span>Перенести даты на сегодня (для демо)</span></label>
          <button class="btn" type="submit">Импортировать</button>
        </div>
      </form>
    </div>
    <div class="panel">
      <h2>Демо-данные</h2>
      <p class="muted small">Вернуть демо-конференцию AI Frontier 2026 с участниками, вопросами и отзывами. Все текущие данные будут удалены.</p>
      <button class="btn btn-danger" id="reset-demo">Сбросить к демо</button>
    </div>`;
  $('#import-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('#import-url').value.trim();
    const json = $('#import-json').value.trim();
    if (!url && !json) return toast('Укажите ссылку или вставьте JSON');
    if (!confirm('Заменить текущую программу импортированной?')) return;
    try {
      const r = await A('/import', { method: 'POST', body: { url: url || undefined, data: json || undefined, shiftToToday: $('#import-shift').checked } });
      toast(`Импортировано: ${r.talks} слотов, ${r.rooms} залов`);
      await loadBase();
      renderProgram();
    } catch (err) {
      toast(err.message, { level: 'urgent' });
    }
  });
  $('#reset-demo').addEventListener('click', async () => {
    if (!confirm('Удалить все данные и загрузить демо-мероприятие заново?')) return;
    await A('/reset-demo', { method: 'POST' });
    toast('Демо-данные загружены');
    await loadBase();
    renderProgram();
  });
}

function openSummaryDialog(id) {
  const t = talkById(id);
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog" id="sum-form">
    <h2>Конспект: ${esc(t.title)}</h2>
    <p class="muted small">Вставьте расшифровку (например, из Whisper), заметки модератора или тезисы спикера. Пустое поле — конспект по описанию доклада.</p>
    <label class="field"><span>Текст</span><textarea id="sum-text" class="input" rows="10" placeholder="Расшифровка доклада…"></textarea></label>
    <div id="sum-result"></div>
    <div class="row"><button class="btn btn-ai" id="sum-go" type="button">Сделать конспект</button><button class="btn btn-ghost" value="close">Закрыть</button></div>
  </form>`;
  d.showModal();
  $('#sum-go').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.innerHTML = '<span class="spinner"></span> Готовлю';
    const text = $('#sum-text').value.trim();
    try {
      const s = await A(`/talks/${id}/summary`, { method: 'POST', body: text ? { transcript: text } : {} });
      $('#sum-result').innerHTML = `<div class="ai-block prose" style="margin-bottom:14px"><div class="panel-head" style="margin-bottom:4px"><b>Готово</b>${aiMark(s.engine)}</div><p>${esc(s.tldr)}</p><ul>${(s.key_points || []).map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`;
      await loadBase();
      renderProgram();
    } catch (err) {
      toast(err.message, { level: 'urgent' });
    }
    e.target.disabled = false;
    e.target.textContent = 'Сделать конспект';
  });
}

// ---------- отчёт ----------
function renderReport() {
  $('#sec-report').innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <div><h2>Итоги мероприятия</h2><p class="muted small" style="margin:0">AI проанализирует оценки, комментарии, вопросы к спикерам и к ассистенту и предложит, что улучшить.</p></div>
        <div class="row"><button class="btn btn-ai" id="report-go">Сформировать отчёт</button><button class="btn btn-ghost hidden" id="report-dl">Скачать .md</button></div>
      </div>
      <div id="report-body" class="report prose">${S.report ? md(S.report) : ''}</div>
    </div>`;
  if (S.report) $('#report-dl').classList.remove('hidden');
  $('#report-go').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.innerHTML = '<span class="spinner"></span> Анализирую';
    S.report = '';
    const body = $('#report-body');
    let engine = '';
    try {
      await streamPost(
        '/api/admin/report',
        {},
        (type, data) => {
          if (type === 'delta') {
            S.report += data.text;
            body.innerHTML = md(S.report);
          }
          if (type === 'done') {
            S.report = data.text;
            engine = data.engine;
            body.innerHTML = `<p>${aiMark(engine)}</p>${md(S.report)}`;
          }
          if (type === 'error') throw new Error(data.message);
        },
        { token: S.token },
      );
      $('#report-dl').classList.remove('hidden');
    } catch (err) {
      toast(err.message, { level: 'urgent' });
    }
    e.target.disabled = false;
    e.target.textContent = 'Сформировать заново';
  });
  $('#report-dl').addEventListener('click', () => {
    const blob = new Blob([S.report], { type: 'text/markdown;charset=utf-8' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `report-${(S.event?.name || 'event').replace(/\s+/g, '-')}.md` });
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

// ---------- настройки ----------
async function renderSettings() {
  const o = (S.overview = await A('/overview'));
  const date = (S.clock.now || '').slice(0, 10);
  const talks = S.talks.filter((t) => t.kind !== 'break' && t.kind !== 'networking');
  $('#sec-settings').innerHTML = `
    <div class="grid-2">
      <div class="panel">
        <h2>Время мероприятия</h2>
        <p class="muted small">Демо-время сдвигает часы для всех участников и экрана — удобно показывать live-функции вне дня конференции.</p>
        <form id="clock-form" class="inline-form">
          <label class="field"><span>Время</span><input id="clock-time" class="input" type="time" value="${S.clock.now.slice(11)}" /></label>
          <button class="btn" type="submit">Установить</button>
          <button class="btn btn-ghost" type="button" id="clock-real">Реальное время</button>
        </form>
      </div>
      <div class="panel">
        <h2>Модерация вопросов</h2>
        <label class="toggle"><input type="checkbox" id="premod" ${o.qa.premoderation ? 'checked' : ''} /> <span>Премодерация: публиковать вопросы только после одобрения</span></label>
        <p class="muted small" style="margin-top:8px">Без премодерации AI сразу скрывает грубость и спам, остальное публикуется мгновенно.</p>
      </div>
      <div class="panel">
        <h2>Экран зала</h2>
        <label class="field"><span>Вопросы какого доклада показывать</span>
          <select id="screen-talk" class="input"><option value="">Автоматически: текущий доклад главного зала</option>${talks.map((t) => `<option value="${t.id}" ${o.screen?.talkId === t.id ? 'selected' : ''}>${hhmm(t.start)} ${esc(t.title)}</option>`).join('')}</select>
        </label>
        <div class="row"><a class="btn btn-ghost btn-small" href="/screen" target="_blank" rel="noopener">Открыть экран</a></div>
      </div>
      <div class="panel">
        <h2>Ожидаемая явка</h2>
        <p class="muted small">Сколько человек придёт на площадку — основа прогноза заполненности залов. Участников в приложении: ${o.totals.attendees}.</p>
        <form id="att-form" class="inline-form">
          <label class="field"><span>Человек</span><input id="att-n" class="input" type="number" min="0" max="100000" value="${esc(S.event?.expected_attendance || '')}" /></label>
          <button class="btn" type="submit">Сохранить</button>
        </form>
      </div>
      <div class="panel">
        <h2>Выгрузки для отчёта</h2>
        <p class="muted small">CSV открывается в Excel и Google Таблицах.</p>
        <div class="row">
          ${[['talks', 'Доклады'], ['questions', 'Вопросы'], ['feedback', 'Отзывы'], ['polls', 'Опросы']].map(([k, l]) => `<a class="btn btn-ghost btn-small" href="/api/admin/export/${k}.csv?token=${encodeURIComponent(S.token)}" download>${l}</a>`).join('')}
        </div>
      </div>
      <div class="panel">
        <h2>Режим спикера</h2>
        <p class="muted small">Откройте на ноутбуке у кафедры: таймер слота, вопросы, опросы и живые субтитры с микрофона.</p>
        <div class="row">${S.rooms.map((r) => `<a class="btn btn-ghost btn-small" href="/speaker?room=${r.id}" target="_blank" rel="noopener">${esc(r.name)}</a>`).join('')}</div>
      </div>
      <div class="panel">
        <h2>Подключение участников</h2>
        <p class="muted small">QR-код ведёт на адрес сервера в локальной сети. Задайте PUBLIC_URL, если приложение доступно по другому адресу.</p>
        <img src="/api/qr.svg" alt="QR-код для входа участников" width="160" height="160" style="background:#fff;border-radius:12px;padding:8px" />
      </div>
    </div>`;
  $('#clock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = await A('/clock', { method: 'POST', body: { time: `${date}T${$('#clock-time').value}` } });
    setClock(c);
    toast(`Демо-время: ${c.now.slice(11)}`);
  });
  $('#clock-real').addEventListener('click', async () => {
    const c = await A('/clock', { method: 'POST', body: { time: null } });
    setClock(c);
    $('#clock-time').value = c.now.slice(11);
    toast('Включено реальное время');
  });
  $('#att-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await A('/settings', { method: 'POST', body: { expectedAttendance: Number($('#att-n').value) } });
    await loadBase();
    toast('Ожидаемая явка сохранена — прогноз залов пересчитан');
  });
  $('#premod').addEventListener('change', (e) => A('/settings', { method: 'POST', body: { premoderation: e.target.checked } }).then(() => toast(e.target.checked ? 'Премодерация включена' : 'Премодерация выключена')));
  $('#screen-talk').addEventListener('change', (e) => A('/settings', { method: 'POST', body: { screenTalk: e.target.value } }).then(() => toast('Экран обновлён')));
}

// ---------- навигация ----------
const RENDER = { overview: renderOverview, qa: renderQa, crowd: renderCrowd, announce: renderAnnounce, program: renderProgram, report: renderReport, settings: renderSettings };

async function go(section) {
  S.section = section;
  $('#section-title').textContent = TITLES[section];
  $$('.side-nav button').forEach((b) => b.classList.toggle('is-active', b.dataset.section === section));
  for (const k of Object.keys(TITLES)) $(`#sec-${k}`).classList.toggle('hidden', k !== section);
  history.replaceState(null, '', `#${section}`);
  try {
    await RENDER[section]();
  } catch (e) {
    toast(e.message, { level: 'urgent' });
  }
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-section],[data-pick],[data-filter],[data-mod],[data-pin],[data-digest],[data-screen],[data-del-ann],[data-summary],[data-swap],[data-poll-suggest],[data-poll-set],[data-poll-del],[data-sugg-launch]');
  if (!el) return;
  try {
    if (el.dataset.swap) return await swapRooms(el.dataset.swap, el.dataset.swapB);
    if (el.dataset.pollSuggest) return await suggestPollsAdmin(el.dataset.pollSuggest);
    if (el.dataset.pollSet) {
      await A(`/polls/${el.dataset.pollSet}`, { method: 'POST', body: { status: el.dataset.status } });
      return renderPollsPanel(S.qaTalk);
    }
    if (el.dataset.pollDel) {
      if (!confirm('Удалить опрос вместе с ответами?')) return;
      await A(`/polls/${el.dataset.pollDel}`, { method: 'DELETE' });
      return renderPollsPanel(S.qaTalk);
    }
    if (el.dataset.suggLaunch) {
      const p = S.pollSugg.list[Number(el.dataset.suggLaunch)];
      await A('/polls', { method: 'POST', body: { talkId: S.pollSugg.talkId, question: p.question, kind: p.kind, options: p.options, status: el.dataset.status, engine: p.engine } });
      toast(el.dataset.status === 'open' ? 'Опрос запущен на телефонах и экране зала' : 'Добавлено в черновики');
      return renderPollsPanel(S.pollSugg.talkId);
    }
    if (el.dataset.section) return go(el.dataset.section);
    if (el.dataset.pick) {
      S.qaTalk = el.dataset.pick;
      $$('.talk-pick').forEach((b) => b.classList.toggle('is-active', b.dataset.pick === S.qaTalk));
      return renderQaMain();
    }
    if (el.dataset.filter) {
      S.qaFilter = el.dataset.filter;
      return renderQaMain();
    }
    if (el.dataset.mod) {
      await A(`/questions/${el.dataset.mod}`, { method: 'POST', body: { status: el.dataset.status } });
      return renderQa();
    }
    if (el.dataset.pin) {
      await A(`/questions/${el.dataset.pin}`, { method: 'POST', body: { pinned: el.dataset.on === '1' } });
      toast(el.dataset.on === '1' ? 'Вопрос выведен на экран зала' : 'Вопрос убран с экрана');
      return renderQaMain();
    }
    if (el.dataset.digest) return showDigest(el.dataset.digest, el.dataset.force === '1');
    if (el.dataset.screen !== undefined) {
      await A('/settings', { method: 'POST', body: { screenTalk: el.dataset.screen } });
      S.overview = await A('/overview');
      toast(el.dataset.screen ? 'Экран зала показывает вопросы этого доклада' : 'Экран вернулся в авто-режим');
      return renderQaMain();
    }
    if (el.dataset.delAnn) {
      await A(`/announcements/${el.dataset.delAnn}`, { method: 'DELETE' });
      return renderAnnounce();
    }
    if (el.dataset.summary) return openSummaryDialog(el.dataset.summary);
  } catch (err) {
    toast(err.message, { level: 'urgent' });
  }
});

// ---------- реальное время ----------
let refreshTimer;
function softRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    if (S.section === 'qa') renderQa();
    else if (S.section === 'overview') renderOverview();
    else A('/overview').then((o) => setPendingBadge(o.totals.pending));
  }, 600);
}

async function init() {
  await loadBase();
  renderAiStatus(S.overview.ai);
  setPendingBadge(S.overview.totals.pending);
  live({
    question: (e) => {
      softRefresh();
      if (e.status === 'pending') toast('Новый вопрос ждёт модерации', { level: 'urgent', timeout: 4000 });
    },
    clock: (c) => setClock(c),
    program: async () => {
      await loadBase();
      if (S.section === 'program') renderProgram();
      if (S.section === 'crowd') renderCrowd();
    },
    poll: (p) => {
      if (S.section === 'qa' && p.talk_id === S.qaTalk) {
        clearTimeout(S.pollTimer);
        S.pollTimer = setTimeout(() => renderPollsPanel(S.qaTalk), 500);
      }
    },
    occupancy: () => {
      if (S.section === 'crowd') {
        clearTimeout(S.crowdTimer);
        S.crowdTimer = setTimeout(renderCrowd, 800);
      }
    },
  });
  A('/crowd').then((c) => setCrowdBadge(c.rows.filter((r) => r.end > S.clock.now && r.risk === 'over').length)).catch(() => {});
  setInterval(async () => {
    const ev = await api('/api/event').catch(() => null);
    if (ev) setClock(ev.clock);
  }, 30_000);
  const initial = location.hash.slice(1);
  go(TITLES[initial] ? initial : 'overview');
  window.addEventListener('hashchange', () => {
    const s = location.hash.slice(1);
    if (TITLES[s] && s !== S.section) go(s);
  });
}

(async () => {
  if (await login(S.token || 'demo').catch(() => false)) init();
})();
