/* MIHRABI service worker — offline app shell + prayer plan for background sync */
const CACHE = 'mihrabi-v128';
const PLAN = 'mihrabi-plan';
const SHELL = 'mihrabi-shell'; /* the page itself: kept across versions so an update never leaves a blank wait */
const ASSETS = [
  './manifest.webmanifest',
  './icon-192.png', './icon-512.png', './maskable-512.png'
];

self.addEventListener('install', e => {
  /* install must stay tiny: the 7 MB page is cached by the fetch handler when it is first loaded, never downloaded a second time here */
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(ASSETS.filter(a => !/(^\.\/$|index\.html)/.test(a)).map(a => c.add(a).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== PLAN && k !== PAGES_CACHE && k !== SHELL && k !== 'mihrabi-fiqh-pdf' && k !== 'mihrabi-audio' && k !== 'mihrabi-audio-core').map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
const PAGES_CACHE = 'mihrabi-pages';
/* the bundled adhans and tilawa are separate files now (the page no longer carries 12 MB of them); they are fetched
   in the background once the app is open, then play offline */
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
/* the page asks for one adhan to be kept offline when the reader chooses it; nothing is downloaded in the background otherwise */
self.addEventListener('message', e => {
  const d = e.data;
  if (!d || d.type !== 'cache-audio' || !/^audio\/[a-z0-9-]+\.mp3$/.test(d.file || '')) return;
  e.waitUntil(caches.open('mihrabi-audio-core').then(async c => {
    const u = './' + d.file;
    try { if (!(await c.match(u))) await c.add(u); } catch (x) { }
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
    /* open at once from the kept copy; look for a new deploy with a conditional request (a 304 costs no download), at most every 10 minutes */
    e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match('./index.html');
      const refresh = () => fetch(new Request('./index.html', { cache: 'no-cache' })).then(res => { if (res && res.ok) c.put('./index.html', res.clone()); return res; });
      if (hit) {
        if (Date.now() - (self._lastCheck || 0) > 600000) { self._lastCheck = Date.now(); e.waitUntil(refresh().catch(() => {})); }
        return hit;
      }
      return fetch(e.request).then(res => { if (res && res.ok) c.put('./index.html', res.clone()); return res; })
        .catch(() => caches.match('./index.html').then(r => r || new Response('offline', { status: 503 })));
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
