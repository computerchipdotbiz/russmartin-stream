const CACHE_NAME = 'rms-stream-v14';
const ASSETS = ['/', '/index.html', '/manifest.json', '/icon.svg', '/logo.png', '/russ-art.jpg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Never intercept audio streams, API calls, RSS feed, or catalog.json
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/media/') ||
    url.pathname.endsWith('/rss.xml') ||
    url.pathname.endsWith('/feed.xml') ||
    url.pathname.endsWith('/catalog.json')
  ) {
    return;
  }
  e.respondWith(
    fetch(e.request).catch(() => caches.match(e.request))
  );
});
