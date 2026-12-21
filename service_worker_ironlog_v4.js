/**
 * IRONLOG — Service Worker (ironlog-pwa-v4)
 * Обеспечивает мгновенную работу офлайн, безопасное обновление кэша
 * и переход в приложение при нажатии на уведомление таймера отдыха.
 */

const CACHE_NAME = 'ironlog-pwa-v4';
const NAV_TIMEOUT_MS = 3500;

// Обязательные файлы оболочки приложения (лежат в одной папке с sw.js)
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png'
];

// Страница-заглушка на случай самого первого открытия без сети
const OFFLINE_HTML = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>IRONLOG — Офлайн</title></head><body style="margin:0;background:#09090b;color:#f4f4f5;font-family:-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px;text-align:center"><div><h1 style="margin:0 0 8px;color:#a3e635">IRONLOG</h1><p style="margin:0 0 16px;color:#a1a1aa">Нет сети, а страница ещё не сохранена в кэш.</p><button onclick="location.reload()" style="padding:10px 18px;border:0;border-radius:10px;background:#a3e635;color:#09090b;font-weight:800;cursor:pointer">Повторить</button></div></body></html>';

// Проверяем, что ответ пригоден для кэша (без ошибок, редиректов и no-store)
function isCacheableResponse(res) {
  if (!res || !res.ok || res.type !== 'basic' || res.redirected) return false;
  const cacheControl = res.headers.get('Cache-Control') || '';
  return !cacheControl.includes('no-store');
}

// Загрузка с таймаутом, чтобы «залипший» интернет в зале не вешал запуск
function fetchWithTimeout(req, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('network-timeout')), timeoutMs);
    fetch(req)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

// 1. Установка: предзагрузка оболочки (сбой одной иконки не ломает установку)
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        APP_SHELL.map((url) =>
          fetch(url, { cache: 'reload' })
            .then((res) => (isCacheableResponse(res) ? cache.put(url, res) : null))
            .catch(() => null)
        )
      );
      // При первой установке активируем сразу; при обновлении ждём команды SKIP_WAITING
      if (self.registration && !self.registration.active) {
        await self.skipWaiting();
      }
    })
  );
});

// 2. Активация: удаление старых версий кэша и захват открытых вкладок
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// 3. Сообщения от страницы: ручное обновление, запрос версии и очистка кэша
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'GET_VERSION' && event.source) {
    event.source.postMessage({ type: 'SW_VERSION', version: CACHE_NAME });
    return;
  }

  if (data.type === 'CLEAR_CACHE') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
    );
  }
});

// 4. Перехват GET-запросов своего домена
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.headers.has('range')) return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Сторонние домены (YouTube, Gemini API и т.д.) и спец-схемы пропускаем мимо кэша
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin !== self.location.origin) return;

  // А) Навигация по HTML: Network-First с таймаутом и безопасным офлайн-откатом
  if (req.mode === 'navigate') {
    const networkResPromise = fetchWithTimeout(req, NAV_TIMEOUT_MS).catch(() => null);
    const cacheNavPromise = networkResPromise.then(async (networkRes) => {
      if (!isCacheableResponse(networkRes)) return;
      try {
        const copy = networkRes.clone();
        const cache = await caches.open(CACHE_NAME);
        await cache.put('./index.html', copy);
      } catch {
        // Игнорируем ошибку записи, чтобы не прерывать загрузку страницы
      }
    });

    // waitUntil вызывается синхронно внутри обработчика fetch
    event.waitUntil(cacheNavPromise);

    event.respondWith(
      networkResPromise.then(async (networkRes) => {
        if (networkRes) return networkRes;
        const cached =
          (await caches.match(req, { ignoreSearch: true })) ||
          (await caches.match('./index.html')) ||
          (await caches.match('./'));
        if (cached) return cached;
        return new Response(OFFLINE_HTML, {
          status: 503,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      })
    );
    return;
  }

  // Б) Остальные файлы домена (manifest.json, иконки и т.д.): Stale-While-Revalidate
  const networkPromise = fetch(req).catch(() => null);
  const updateCachePromise = networkPromise.then(async (res) => {
    if (!isCacheableResponse(res)) return;
    try {
      const copy = res.clone();
      const cache = await caches.open(CACHE_NAME);
      await cache.put(req, copy);
    } catch {
      // Ошибку обновления кэша безопасно игнорируем
    }
  });

  // Регистрируем фоновое обновление синхронно, до любых await
  event.waitUntil(updateCachePromise);

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) return cached;

      const fresh = await networkPromise;
      if (fresh) return fresh;

      return new Response('', { status: 504, statusText: 'Offline' });
    })
  );
});

// 5. Нажатие по уведомлению таймера отдыха
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if ('focus' in client) return client.focus();
        }
        if (self.clients.openWindow) return self.clients.openWindow('./index.html');
      })
  );
});