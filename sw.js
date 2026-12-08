// Guarda la app en el teléfono para que abra sin internet.
// Cambia VERSION cada vez que subas una actualización.
const VERSION = 'mimusica-v17';
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest',
  'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// Con internet: primero la versión nueva (así las actualizaciones llegan al instante).
// Sin internet o con señal lenta: la copia guardada, para que la app abra en modo avión.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async c => {
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; });
    const slow = new Promise(res => setTimeout(res, 3500, null));
    try { const r = await Promise.race([net, slow]); if (r) return r; } catch {}
    return (await c.match(e.request, { ignoreSearch: true })) || (await net.catch(() => null)) || c.match('index.html');
  }));
});
