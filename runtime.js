/* Shared by the page (index.html) and the service worker (sw.js):
   the database, reading text and ZIP files, and the code placed at the top of every app. */
'use strict';

/* ---------- Database ----------
   files: one record per app   saves: what each app stored   parts: unpacked ZIP contents, keyed [pack, path] */
let dbp;
const db = () => { if (!dbp) { const p = dbp = openDb(); p.catch(() => { if (dbp === p) dbp = null; }); } return dbp; }; /* a failed try is never remembered */
const openDb = () => new Promise((ok, no) => {
  const r = indexedDB.open('appbox', 2), late = setTimeout(() => { dbp = null; no(new Error('Database did not open.')); }, 4000); /* iOS sometimes never answers */
  r.onupgradeneeded = () => {
    const d = r.result, has = (n) => d.objectStoreNames.contains(n);
    if (!has('files')) d.createObjectStore('files', { keyPath: 'id' });
    if (!has('saves')) d.createObjectStore('saves');
    if (!has('parts')) d.createObjectStore('parts');
  };
  r.onsuccess = () => { clearTimeout(late); const d = r.result; d.onversionchange = () => { d.close(); dbp = null; }; d.onclose = () => { dbp = null; }; ok(d); };
  r.onerror = () => { clearTimeout(late); dbp = null; no(r.error); };
});
const tx = async (store, mode, fn) => {
  const d = await db(); let t;
  try { t = d.transaction(store, mode, { durability: 'strict' }); } catch (e) { dbp = null; throw e; } /* a lost connection reopens on the next try */
  return new Promise((ok, no) => { const q = fn(t.objectStore(store)); t.oncomplete = () => ok(q && q.result); t.onerror = t.onabort = () => no(t.error); });
};
const getSave = (id) => tx('saves', 'readonly', (s) => s.get(id));
const getPart = (pack, path) => tx('parts', 'readonly', (s) => s.get([pack, path]));
const putPart = (pack, path, v) => tx('parts', 'readwrite', (s) => s.put(v, [pack, path]));
const dropPack = (pack) => tx('parts', 'readwrite', (s) => s.delete(IDBKeyRange.bound([pack], [pack, []])));
const packPaths = async (pack) => (await tx('parts', 'readonly', (s) => s.getAllKeys(IDBKeyRange.bound([pack], [pack, []])))).map((k) => k[1]).filter(Boolean);

/* ---------- Text in any common encoding ---------- */
function decodeText(b) {
  const u = new Uint8Array(b);
  if ((u[0] === 0xff && u[1] === 0xfe) || (u[0] === 0xfe && u[1] === 0xff)) return new TextDecoder(u[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch {}
  const m = new TextDecoder('latin1').decode(b.slice(0, 2048)).match(/charset\s*=\s*["']?([\w-]+)/i);
  try { return new TextDecoder(m && !/utf-?8/i.test(m[1]) ? m[1] : 'windows-1254').decode(b); } catch { return new TextDecoder('windows-1254').decode(b); }
}

/* ---------- ZIP ---------- */
const unpack = (blob, how) => new Response(blob.stream().pipeThrough(new DecompressionStream(how))).arrayBuffer();
async function listZip(file) {
  const view = async (a, b) => new DataView(await file.slice(a, b).arrayBuffer());
  const from = Math.max(0, file.size - 65557), tail = await view(from, file.size);
  let e = tail.byteLength - 22; while (e >= 0 && tail.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('This is not a readable ZIP file.');
  const count = tail.getUint16(e + 10, true), size = tail.getUint32(e + 12, true), start = tail.getUint32(e + 16, true);
  if (count === 0xffff || start === 0xffffffff) throw new Error('This ZIP file is too large.');
  const c = await view(start, start + size), out = [];
  for (let p = 0; p + 46 <= c.byteLength && c.getUint32(p, true) === 0x02014b50;) {
    const n = c.getUint16(p + 28, true), raw = new Uint8Array(c.buffer, p + 46, n);
    let name; try { name = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { name = new TextDecoder('windows-1254').decode(raw); }
    name = name.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.' && x !== '..').join('/') + (/[\\/]$/.test(name) ? '/' : '');
    const it = { name, locked: !!(c.getUint16(p + 8, true) & 1), method: c.getUint16(p + 10, true), packed: c.getUint32(p + 20, true), size: c.getUint32(p + 24, true), at: c.getUint32(p + 42, true) };
    if (name && !name.endsWith('/') && !/(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$)/i.test(name)) out.push(it);
    p += 46 + n + c.getUint16(p + 30, true) + c.getUint16(p + 32, true);
  }
  if (out.some((x) => x.locked)) throw new Error('ZIP files with a password cannot be opened.');
  if (!out.length) throw new Error('This ZIP file is empty.');
  return out;
}
async function readEntry(file, it) {
  const h = new DataView(await file.slice(it.at, it.at + 30).arrayBuffer());
  if (h.getUint32(0, true) !== 0x04034b50) throw new Error('This ZIP file is damaged.');
  const a = it.at + 30 + h.getUint16(26, true) + h.getUint16(28, true), body = file.slice(a, a + it.packed);
  if (it.method !== 0 && it.method !== 8) throw new Error('This ZIP file uses an unsupported format.');
  let data; try { data = it.method ? await unpack(body, 'deflate-raw') : await body.arrayBuffer(); } catch { throw new Error('This ZIP file is damaged.'); }
  if (data.byteLength !== it.size) throw new Error('This ZIP file is damaged.');
  return data;
}

/* ---------- Placed at the top of every app ----------
   data: what the app saved before, key: how the box recognises its messages, id: set for ZIP apps only */
function shim(data, key, id) {
  const inBox = (n) => { try { return parent[n] && parent[n](key); } catch { return null; } };
  const send = (m) => parent.postMessage({ appbox: key, ...m }, '*');
  const store = (init, name) => {
    const m = new Map(Object.entries(init)), out = () => send({ [name]: Object.fromEntries(m) });
    const api = { getItem: (k) => m.has(String(k)) ? m.get(String(k)) : null, setItem: (k, v) => { m.set(String(k), String(v)); out(); }, removeItem: (k) => { if (m.delete(String(k))) out(); }, clear: () => { m.clear(); out(); }, key: (i) => [...m.keys()][i] ?? null };
    return new Proxy(api, {
      get: (t, k) => k === 'length' ? m.size : k in t ? t[k] : typeof k === 'string' && m.has(k) ? m.get(k) : undefined,
      set: (t, k, v) => { t.setItem(k, v); return true; }, deleteProperty: (t, k) => { t.removeItem(k); return true; },
      has: (t, k) => k in t || m.has(k), ownKeys: () => [...m.keys()],
      getOwnPropertyDescriptor: (t, k) => m.has(k) ? { value: m.get(k), writable: true, enumerable: true, configurable: true } : undefined
    });
  };
  const put = (o, n, v) => { try { Object.defineProperty(o, n, { value: v, configurable: true }); } catch {} };
  /* Tell the box the app's own background colour */
  const tint = () => {
    const metas = [...document.querySelectorAll('meta[name="theme-color"]')], m = metas.find((x) => x.media && matchMedia(x.media).matches) || metas.find((x) => !x.media);
    let c = '';
    for (const e of [document.documentElement, m, document.body]) if (!c && e) { if (e === m) { c = m.content; continue; } const g = getComputedStyle(e); c = /^(transparent|rgba\(.*, 0\))$/.test(g.backgroundColor) ? (g.backgroundImage.match(/rgba?\([^)]*\)/) || [])[0] : g.backgroundColor; }
    send({ color: c || '' });
  };
  addEventListener('DOMContentLoaded', tint); addEventListener('load', tint);
  put(window, 'localStorage', store(inBox('appboxData') || data, 'data')); put(window, 'sessionStorage', store(inBox('appboxSession') || {}, 'session'));
  if (id) {
    /* ZIP apps share the box's address, so keep their databases apart and their offline workers out */
    const F = IDBFactory.prototype, { open, deleteDatabase, databases } = F, pre = `app:${id}:`;
    F.open = function (n, ...v) { return open.call(this, pre + n, ...v); };
    F.deleteDatabase = function (n) { return deleteDatabase.call(this, pre + n); };
    if (databases) F.databases = async function () { return (await databases.call(this)).filter((d) => d.name.startsWith(pre)).map((d) => ({ ...d, name: d.name.slice(pre.length) })); };
    const off = () => Promise.reject(new DOMException('Not available in AppBox', 'NotSupportedError'));
    put(navigator, 'serviceWorker', { controller: null, ready: new Promise(() => {}), register: off, getRegistration: async () => undefined, getRegistrations: async () => [], addEventListener() {}, removeEventListener() {}, startMessages() {} });
    put(window, 'caches', { open: off, delete: async () => false, has: async () => false, keys: async () => [], match: async () => undefined });
  }
}
/* The box already keeps apps clear of the notch, so an app must not add that space again. The bottom edge is left to the app. */
const noInsets = (css) => css.replace(/env\(\s*safe-area-inset-(?:top|left|right)\s*(?:,(?:[^()]|\([^()]*\))*)?\)/gi, '0px');
function prepare(html, data, key, id) {
  html = noInsets(html);
  const j = (v) => JSON.stringify(v ?? null).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');
  const s = `<script>(${shim})(${j(data)},${j(key)},${j(id)});document.currentScript.remove()</` + 'script>';
  const at = html.match(/^(?:\s|\ufeff|<!--[\s\S]*?-->|<!doctype[^>]*>|<html[^>]*>|<head[^>]*>)*/i)[0].length;
  return html.slice(0, at) + s + html.slice(at);
}
