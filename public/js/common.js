// Общие утилиты фронтенда EventMind (без сборки и фреймворков).

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export const hhmm = (s) => String(s || '').slice(11, 16);

export async function api(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-admin-token'] = token;
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Ошибка ${res.status}`), { status: res.status });
  return data;
}

/** POST с потоковым SSE-ответом: onEvent(type, data). */
export async function streamPost(path, body, onEvent, { token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-admin-token'] = token;
  const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Ошибка ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const type = chunk.match(/^event: (.+)$/m)?.[1];
      const data = chunk.match(/^data: (.+)$/m)?.[1];
      if (type && data) onEvent(type, JSON.parse(data));
    }
  }
}

/** Подписка на события сервера с автопереподключением (EventSource делает это сам). */
export function live(handlers, attendeeId) {
  const es = new EventSource(`/api/stream${attendeeId ? `?attendee=${encodeURIComponent(attendeeId)}` : ''}`);
  for (const [type, fn] of Object.entries(handlers)) es.addEventListener(type, (e) => fn(JSON.parse(e.data)));
  return es;
}

// ---------- цвета залов ----------
const ROOM_VARS = ['--r0', '--r1', '--r2', '--r3', '--r4'];
let roomOrder = [];
export function setRooms(rooms) {
  roomOrder = rooms.map((r) => r.id);
}
export function roomColor(roomId) {
  const i = roomOrder.indexOf(roomId);
  return i < 0 ? 'var(--rx)' : `var(${ROOM_VARS[i % ROOM_VARS.length]})`;
}

// ---------- лёгкий markdown ----------
function inline(s) {
  return s
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_(.+?)_(?=[\s.,!?)]|$)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

/** Безопасный рендер: сначала экранирование, потом разметка. talkChip(id) рендерит [[talk:id]]. */
export function md(text, talkChip) {
  const lines = esc(text).split('\n');
  const out = [];
  let list = null;
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of lines) {
    let line = raw.trimEnd();
    if (talkChip) line = line.replace(/\[\[talk:([\w-]+)\]\]/g, (_, id) => talkChip(id));
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
      closeList();
      const level = Math.min(4, m[1].length + 1);
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
    } else if ((m = line.match(/^\s*[-•*]\s+(.*)$/))) {
      if (list !== 'ul') {
        closeList();
        out.push('<ul>');
        list = 'ul';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') {
        closeList();
        out.push('<ol>');
        list = 'ol';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join('');
}

// ---------- уведомления ----------
export function toast(text, { level = 'info', timeout = 5000, action } = {}) {
  let host = $('#toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.append(host);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${level}`;
  el.innerHTML = `<div class="toast-text">${esc(text)}</div>`;
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn btn-small';
    b.textContent = action.label;
    b.onclick = () => {
      action.run();
      el.remove();
    };
    el.append(b);
  }
  const close = document.createElement('button');
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Закрыть');
  close.textContent = '×';
  close.onclick = () => el.remove();
  el.append(close);
  host.append(el);
  if (timeout) setTimeout(() => el.remove(), timeout);
}

export function initials(name = '') {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
}

export function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

export const store = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem(`eventmind:${key}`);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`eventmind:${key}`, JSON.stringify(value));
    } catch {
      /* приватный режим — живём без localStorage */
    }
  },
};

export const KIND_LABEL = { keynote: 'Ключевой доклад', talk: 'Доклад', workshop: 'Воркшоп', panel: 'Панель', break: 'Перерыв', networking: 'Нетворкинг' };

/** Метка AI-контента: всегда видно, что текст сгенерирован и каким движком. */
export function aiMark(engine) {
  return `<span class="ai-mark" title="${engine === 'claude' ? 'Сгенерировано Claude' : 'Сгенерировано офлайн-алгоритмом EventMind'}">${engine === 'claude' ? 'AI · Claude' : 'AI · офлайн'}</span>`;
}
