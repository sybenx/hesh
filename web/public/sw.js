// Hesh service worker: the map opens with no signal, and chat alerts
// arrive on the home-screen app.
//
// - App shell (page, scripts, styles, label font, icons): cached on install.
// - Resort package (manifest, boundary, runs, lifts, trees, terrain, imagery): the
//   page posts the manifest after it loads; every file is fetched whole into
//   a cache named for the resort and its package version. Range requests for
//   the tile archives are answered by slicing the cached file. A new
//   package_version gets a new cache and the old one is dropped.
// - Trips, days, chat and the group: network first, last copy when offline.
// - The live stream is never cached.

const SHELL = 'corduroy-shell-v3';
const DATA = 'corduroy-data-v1';
const PKG_PREFIX = 'corduroy-pkg-';

const GLYPHS = ['inter-500', 'inter-700'].flatMap((f) => ['0-255', '256-511', '8192-8447'].map((r) => `/glyphs/${f}/${r}.pbf`));
const STATIC = ['/', '/manifest.webmanifest', '/icon.svg', '/icons/icon-large.svg', '/icons/icon-192.png', '/icons/apple-touch-icon.png', ...GLYPHS];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // The page's own scripts and styles, read from the built index.html.
    let assets = [];
    try {
      const html = await (await fetch('/', { cache: 'no-store' })).text();
      assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    } catch { /* offline install: runtime caching fills in */ }
    await Promise.all([...STATIC, ...assets].map((u) => cache.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if ((k.startsWith('corduroy-shell-') && k !== SHELL) || (k.startsWith('corduroy-data-') && k !== DATA)) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

// ---------------------------------------------------------------- package cache
// The page fills `corduroy-pkg-<resort>-<version>` itself (src/offline.ts);
// the worker only reads it.

async function matchPackage(request) {
  for (const k of await caches.keys()) {
    if (!k.startsWith(PKG_PREFIX)) continue;
    const hit = await (await caches.open(k)).match(request.url);
    if (hit) return hit;
  }
  return null;
}

async function rangeFrom(cached, rangeHeader) {
  const blob = await cached.blob();
  const size = blob.size;
  const type = cached.headers.get('Content-Type') || 'application/octet-stream';
  const whole = () => new Response(blob, { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } });
  const unsatisfiable = () => new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  if (!rangeHeader) return whole();
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  // Several ranges, or a header we don't understand: the whole file is a valid answer.
  if (!m || (m[1] === '' && m[2] === '')) return whole();
  let start, end;
  if (m[1] === '') {
    // Suffix: the last N bytes.
    const n = Number(m[2]);
    if (n === 0) return unsatisfiable();
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || end < start) return unsatisfiable();
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' },
  });
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg?.type === 'cache-urls' && Array.isArray(msg.urls)) {
    // Files the page loaded before this worker was in charge (map code, font).
    event.waitUntil?.(caches.open(SHELL).then(async (cache) => {
      for (const u of msg.urls) {
        const url = new URL(u, self.location.origin);
        if (url.origin !== self.location.origin || !/^\/(assets|glyphs|icons)\//.test(url.pathname)) continue;
        if (!(await cache.match(url.href))) await cache.add(url.href).catch(() => {});
      }
      if (!msg.prune) return;
      // Drop scripts and styles of older builds: keep what this map page
      // loaded plus what the saved page refers to.
      const keep = new Set(msg.urls.map((u) => new URL(u, self.location.origin).pathname));
      const page = await cache.match('/');
      if (page) for (const m of (await page.text()).matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) keep.add(m[1]);
      for (const r of await cache.keys()) {
        const path = new URL(r.url).pathname;
        if (path.startsWith('/assets/') && !keep.has(path)) await cache.delete(r);
      }
    }).finally(() => event.ports?.[0]?.postMessage('saved')));
  }
});

// ---------------------------------------------------------------- fetch

// How long to wait for the network before showing the saved copy. On one
// bar of signal a request can hang for a minute; the saved copy is better.
const NET_WAIT_MS = 3000;

/**
 * Network first, but not at any cost: after NET_WAIT_MS, or on a 5xx (the
 * tunnel's 502/530), serve the saved copy and let the network finish behind.
 * Without a saved copy, whatever the network gives.
 */
async function networkFirst(event, request, cacheName, key = request) {
  const cache = await caches.open(cacheName);
  const net = fetch(request).then((res) => {
    if (res.ok) cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  const timeout = new Promise((r) => setTimeout(() => r('timeout'), NET_WAIT_MS));
  const first = await Promise.race([net.then((r) => ({ r }), (e) => ({ e })), timeout]);
  if (first !== 'timeout' && first.r && first.r.status < 500) return first.r;
  const hit = await cache.match(key);
  if (hit) {
    if (first === 'timeout') event.waitUntil(net.catch(() => {}));
    return hit;
  }
  if (first === 'timeout') return net;
  if (first.r) return first.r;
  throw first.e;
}

async function cacheFirst(request) {
  const hit = await caches.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) (await caches.open(SHELL)).put(request, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p === '/api/stream' || p === '/sw.js' || p === '/corduroy.apk') return;

  if (req.mode === 'navigate') {
    // Only the app's own pages fall back to the saved page; a Save link to a
    // file must never "download" the map's HTML.
    if (/^\/(api|packages|dev)\//.test(p)) return;
    event.respondWith((async () => {
      try {
        const cache = await caches.open(SHELL);
        const net = fetch(req).then((res) => {
          if (res.ok && (res.headers.get('Content-Type') || '').includes('text/html')) cache.put('/', res.clone()).catch(() => {});
          return res;
        });
        const timeout = new Promise((r) => setTimeout(() => r('timeout'), NET_WAIT_MS));
        const first = await Promise.race([net.then((r) => ({ r }), (e) => ({ e })), timeout]);
        if (first !== 'timeout' && first.r && first.r.status < 500) return first.r;
        const hit = await cache.match('/');
        if (hit) { if (first === 'timeout') event.waitUntil(net.catch(() => {})); return hit; }
        if (first === 'timeout') return await net;
        return first.r ?? Response.error();
      } catch {
        return (await caches.match('/')) || Response.error();
      }
    })());
    return;
  }
  if (p.startsWith('/packages/')) {
    event.respondWith((async () => {
      const hit = await matchPackage(req);
      if (hit) return rangeFrom(hit, req.headers.get('Range'));
      return fetch(req);
    })());
    return;
  }
  if (req.destination === 'image' && !/original/.test(p)) {
    // Photo previews and avatars: show the last copy at once, refresh behind.
    event.respondWith((async () => {
      const cache = await caches.open(DATA);
      const hit = await cache.match(req);
      const fresh = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()).catch(() => {}); return res; });
      if (hit) { event.waitUntil(fresh.catch(() => {})); return hit; }
      return fresh;
    })());
    return;
  }
  if (p.startsWith('/assets/') || p.startsWith('/glyphs/') || p.startsWith('/icons/')) {
    event.respondWith(cacheFirst(req));
    return;
  }
  if (/^\/api\/resorts\/[^/]+\/package$/.test(p)) {
    event.respondWith((async () => {
      try { return await networkFirst(event, req, DATA); } catch {
        return (await matchPackage(req)) || Response.error();
      }
    })());
    return;
  }
  if (p === '/api/trips' || p === '/api/resorts' || p === '/api/group' || p === '/api/me' || p === '/api/messages' || (/^\/api\/trips\/[^/]+\/days\/[^/]+$/.test(p) && !url.searchParams.has('since'))) {
    event.respondWith(networkFirst(event, req, DATA));
  }
});

// ---------------------------------------------------------------- push

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'Hesh';
  const options = {
    body: data.body || 'New message',
    tag: data.tag || 'corduroy-chat',
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: data.url || '/?chat=1' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) {
        await w.focus();
        // A moment alert plays the moment; a chat alert opens the chat.
        const moment = new URL(target).searchParams.get('moment');
        w.postMessage(moment ? { type: 'open-moment', id: moment } : { type: 'open-chat' });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
