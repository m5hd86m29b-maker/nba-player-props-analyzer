#!/usr/bin/env node
/**
 * NBA Player Props Analyzer – zero-dependency server, installable app version
 * Based on github.com/BelNaruto/nba-player-props-analyzer (MIT)
 *
 * Env vars:
 *   RAPIDAPI_KEY  your RapidAPI key (omit for demo mode)
 *   APP_PASSWORD  password for the login screen (omit to disable login)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const KEY = process.env.RAPIDAPI_KEY || '';
const PASS = process.env.APP_PASSWORD || '';
const HOST = 'api-basketball-nba.p.rapidapi.com';
const DEMO = !KEY || process.env.DEMO === '1';
const PUBLIC = path.join(__dirname, 'public');
const TOKEN = crypto.createHash('sha256').update('props:' + PASS).digest('hex');

// Only these routes are forwarded. [regex, allowed query params, demo file]
const ROUTES = [
  [/^\/v2\/players\/search$/, ['q', 'league'], 'search.json'],
  [/^\/v2\/players\/\d+\/trends$/, ['stat', 'line', 'opponent', 'season', 'league'], 'trends.json'],
  [/^\/v2\/players\/\d+\/projection$/, ['lines', 'stat', 'line', 'opponent', 'home', 'league'], 'projection.json'],
  [/^\/v2\/players\/\d+$/, ['league'], 'player.json'],
];

const cache = new Map();
const MAX_CACHE = 500;
const hits = new Map();
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

// ---------- App (PWA) bits ----------
const HEAD_TAGS =
  '<link rel="manifest" href="/manifest.json">' +
  '<link rel="apple-touch-icon" href="/icon-180.png">' +
  '<meta name="apple-mobile-web-app-capable" content="yes">' +
  '<meta name="mobile-web-app-capable" content="yes">' +
  '<meta name="apple-mobile-web-app-title" content="Props">' +
  '<meta name="apple-mobile-web-app-status-bar-style" content="black">' +
  '<meta name="theme-color" content="#1e2327">';

const MANIFEST = JSON.stringify({
  name: 'NBA Props Analyzer', short_name: 'Props', start_url: '/', display: 'standalone',
  background_color: '#1e2327', theme_color: '#1e2327',
  icons: [
    { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
});

// Tiny PNG encoder so the icon needs no image file
const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(buf) {
  let c = ~0;
  for (const x of buf) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
function png(size) {
  const row = size * 4 + 1, raw = Buffer.alloc(row * size);
  const c = size / 2, r = size * 0.38, w = size * 0.018;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - c, dy = y - c;
      let col = [30, 35, 39];
      if (Math.hypot(dx, dy) < r) {
        const seam = Math.abs(dx) < w || Math.abs(dy) < w ||
          Math.abs(Math.hypot(dx - r * 1.1, dy) - r * 0.8) < w ||
          Math.abs(Math.hypot(dx + r * 1.1, dy) - r * 0.8) < w;
        col = seam ? [20, 20, 20] : [238, 108, 42];
      }
      const i = y * row + 1 + x * 4;
      raw[i] = col[0]; raw[i + 1] = col[1]; raw[i + 2] = col[2]; raw[i + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
const ICONS = { '/icon-180.png': png(180), '/icon-512.png': png(512) };

const LOGIN = (msg = '') => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${HEAD_TAGS}<title>Props – Log in</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#1e2327;color:#eee;font:16px -apple-system,system-ui,sans-serif}
form{display:grid;gap:12px;width:min(320px,85vw)}input,button{font:inherit;padding:14px;border-radius:10px;border:0}
button{background:#ee6c2a;color:#fff;font-weight:600}p{color:#f88;margin:0;min-height:1em}</style></head>
<body><form method="post" action="/login"><h2 style="margin:0">🏀 NBA Props</h2>
<input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>
<button>Log in</button><p>${msg}</p></form></body></html>`;

// ---------- Helpers ----------
function send(res, status, body, type = 'application/json', extra = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
  res.end(body);
}
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
}
function limited(req, kind, max) {
  const key = kind + ':' + clientIp(req), now = Date.now();
  if (hits.size > 10000) hits.clear();
  const h = hits.get(key) || { n: 0, t: now };
  if (now - h.t > 60000) { h.n = 0; h.t = now; }
  h.n++; hits.set(key, h);
  return h.n > max;
}
function authed(req) {
  return !PASS || (req.headers.cookie || '').split(/;\s*/).includes('auth=' + TOKEN);
}
const HTML = 'text/html; charset=utf-8';

// ---------- Server ----------
http
  .createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');

      // Public: app manifest and icons
      if (u.pathname === '/manifest.json') return send(res, 200, MANIFEST, 'application/manifest+json');
      if (ICONS[u.pathname]) return send(res, 200, ICONS[u.pathname], 'image/png', { 'cache-control': 'public, max-age=86400' });

      // Login
      if (u.pathname === '/login' && req.method === 'POST') {
        if (limited(req, 'login', 10)) return send(res, 429, LOGIN('Too many tries. Wait a minute.'), HTML);
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 1000) break; }
        const given = crypto.createHash('sha256')
          .update('props:' + (new URLSearchParams(body).get('password') || '')).digest();
        if (PASS && crypto.timingSafeEqual(given, Buffer.from(TOKEN, 'hex'))) {
          const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
          return send(res, 302, '', 'text/plain', {
            location: '/',
            'set-cookie': `auth=${TOKEN}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax${secure}`,
          });
        }
        return send(res, 401, LOGIN('Wrong password.'), HTML);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '{"error":{"status":405}}');
      if (!authed(req)) {
        if (u.pathname.startsWith('/api/')) return send(res, 401, '{"error":{"status":401,"message":"Log in first"}}');
        return send(res, 200, LOGIN(), HTML);
      }

      // API proxy
      if (u.pathname === '/api/config') return send(res, 200, JSON.stringify({ demo: DEMO }));
      if (u.pathname.startsWith('/api/')) {
        const route = u.pathname.slice(4);
        const rule = ROUTES.find(([re]) => re.test(route));
        if (!rule) return send(res, 404, '{"error":{"status":404,"message":"Unknown route"}}');
        if (DEMO) return send(res, 200, fs.readFileSync(path.join(__dirname, 'demo', rule[2])));

        const url = new URL(`https://${HOST}${route}`);
        rule[1].forEach((p) => u.searchParams.has(p) && url.searchParams.set(p, u.searchParams.get(p)));
        const ck = url.toString();
        const hit = cache.get(ck);
        if (hit && Date.now() < hit.exp) return send(res, 200, hit.body);
        if (limited(req, 'api', 30)) return send(res, 429, '{"error":{"status":429,"message":"Slow down"}}');

        const r = await fetch(url, {
          headers: { 'x-rapidapi-host': HOST, 'x-rapidapi-key': KEY },
          signal: AbortSignal.timeout(8000),
        });
        const body = await r.text();
        if (r.ok) {
          let ttl = 60;
          try { ttl = JSON.parse(body).meta?.cacheTtlSeconds ?? 60; } catch {}
          ttl = Math.min(Math.max(Number(ttl) || 60, 0), 3600);
          if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
          cache.set(ck, { body, exp: Date.now() + ttl * 1000 });
        }
        return send(res, r.status, body);
      }

      // Static files (adds the app tags to index.html automatically)
      const file = path.join(PUBLIC, u.pathname === '/' ? 'index.html' : path.normalize(u.pathname));
      if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory())
        return send(res, 404, 'Not found', 'text/plain');
      let data = fs.readFileSync(file);
      if (path.basename(file) === 'index.html')
        data = data.toString().replace(/<head[^>]*>/i, (m) => m + HEAD_TAGS);
      send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
    } catch (e) {
      console.error(e);
      send(res, 502, '{"error":{"status":502,"message":"Upstream error"}}');
    }
  })
  .listen(PORT, () => console.log(`NBA Player Props Analyzer on http://localhost:${PORT}${DEMO ? ' (DEMO mode – sample data)' : ''}`));