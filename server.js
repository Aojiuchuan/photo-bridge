#!/usr/bin/env node
/**
 * 照片桥 · Photo Bridge
 * iPad → 电脑，局域网直连，只过内存，不落盘。
 *
 *   node server.js [--port 8787] [--max-items 400] [--max-bytes 419430400]
 */
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { createReadStream } from 'node:fs';
import { readFile, stat, rm, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { PhotoStore, meta } from './lib/store.js';
import { makeIcon } from './lib/png.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const MAX_UPLOAD = 80 * 1024 * 1024;
const VERSION = '1.1.0';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.split('=')[1];
  return fallback;
};
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

const PORT = num(process.env.PORT ?? arg('port', 8787), 8787);
let activePort = PORT;
const HOST = arg('host', '0.0.0.0');

/** 缓存目录：默认在 C 盘的 AppData\Local 下，随时可删。 */
function defaultCacheDir() {
  const base =
    process.env.LOCALAPPDATA ||
    process.env.XDG_CACHE_HOME ||
    path.join(os.homedir(), '.cache');
  return path.join(base, 'PhotoBridge', 'cache');
}

const CACHE_DIR = path.resolve(process.env.PHOTO_BRIDGE_CACHE ?? arg('cache-dir', defaultCacheDir()));
const CLEAR_DELAY = num(process.env.CLEAR_DELAY ?? arg('clear-delay', 8000), 8000);

const store = new PhotoStore({
  dir: CACHE_DIR,
  maxItems: num(process.env.MAX_ITEMS ?? arg('max-items', 80), 80),
  maxBytes: num(process.env.MAX_BYTES ?? arg('max-bytes', 800 * 1024 * 1024), 800 * 1024 * 1024),
});

/* ------------------------------------------------------------------ network */

function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^169\.254\./.test(a.address)) continue;
      out.push({ iface: name, address: a.address, private: isPrivate(a.address) });
    }
  }
  out.sort((a, b) => Number(b.private) - Number(a.private));
  return out;
}
const isPrivate = (ip) =>
  /^192\.168\./.test(ip) || /^10\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

const primaryIp = () => lanAddresses()[0]?.address ?? '127.0.0.1';

/* --------------------------------------------------------------------- sse */

const viewers = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of viewers) {
    try {
      res.write(payload);
    } catch {
      viewers.delete(res);
    }
  }
}

const viewerCount = () => viewers.size;

let wipeTimer = null;
let watched = false; // 这一轮缓存是否被看板看过（决定僵尸连接能不能被兜底清掉）
let lastViewerSeen = 0;

/** 最后一个看板关掉后，等一小会儿（容忍刷新/断线重连）再把缓存目录清空。 */
function scheduleWipe() {
  cancelWipe();
  wipeTimer = setTimeout(async () => {
    wipeTimer = null;
    if (viewers.size > 0) return;
    const cleared = await store.clear();
    watched = false;
    if (cleared) console.log(`  × 看板全部关闭，已清除 ${cleared} 张缓存（${store.dir}）`);
  }, CLEAR_DELAY);
}

function cancelWipe() {
  if (wipeTimer) {
    clearTimeout(wipeTimer);
    wipeTimer = null;
  }
}

function dropViewer(res) {
  if (!viewers.has(res)) return;
  viewers.delete(res);
  broadcast('viewers', { count: viewerCount() });
  if (viewers.size === 0) scheduleWipe();
}

// 兜底：浏览器被强杀时 TCP 可能半天不关，靠心跳和空闲扫描把缓存清掉。
setInterval(() => {
  if (viewers.size > 0) {
    lastViewerSeen = Date.now();
    watched = true;
    return;
  }
  if (!watched) return;
  if (Date.now() - lastViewerSeen < 45_000) return;
  if (!store.count) {
    watched = false;
    return;
  }
  store.clear().then((cleared) => {
    watched = false;
    if (cleared) console.log(`  × 看板长时间无连接，已清除 ${cleared} 张缓存`);
  });
}, 15_000).unref();

/* ------------------------------------------------------------------- utils */

const json = (res, code, obj) => {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
  res.end(body);
};

const text = (res, code, msg) => json(res, code, { ok: false, error: msg });

function readBody(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Split a multipart/form-data body into named parts. */
function parseMultipart(buf, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let cursor = buf.indexOf(delimiter);
  while (cursor >= 0) {
    let pos = cursor + delimiter.length;
    if (buf.slice(pos, pos + 2).toString('latin1') === '--') break;
    if (buf.slice(pos, pos + 2).toString('latin1') === '\r\n') pos += 2;
    const headerEnd = buf.indexOf('\r\n\r\n', pos);
    if (headerEnd < 0) break;
    const next = buf.indexOf(delimiter, headerEnd + 4);
    if (next < 0) break;
    let bodyEnd = next;
    if (buf[bodyEnd - 2] === 0x0d && buf[bodyEnd - 1] === 0x0a) bodyEnd -= 2;

    const rawHeaders = buf.slice(pos, headerEnd).toString('utf8');
    const headers = {};
    for (const line of rawHeaders.split('\r\n')) {
      const idx = line.indexOf(':');
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    const disposition = headers['content-disposition'] || '';
    const nameMatch = /name="([^"]*)"/i.exec(disposition);
    const fileMatch = /filename="([^"]*)"/i.exec(disposition);
    parts.push({
      field: nameMatch ? nameMatch[1] : '',
      filename: fileMatch ? fileMatch[1] : '',
      type: headers['content-type'] || '',
      data: buf.slice(headerEnd + 4, Math.max(headerEnd + 4, bodyEnd)),
    });
    cursor = next;
  }
  return parts;
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/* ------------------------------------------------------------------ icons */

const iconCache = new Map();
const iconFor = (size) => {
  if (!iconCache.has(size)) iconCache.set(size, makeIcon(size));
  return iconCache.get(size);
};

/* ----------------------------------------------------------------- upload */

async function handleUpload(req, res, url) {
  const ct = String(req.headers['content-type'] || '');
  const q = url.searchParams;
  const body = await readBody(req);

  let full = null;
  let thumb = null;
  let name = q.get('name') || '';
  let mime = q.get('type') || '';

  if (ct.includes('multipart/form-data')) {
    const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    const b = boundary ? boundary[1] || boundary[2] : null;
    if (!b) return text(res, 400, 'multipart 缺少 boundary');
    const parts = parseMultipart(body, b.trim());
    for (const p of parts) {
      if (p.field === 'thumb') thumb = p.data;
      else if (!full && p.data.length) {
        full = p.data;
        if (!mime && p.type) mime = p.type;
        if (!name && p.filename) name = p.filename;
      }
    }
  } else {
    full = body;
    if (!mime) mime = ct || 'image/jpeg';
  }

  if (!full || !full.length) return text(res, 400, '没有收到图片数据');
  mime = String(mime).split(';')[0].trim().toLowerCase() || 'image/jpeg';
  if (!mime.startsWith('image/') && mime !== 'application/octet-stream') {
    return text(res, 415, `不支持的格式：${mime}`);
  }
  if (mime === 'application/octet-stream') mime = 'image/jpeg';

  const width = num(q.get('w'), null);
  const height = num(q.get('h'), null);

  let result;
  try {
    result = await store.add({
      name,
      mime,
      buffer: full,
      thumb: thumb && thumb.length ? thumb : null,
      width,
      height,
      source: q.get('source') || 'pad',
    });
  } catch (err) {
    return text(res, 400, err.message);
  }

  if (!result.duplicate) {
    broadcast('add', meta(result.record));
    if (result.evicted.length) broadcast('evict', { ids: result.evicted });
    console.log(
      `  + ${result.record.name}  ${(result.record.size / 1024 / 1024).toFixed(2)} MB  (${store.count} 张 / ${(store.bytes / 1024 / 1024).toFixed(1)} MB)`
    );
  }

  return json(res, 200, {
    ok: true,
    duplicate: result.duplicate,
    id: result.record.id,
    name: result.record.name,
    count: store.count,
    evicted: result.evicted,
  });
}

/* ------------------------------------------------------------------ static */

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) return text(res, 403, 'forbidden');
  try {
    const buf = await readFile(file);
    const type = MIME_BY_EXT[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Content-Length': buf.length,
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  } catch {
    text(res, 404, 'not found');
  }
}

/* ------------------------------------------------------------------ routes */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { method } = req;

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  try {
    /* ---- realtime ---- */
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 2000\n\n`);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ items: store.list(), stats: store.stats(), viewers: viewerCount() })}\n\n`);
      viewers.add(res);
      cancelWipe();
      watched = true;
      lastViewerSeen = Date.now();
      res.socket?.setKeepAlive(true, 10_000);
      broadcast('viewers', { count: viewerCount() });

      const beat = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(beat);
          dropViewer(res);
          return;
        }
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          clearInterval(beat);
          dropViewer(res);
        }
      }, 15000);

      req.on('close', () => {
        clearInterval(beat);
        dropViewer(res);
      });
      return;
    }

    /* ---- metadata ---- */
    if (url.pathname === '/api/ping') {
      return json(res, 200, { ok: true, app: 'photo-bridge', version: VERSION, port: activePort });
    }

    if (url.pathname === '/api/status') {
      const ips = lanAddresses();
      const ip = ips[0]?.address ?? '127.0.0.1';
      return json(res, 200, {
        ok: true,
        version: VERSION,
        port: PORT,
        ips,
        lanIp: ip,
        baseUrl: `http://${ip}:${activePort}`,
        viewerUrl: `http://${ip}:${activePort}/`,
        stats: store.stats(),
        viewers: viewerCount(),
        startedAt: store.startedAt,
        cacheDir: store.dir,
        clearDelay: CLEAR_DELAY,
      });
    }

    if (url.pathname === '/api/photos' && method === 'GET') {
      return json(res, 200, { ok: true, items: store.list(), stats: store.stats() });
    }

    if (url.pathname === '/api/photos' && method === 'DELETE') {
      const n = await store.clear();
      broadcast('clear', { count: n });
      console.log(`  × 已清空 ${n} 张缓存`);
      return json(res, 200, { ok: true, cleared: n });
    }

    const photoMatch = /^\/api\/photos\/([\w-]+)(\/raw|\/thumb)?$/.exec(url.pathname);
    if (photoMatch) {
      const id = photoMatch[1];
      const kind = photoMatch[2];
      const rec = store.get(id);
      if (!rec) return text(res, 404, '照片已不在缓存里（可能已被回收）');

      if (method === 'DELETE' && !kind) {
        await store.remove(id);
        broadcast('remove', { id });
        return json(res, 200, { ok: true });
      }

      const useThumb = kind === '/thumb' && rec.thumbFile;
      const file = useThumb ? rec.thumbFile : rec.file;
      const type = useThumb ? rec.thumbMime || 'image/jpeg' : rec.mime;
      const info = await stat(file).catch(() => null);
      if (!info) return text(res, 404, '缓存文件已经不在了');

      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': info.size,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Content-Disposition': `inline; filename="${encodeURIComponent(rec.name)}"`,
        'X-Photo-Id': rec.id,
      });

      if (method === 'HEAD') return res.end();

      const stream = createReadStream(file);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }

    if (url.pathname === '/api/upload' && (method === 'POST' || method === 'PUT')) {
      return await handleUpload(req, res, url);
    }

    /* ---- qr / icons ---- */
    if (url.pathname === '/api/qr.png') {
      const target = url.searchParams.get('text') || `http://${primaryIp()}:${activePort}`;
      const size = Math.min(1024, Math.max(120, num(url.searchParams.get('size'), 420)));
      const png = await QRCode.toBuffer(target, { type: 'png', width: size, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0b0d10', light: '#ffffff' } });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': png.length });
      return res.end(png);
    }

    if (url.pathname === '/api/qr.svg') {
      const target = url.searchParams.get('text') || `http://${primaryIp()}:${activePort}`;
      const svg = await QRCode.toString(target, { type: 'svg', margin: 1, width: 360, errorCorrectionLevel: 'M', color: { dark: '#0b0d10', light: '#ffffff' } });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(svg);
    }

    if (url.pathname === '/favicon.ico' || url.pathname === '/icon-192.png' || url.pathname === '/apple-touch-icon.png') {
      const size = url.pathname === '/icon-192.png' ? 192 : 180;
      const png = iconFor(size);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'Content-Length': png.length });
      return res.end(png);
    }
    if (url.pathname === '/icon-512.png') {
      const png = iconFor(512);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'Content-Length': png.length });
      return res.end(png);
    }

    if (url.pathname.startsWith('/api/')) return text(res, 404, 'no such api');

    if (method === 'GET' || method === 'HEAD') return await serveStatic(req, res, url);
    return text(res, 405, 'method not allowed');
  } catch (err) {
    console.error('  ! ', err);
    if (!res.headersSent) text(res, 500, err.message || 'server error');
    else res.end();
  }
});

await store.init();

async function banner(port) {
  const ips = lanAddresses();
  const ip = ips[0]?.address ?? '127.0.0.1';
  const baseUrl = `http://${ip}:${port}`;
  console.log('');
  console.log('  ┌──────────────────────────────────────────────────────────┐');
  console.log('  │  照片桥 Photo Bridge  ·  iPad → 电脑 · 临时缓存，关页即清  │');
  console.log('  └──────────────────────────────────────────────────────────┘');
  console.log('');
  if (port !== PORT) {
    console.log(`  ! 端口 ${PORT} 被别的程序占用了，这次改用 ${port} —— App 里要重新扫码或改地址`);
    console.log('');
  }
  console.log(`  电脑看板   http://localhost:${port}/`);
  console.log(`  iPad App   ${baseUrl}   （在 App 里扫码或手动填这个地址）`);
  if (ips.length > 1) {
    console.log(`  其它网卡   ${ips.slice(1).map((i) => `http://${i.address}:${port}`).join('  ')}`);
  }
  console.log('');
  console.log(`  缓存目录   ${store.dir}`);
  console.log(`  最多保留   ${store.maxItems} 张（再新的进来，最旧的连同文件一起删掉）`);
  console.log(`  看板全关   ${Math.round(CLEAR_DELAY / 1000)} 秒后自动清空整个缓存目录`);
  console.log('  按 Ctrl+C 停止 —— 缓存目录一并删除');
  console.log('');
  try {
    const qr = await QRCode.toString(baseUrl, { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
    console.log('  iPad App 扫码直达：');
    console.log(qr.split('\n').map((l) => '  ' + l).join('\n'));
  } catch {
    /* QR is a nicety */
  }
  console.log('');
}

/** 端口被占用时不静默死掉：往后找一个能用的端口，并在终端说清楚。 */
function startListening(port, triesLeft = 8) {
  const onListening = () => {
    server.removeListener('error', onError);
    activePort = port;
    banner(port);
  };

  const onError = (err) => {
    // 这次没成，把这一次的回调摘掉，免得重试成功后两遍横幅一起放
    server.removeListener('listening', onListening);
    if (err && err.code === 'EADDRINUSE' && triesLeft > 0) {
      console.warn(`  ! 端口 ${port} 已被占用，改用 ${port + 1}`);
      setTimeout(() => startListening(port + 1, triesLeft - 1), 60);
      return;
    }
    console.error(`  ! 无法监听 ${port}: ${err?.message || err}`);
    process.exit(1);
  };

  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, HOST);
}

startListening(PORT);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    const cleared = store.clearSync();
    console.log(`\n  已停止，缓存目录已删除（${cleared} 张）。`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
