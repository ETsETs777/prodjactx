// Service worker EventMind: приложение и программа доступны без сети.
// Статика — «устаревшее, пока обновляется»; API — сначала сеть, при сбое — последний ответ из кэша.
const VERSION = 'eventmind-v2';
const SHELL = ['/', '/css/base.css', '/css/app.css', '/js/app.js', '/js/common.js', '/manifest.webmanifest', '/icon.svg'];
const NO_CACHE = [/^\/api\/stream/, /^\/api\/admin/, /\.ics$/, /^\/api\/qr\.svg/];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (NO_CACHE.some((re) => re.test(url.pathname))) return;

  if (url.pathname.startsWith('/api/')) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) caches.open(VERSION).then((c) => c.put(req, res.clone()));
          return res;
        })
        .catch(() =>
          caches.match(req).then(
            (hit) => hit || new Response(JSON.stringify({ error: 'Нет сети, а сохранённых данных для этого раздела нет' }), { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } }),
          ),
        ),
    );
    return;
  }

  // Навигация по приложению участника (/#chat и т.п.) — оболочка из кэша
  const key = req.mode === 'navigate' && url.pathname === '/' ? '/' : req;
  e.respondWith(
    caches.match(key).then((hit) => {
      const network = fetch(req)
        .then((res) => {
          if (res.ok) caches.open(VERSION).then((c) => c.put(key, res.clone()));
          return res;
        })
        .catch(() => hit);
      return hit || network;
    }),
  );
});
