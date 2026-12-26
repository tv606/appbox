/* Keeps AppBox itself on the phone and serves the contents of ZIP apps. Change CACHE when any file changes. */
importScripts('runtime.js');
const CACHE = 'appbox-1.5.1', FILES = ['./', 'index.html', 'runtime.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((n) => n === 'shelf-copy' || (n.startsWith('appbox-') && n !== CACHE)).map((n) => caches.delete(n)))).then(() => self.clients.claim())));

const RUN = new URL('run/', self.registration.scope).pathname;
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  if (u.pathname.startsWith(RUN)) { const [pack, ...rest] = u.pathname.slice(RUN.length).split('/'); return e.respondWith(serve(e.request, pack, rest.join('/'))); }
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    /* An app that asks for "/assets/x" means the top of its own ZIP */
    const from = e.clientId && e.request.mode !== 'navigate' && await self.clients.get(e.clientId).catch(() => null), p = from ? new URL(from.url).pathname : '';
    if (p.startsWith(RUN)) return serve(e.request, p.slice(RUN.length).split('/')[0], u.pathname.slice(1), true);
    const c = await caches.open(CACHE);
    return await c.match(e.request, { ignoreSearch: true }) || (e.request.mode === 'navigate' && await c.match('index.html')) || fetch(e.request);
  })());
});

const TYPES = { html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json', wasm: 'application/wasm', xml: 'application/xml', txt: 'text/plain', csv: 'text/csv', vtt: 'text/vtt', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', pdf: 'application/pdf' };
const typeOf = (p) => TYPES[(p.match(/\.([^./]+)$/) || [])[1]?.toLowerCase()] || 'application/octet-stream';

async function serve(req, pack, raw, fromTop) {
  try {
    let path = raw; try { path = decodeURIComponent(raw); } catch {}
    const info = await getPart(pack, ''); if (!info) return new Response('This app is no longer in the box.', { status: 404 });
    const top = info.entry.includes('/') ? info.entry.slice(0, info.entry.lastIndexOf('/') + 1) : '';
    const tries = fromTop ? [top + path, path] : [path];
    for (const t of [...tries]) if (!t || t.endsWith('/')) tries.push(t + 'index.html');
    let data, name;
    for (const t of tries) if (t && !data) { data = await getPart(pack, t); name = t; }
    if (!data) { /* names that differ only in upper and lower case */
      const low = tries.map((t) => t.toLowerCase()), hit = (await packPaths(pack)).find((k) => low.includes(k.toLowerCase()));
      if (hit) { data = await getPart(pack, hit); name = hit; }
    }
    if (!data) return new Response('Not found', { status: 404 });
    const z = name.match(/\.(?:js|wasm|data|json)\.(gz|br)$/i); /* builds made for a web server that unpacks on the fly */
    if (z) try { data = await unpack(new Blob([data]), z[1].toLowerCase() === 'gz' ? 'gzip' : 'brotli'); name = name.slice(0, -3); } catch {}
    const type = typeOf(name), text = /^(text|application\/(json|xml))/.test(type) ? '; charset=utf-8' : '', head = { 'Content-Type': type + text, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    if (type === 'text/html' && ['document', 'iframe', 'frame', ''].includes(req.destination)) return new Response(prepare(decodeText(data), await getSave(info.id) || {}, info.id, info.id), { headers: head });
    if (type === 'text/css') return new Response(noInsets(decodeText(data)), { headers: head });
    const r = (req.headers.get('range') || '').match(/^bytes=(\d*)-(\d*)$/), n = data.byteLength;
    if (r && (r[1] || r[2])) {
      const a = r[1] ? +r[1] : Math.max(0, n - +r[2]), b = r[1] && r[2] ? Math.min(+r[2], n - 1) : n - 1;
      if (a >= n || a > b) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${n}` } });
      return new Response(data.slice(a, b + 1), { status: 206, headers: { ...head, 'Content-Range': `bytes ${a}-${b}/${n}`, 'Content-Length': String(b - a + 1) } });
    }
    return new Response(req.method === 'HEAD' ? null : data, { headers: { ...head, 'Content-Length': String(n) } });
  } catch { return new Response('Could not read this app.', { status: 500 }); }
}
