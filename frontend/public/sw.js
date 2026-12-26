/*
 * Okvion Sales service worker.
 * Цели: сделать приложение устанавливаемым (PWA) и дать базовую офлайн-заглушку,
 * НЕ ломая продакшн, который отдаётся Vite dev-сервером (HMR, /src/, /@vite, /api/).
 *
 * Стратегия:
 *   • переходы по страницам (navigate) — сеть-сначала, при офлайне отдаём кэш "/" или заглушку;
 *   • картинки/манифест/шрифты — stale-while-revalidate (быстро и обновляется в фоне);
 *   • всё остальное — сеть-сначала с откатом в кэш;
 *   • служебные запросы Vite и /api/ не трогаем вовсе.
 *
 * Чтобы принудительно обновить кэш у всех — поднимите VERSION.
 */
const VERSION = 'v4';
const CACHE = `okvion-sales-${VERSION}`;
const SHELL = [
  '/', '/manifest.webmanifest', '/favicon.svg?v=2', '/pwa-192.png?v=2',
  '/pwa-512.png?v=2', '/maskable-512.png?v=2', '/apple-touch-icon.png?v=2',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // add по одному: если какой-то ресурс не отдастся, установка не падает целиком
    await Promise.allSettled(SHELL.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Запросы, которые сервис-воркер не должен трогать (иначе сломается dev-сервер/HMR/API).
function isBypassed(url) {
  const p = url.pathname;
  return (
    p.startsWith('/api/') ||
    p.startsWith('/@') ||            // /@vite, /@react-refresh, /@fs, /@id
    p.startsWith('/src/') ||        // исходные модули, отдаёт Vite
    p.startsWith('/node_modules/') ||
    p.includes('/.vite/') ||
    url.search.includes('import') ||
    p === '/sw.js'
  );
}

const OFFLINE_HTML = `<!doctype html>
<html lang="ru"><head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Нет соединения — Okvion Sales</title>
  <style>
    :root { color-scheme: dark; background: #0f1216; color: #f3f5f8; --action: #59dbb2; --ink: #081b17; }
    @media (prefers-color-scheme: light) {
      :root { color-scheme: light; background: #f3f5f8; color: #19212c; --action: #08785f; --ink: white; }
    }
    body { font: 1rem/1.5 system-ui,sans-serif; display: grid; place-items: center; min-height: 100dvh; margin: 0 1rem; text-align: center; }
    main { max-width: 24rem; }
    h1 { margin: 1rem 0 .4rem; font-size: 1.55rem; }
    p { margin: 0 0 1.5rem; opacity: .8; }
    button { font: inherit; font-weight: 600; border: 0; border-radius: .6rem; padding: .8rem 1.3rem; background: var(--action); color: var(--ink); cursor: pointer; }
  </style>
</head><body>
  <main>
    <img src="/favicon.svg?v=2" alt="Okvion Sales" width="56" height="56">
    <h1>Нет соединения</h1>
    <p>Проверьте интернет и повторите попытку.</p>
    <button type="button" onclick="location.reload()">Попробовать снова</button>
  </main>
</body></html>`;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return; // сторонние домены — как обычно
  if (isBypassed(url)) return;

  // Навигации: сеть-сначала. ВАЖНО: кэшируем оболочку ТОЛЬКО при успешном (200)
  // ответе — иначе 5xx во время перезапуска сервера «отравлял» кэш, и iOS потом
  // упорно отдавал сломанную страницу (сайт «не открывался» даже после починки).
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const net = await fetch(req);
        if (net && net.ok) {
          cache.put('/', net.clone()); // держим свежую РАБОЧУЮ оболочку
          return net;
        }
        // Сервер ответил ошибкой (например, перезапуск) — отдаём последнюю рабочую
        // оболочку из кэша, если она есть, вместо страницы ошибки.
        const cached = await cache.match('/');
        return cached || net;
      } catch {
        const cached = (await cache.match('/')) || (await cache.match(req));
        return cached || new Response(OFFLINE_HTML, {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
    })());
    return;
  }

  // Картинки / манифест / шрифты: stale-while-revalidate.
  if (/\.(png|jpe?g|svg|ico|webmanifest|webp|woff2?)$/i.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(req);
      const network = fetch(req)
        .then((res) => { if (res && res.status === 200) cache.put(req, res.clone()); return res; })
        .catch(() => cached);
      return cached || network;
    })());
    return;
  }

  // Прочее (тот же домен): сеть-сначала с откатом в кэш.
  event.respondWith((async () => {
    try {
      const net = await fetch(req);
      if (net && net.status === 200) {
        const cache = await caches.open(CACHE);
        cache.put(req, net.clone());
      }
      return net;
    } catch {
      const cached = await caches.match(req);
      return cached || Response.error();
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
