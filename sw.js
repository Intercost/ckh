/* CKH App service worker - makes the portal installable and usable offline.
   Only same-origin GET requests are touched; Sup/EmailJS API calls are
   cross-origin and always go to the network. */
const CACHE = 'ckh-app-v39';
const PRECACHE = [
  './',
  'index.html',
  'css/styles.css',
  'js/supabaseClient.js',
  'js/db.js',
  'js/nav.js',
  'js/messaging.js',
  'js/password-strength.js',
  'js/emailservice.js',
  'js/interview-questions.js',
  'js/interview-rules.js',
  'js/interview-flow.js',
  'js/parent-portal.js',
  'js/turnstile.js',
  'ckh-nobg.png',
  'manifest.webmanifest'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isStaticAsset(pathname) {
  return /\.(css|js|png|jpg|jpeg|svg|ico|webmanifest|woff2?|ttf|otf)$/i.test(pathname);
}

// Never store a response the server marked private/no-store (admin and
// authenticated portal pages send Cache-Control: no-store via vercel.json).
function cacheable(response) {
  const cc = response.headers.get('Cache-Control') || '';
  return response.ok && !/no-store|private/i.test(cc);
}

// Admin pages are never written to the cache: they hold no secrets in the
// markup, but there is no reason to keep them on a shared device either.
function isAdminPage(pathname) {
  return /^\/admin\//.test(pathname);
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache gallery media or gallery API traffic - fresh content only.
  // (Supabase storage/REST calls are cross-origin and already skipped above;
  // this also covers any same-origin proxy path.)
  if (/\/storage\/|\/rest\/v1\/|gallery/i.test(url.pathname) && !/\.html?$/i.test(url.pathname)) return;

  // Page navigations: network first, fall back to the cached page, then the
  // cached home page so the app still opens offline.
  if (request.mode === 'navigate') {
    if (isAdminPage(url.pathname)) {
      event.respondWith(
        fetch(request).catch(() => new Response(
          '<!doctype html><meta charset="utf-8"><title>Offline</title><p style="font-family:sans-serif;padding:2rem">You are offline. Admin pages are not stored offline - reconnect and try again.</p>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        ))
      );
      return;
    }
    event.respondWith(
      fetch(request)
        .then(response => {
          if (cacheable(response)) {
            const copy = response.clone();
            caches.open(CACHE).then(c => c.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then(hit => hit || caches.match('index.html'))
        )
    );
    return;
  }

  // Code (JS/CSS): network first so a new page never runs against an old
  // script. The cached copy is only used when the network is unavailable.
  if (/\.(js|css)$/i.test(url.pathname)) {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (cacheable(response)) {
            const copy = response.clone();
            caches.open(CACHE).then(c => c.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Other static assets (images, fonts, manifest): stale-while-revalidate -
  // instant from cache, refreshed in the background so updates still arrive.
  if (isStaticAsset(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then(cache =>
        cache.match(request).then(hit => {
          const network = fetch(request).then(response => {
            if (cacheable(response)) cache.put(request, response.clone());
            return response;
          }).catch(() => hit);
          return hit || network;
        })
      )
    );
  }
});
