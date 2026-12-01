/* Service worker: offline app shell + caching of map and elevation tiles. */
const VERSION = 'v1';
const SHELL = 'elevmax-shell-' + VERSION;
const TILES = 'elevmax-tiles';
const SHELL_FILES = [
  './', 'index.html', 'css/style.css', 'js/app.js', 'js/worker.js', 'js/engine.js',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('elevmax-shell-') && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

let tilePuts = 0;
async function trimTiles() {
  const c = await caches.open(TILES);
  const keys = await c.keys();
  const excess = keys.length - 1500;
  for (let i = 0; i < excess; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // App shell (same origin): network first so updates arrive, cache as offline fallback.
  if (url.origin === self.location.origin) {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
    return;
  }

  // Map and elevation tiles: cache first.
  if (/elevation-tiles-prod|tile\.openstreetmap\.org|tile\.opentopomap\.org/.test(url.hostname + url.pathname)) {
    e.respondWith(caches.open(TILES).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) {
        c.put(req, res.clone());
        if (++tilePuts % 100 === 0) trimTiles();
      }
      return res;
    }));
  }
});
