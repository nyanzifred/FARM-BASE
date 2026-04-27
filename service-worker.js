// ─────────────────────────────────────────────────────────────────
//  FarmBase — Service Worker  v5.3  (decouple bird-types import; fix onboarding)
//  Bump CACHE_VERSION on every deploy to force update.
// ─────────────────────────────────────────────────────────────────

const CACHE_VERSION = 'farmbase-v5.4';

const APP_SHELL = [
  './',
  './index.html',
  './onboarding.html',
  './dashboard.html',
  './collection.html',
  './sales.html',
  './opps.html',
  './tasks.html',
  './settings.html',
  './firebase.js',
  './manifest.json',
  'https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700;900&family=DM+Sans:wght@300;400;500;600;700&display=swap',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
];

// ── Install ────────────────────────────────────────────────────────
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(cache =>
      Promise.allSettled(APP_SHELL.map(url =>
        cache.add(url).catch(() => {})
      ))
    )
  );
});

// ── Activate: delete old caches ────────────────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// ── Fetch strategy ─────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const url = event.request.url;

  // Always network-first for Firebase (Auth, Firestore, gstatic SDKs)
  if (url.includes('firebaseapp.com') ||
      url.includes('googleapis.com/google.firestore') ||
      url.includes('identitytoolkit') ||
      url.includes('securetoken') ||
      url.includes('gstatic.com/firebasejs')) {
    event.respondWith(
      fetch(event.request).catch(() =>
        new Response(JSON.stringify({ error: 'Offline' }), {
          headers: { 'Content-Type': 'application/json' }
        })
      )
    );
    return;
  }

  // Network-first for firebase.js so we don't get stuck on a stale module
  if (url.endsWith('/firebase.js')) {
    event.respondWith(
      fetch(event.request)
        .then(res => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_VERSION).then(c => c.put(event.request, clone));
          }
          return res;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Network-first for HTML pages (always fresh)
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then(res => {
          const clone = res.clone();
          caches.open(CACHE_VERSION).then(c => c.put(event.request, clone));
          return res;
        })
        .catch(() =>
          caches.match(event.request).then(cached => cached || caches.match('./index.html'))
        )
    );
    return;
  }

  // Cache-first for static assets (fonts, icons, firebase.js)
  event.respondWith(
    caches.match(event.request).then(cached => {
      if (cached) return cached;
      return fetch(event.request).then(res => {
        if (res && res.status === 200 && res.type !== 'opaque') {
          const clone = res.clone(); // clone BEFORE body is consumed
          caches.open(CACHE_VERSION).then(c => c.put(event.request, clone));
        }
        return res;
      }).catch(() => new Response('Offline', { status: 503 }));
    })
  );
});

// ── Skip waiting on demand ─────────────────────────────────────────
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
