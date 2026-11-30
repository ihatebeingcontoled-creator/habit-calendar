/* version counter of THIS file (added into the number shown in the page corner; bump it only when this file changes) */
const FILE_VERSION = 2;

/* ── Push notifications (unchanged) ── */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch (err) {}
  const title = data.title || 'Reminder';
  const options = {
    body: data.body || '',
    tag: data.tag || 'habitcal',
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window' }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow('/');
    })
  );
});

/* ── App-shell caching ──
   The PAGE (index.html) is now fetched from the network first, every time, so a refresh always shows the newest version.
   The saved copy is only used when the network fails or takes longer than NAV_TIMEOUT_MS (offline, bad signal).
   Small files (icon, manifest) still load instantly from the saved copy and refresh in the background. */
const SHELL_VERSION = 'shell-v28';
const SHELL = ['/', '/index.html', '/favicon.png', '/manifest.json'];
const NAV_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_VERSION).then((cache) =>
      // add each file separately so one missing file can't break the install
      Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('shell-') && k !== SHELL_VERSION).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // only handle same-origin GETs, and never touch the API
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/mcp')) return;

  const isPage = req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html';

  if (isPage) {
    // network first: always the newest page; the saved copy is only a fallback
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_VERSION);
      const fallback = () => cache.match('/index.html', { ignoreSearch: true }).then((c) => c || cache.match('/', { ignoreSearch: true }));
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), NAV_TIMEOUT_MS);
        const res = await fetch(url.pathname === '/' || req.mode === 'navigate' ? url.origin + url.pathname : req.url, { cache: 'no-store', signal: ctl.signal, credentials: 'same-origin' });
        clearTimeout(timer);
        if (res && res.ok) {
          cache.put('/index.html', res.clone());   // keep the offline copy fresh
          return res;
        }
        return (await fallback()) || res;
      } catch (err) {
        return (await fallback()) || Response.error();
      }
    })());
    return;
  }

  // everything else: instant from the saved copy, refreshed in the background
  event.respondWith(
    caches.open(SHELL_VERSION).then(async (cache) => {
      const cached = await cache.match(req);
      const refresh = fetch(req)
        .then((res) => { if (res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => cached);
      return cached || refresh;
    })
  );
});
