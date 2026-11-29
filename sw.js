/* MIHRABI service worker — offline app shell + prayer plan for background sync */
const CACHE = 'mihrabi-v125';
const PLAN = 'mihrabi-plan';
const ASSETS = [
  './', './index.html', './manifest.webmanifest',
  './icon-192.png', './icon-512.png', './maskable-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== PLAN && k !== PAGES_CACHE && k !== 'mihrabi-fiqh-pdf' && k !== 'mihrabi-audio' && k !== 'mihrabi-audio-core').map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
const PAGES_CACHE = 'mihrabi-pages';
/* the bundled adhans and tilawa are separate files now (the page no longer carries 12 MB of them); they are fetched
   in the background once the app is open, then play offline */
const AUDIO_CORE = ['adhan-aqib','adhan-wiki','adhan-makkah','adhan-madinah','adhan-cc0','adhan-istanbul','adhan-haram-maghrib','surah-ala','surah-qadr','surah-nisa'].map(n => './audio/' + n + '.mp3');
async function audioResponse(req) {
  const hit = (await caches.open('mihrabi-audio').then(c => c.match(req, { ignoreSearch: true }))) || (await caches.open('mihrabi-audio-core').then(c => c.match(req, { ignoreSearch: true })));
  if (!hit) return fetch(req);
  const range = req.headers.get('range');
  if (!range) return hit;
  /* Safari asks for byte ranges: answer them from the cached file */
  const buf = await hit.clone().arrayBuffer();
  const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
  const start = m[1] ? parseInt(m[1], 10) : 0;
  const end = m[2] ? Math.min(parseInt(m[2], 10), buf.byteLength - 1) : buf.byteLength - 1;
  return new Response(buf.slice(start, end + 1), { status: 206, headers: { 'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes ' + start + '-' + end + '/' + buf.byteLength, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } });
}
self.addEventListener('message', e => {
  if (e.data !== 'warm-audio') return;
  e.waitUntil(caches.open('mihrabi-audio-core').then(async c => {
    for (const u of AUDIO_CORE) { try { if (!(await c.match(u))) await c.add(u); } catch (x) { } }
  }));
});
const PAGES_MAX = 150;

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (/\/pages\/\d{3}\.webp$/.test(u.pathname)) {
    e.respondWith(caches.open(PAGES_CACHE).then(c => c.match(e.request).then(hit => {
      if (hit) return hit;
      return fetch(e.request).then(res => {
        if (res && res.ok) {
          c.put(e.request, res.clone()).then(() => c.keys()).then(keys => {
            if (keys.length > PAGES_MAX) {
              return Promise.all(keys.slice(0, keys.length - PAGES_MAX).map(k => c.delete(k)));
            }
          }).catch(() => {});
        }
        return res;
      }).catch(() => new Response('', { status: 504, statusText: 'offline' }));
    })));
    return;
  }
  /* the page itself is network-first: a new deploy must be picked up on the next open,
     even for someone who has the app installed. Offline still falls back to the cache. */
  const isPage = e.request.mode === 'navigate' || /\/(index\.html)?$/.test(u.pathname);
  /* a surah the reader downloaded lives in the audio cache: play it from there first */
  const isAudio = /\.mp3($|\?)/.test(u.pathname);
  if (isAudio) { e.respondWith(audioResponse(e.request)); return; }
  if (isPage) {
    /* fast open: show the cached page at once and refresh it in the background (a new deploy shows on the next open) */
    e.respondWith(caches.open(CACHE).then(c => c.match('./index.html')).then(hit => {
      const net = fetch(e.request).then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)).catch(() => {}); }
        return res;
      });
      if (hit) { net.catch(() => {}); return hit; }
      return net.catch(() => caches.match('./index.html'));
    }));
    return;
  }
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});

/* ---- prayer alerts from Periodic Background Sync (Android Chrome, installed) ---- */
self.addEventListener('periodicsync', e => {
  if (e.tag === 'mihrabi-prayer') e.waitUntil(checkPrayers());
});

async function checkPrayers() {
  const cache = await caches.open(PLAN);
  const res = await cache.match('/plan.json');
  if (!res) return;
  const plan = await res.json();
  const now = Date.now();
  const metaRes = await cache.match('/meta.json');
  const meta = metaRes ? await metaRes.json() : { fired: [] };
  const fired = new Set(meta.fired || []);
  let changed = false;
  for (const p of plan.times || []) {
    if (p.at > now || now - p.at > 3 * 3600 * 1000) continue;
    const key = p.date + ':' + p.key;
    if (fired.has(key)) continue;
    fired.add(key);
    changed = true;
    await self.registration.showNotification('مِحرابي — ' + p.label, {
      body: p.timeLabel + (plan.city ? ' · ' + plan.city : ''),
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: key,
      data: { url: './#/prayer' }
    });
  }
  if (changed) {
    await cache.put('/meta.json', new Response(JSON.stringify({ fired: [...fired].slice(-60) })));
  }
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return clients.openWindow('./#/prayer');
  }));
});
