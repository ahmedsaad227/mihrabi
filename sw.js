/* MIHRABI service worker — offline app shell + prayer plan for background sync */
const CACHE = 'mihrabi-v151'; /* keep in step with MIH.VERSION in index.html */
const PLAN = 'mihrabi-plan';
const SHELL = 'mihrabi-shell'; /* the page itself: kept across versions so an update never leaves a blank wait */
const ASSETS = [
  './manifest.webmanifest',
  './icon-192.png', './icon-512.png', './maskable-512.png'
];

/* fonts and icons live in their own cache that survives updates, so a new version never makes them vanish */
const STATIC = 'mihrabi-static';
const STATIC_PRECACHE = ['./fonts/cairo-arabic-400.woff2', './fonts/cairo-arabic-600.woff2', './fonts/cairo-arabic-700.woff2', './fonts/cairo-latin-400.woff2', './fonts/cairo-latin-600.woff2', './fonts/cairo-latin-700.woff2', './fonts/reemkufi-600.woff2', './fonts/amiri-quran-full.woff2', './icon-192.png'];
const isStatic = u => u.origin === self.location.origin && (/\/fonts\/[^/]+\.woff2$/.test(u.pathname) || /\/(icon-|maskable-|favicon)[^/]*\.(png|svg)$/.test(u.pathname));
self.addEventListener('install', e => {
  e.waitUntil(caches.open(STATIC).then(c => Promise.all(STATIC_PRECACHE.map(a => c.match(a).then(h => h || c.add(a)).catch(() => {})))));
  /* install must stay tiny: the 7 MB page is cached by the fetch handler when it is first loaded, never downloaded a second time here */
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(ASSETS.filter(a => !/(^\.\/$|index\.html)/.test(a)).map(a => c.add(a).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== PLAN && k !== PAGES_CACHE && k !== SHELL && k !== STATIC && k !== 'mihrabi-fiqh-pdf' && k !== 'mihrabi-audio' && k !== 'mihrabi-audio-core').map(k => caches.delete(k))))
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
  let start, end;
  if (!m[1] && m[2]) { /* suffix range: last N bytes */
    const suffix = Math.min(parseInt(m[2], 10), buf.byteLength);
    start = buf.byteLength - suffix; end = buf.byteLength - 1;
  } else {
    start = m[1] ? parseInt(m[1], 10) : 0;
    end = m[2] ? Math.min(parseInt(m[2], 10), buf.byteLength - 1) : buf.byteLength - 1;
  }
  if (start > end || start >= buf.byteLength) {
    return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + buf.byteLength } });
  }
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
  const scopePath = new URL(self.registration.scope).pathname;
  const isPage = e.request.mode === 'navigate' ? (u.pathname === scopePath || u.pathname === scopePath + 'index.html') : (u.pathname === scopePath + 'index.html');
  /* a surah the reader downloaded lives in the audio cache: play it from there first */
  const isAudio = /\.mp3($|\?)/.test(u.pathname);
  if (isAudio) { e.respondWith(audioResponse(e.request)); return; }
  if (isPage) {
    /* open at once from the kept copy; look for a new deploy with a conditional request (a 304 costs no download), at most every 10 minutes */
    e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match('./index.html');
      /* ask the server every time (a 304 costs no download) but never wait more than 2.5 s: a new deploy shows on the FIRST open
         when the network answers, and a slow network still opens the kept copy at once */
      const check = () => fetch(new Request('./index.html', { cache: 'no-cache' })).then(async res => {
        if (!res || !res.ok) return null;
        const old = hit && hit.headers.get('etag'), cur = res.headers.get('etag');
        if (hit && old && cur && old === cur) return null;
        await c.put('./index.html', res.clone());
        return res;
      }).catch(() => null);
      if (hit) {
        const pending = check();
        const first = await Promise.race([pending, new Promise(r => setTimeout(() => r('late'), 2500))]);
        if (first && first !== 'late') return first;
        if (first === 'late') e.waitUntil(pending);
        return hit;
      }
      return fetch(e.request).then(res => { if (res && res.ok) c.put('./index.html', res.clone()); return res; })
        .catch(() => caches.match('./index.html').then(r => r || new Response('offline', { status: 503 })));
    }));
    return;
  }
  if (isStatic(u)) {
    e.respondWith(caches.open(STATIC).then(async c => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      try { const res = await fetch(e.request); if (res && res.ok) c.put(e.request, res.clone()); return res; }
      catch (x) { return new Response('', { status: 504, statusText: 'offline' }); }
    }));
    return;
  }
  if (u.origin !== self.location.origin || /\.apk$/i.test(u.pathname) || e.request.headers.get('range')) return;
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
      }
      return res;
    }).catch(() => (e.request.mode === 'navigate' ? caches.match('./index.html') : new Response('', { status: 504, statusText: 'offline' }))))
  );
});

/* ---- prayer alerts from Periodic Background Sync (Android Chrome, installed) ---- */
self.addEventListener('periodicsync', e => {
  if (e.tag === 'mihrabi-prayer') e.waitUntil(checkPrayers());
});

async function checkPrayers() {
  const cache = await caches.open(PLAN);
  const res = await cache.match('./plan.json');
  if (!res) return;
  const plan = await res.json();
  const now = Date.now();
  const metaRes = await cache.match('./meta.json');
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
    await cache.put('./meta.json', new Response(JSON.stringify({ fired: [...fired].slice(-60) })));
  }
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(async list => {
    for (const c of list) if ('focus' in c) { try { if (c.navigate) await c.navigate('./#/prayer'); } catch (x) { } return c.focus(); }
    return clients.openWindow('./#/prayer');
  }));
});
