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
import crypto from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, stat, unlink, writeFile, mkdir } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { PhotoStore, meta } from './lib/store.js';
import { TransferStore, meta as fileMeta } from './lib/transfer.js';
import { makeIcon } from './lib/png.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const MAX_UPLOAD = 80 * 1024 * 1024;
const VERSION = '1.2.0';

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

/** 互传目录：和照片缓存分开，看板关掉也不动它，重启后还在。 */
function defaultTransferDir() {
  const base =
    process.env.LOCALAPPDATA ||
    process.env.XDG_CACHE_HOME ||
    path.join(os.homedir(), '.cache');
  return path.join(base, 'PhotoBridge', 'transfer');
}

const TRANSFER_DIR = path.resolve(process.env.PHOTO_BRIDGE_TRANSFER ?? arg('transfer-dir', defaultTransferDir()));
const MAX_FILE = num(process.env.MAX_FILE ?? arg('max-file', 2 * 1024 ** 3), 2 * 1024 ** 3);
const TRANSFER_TTL_HOURS = num(process.env.TRANSFER_TTL_HOURS ?? arg('transfer-ttl', 168), 168);

const store = new PhotoStore({
  dir: CACHE_DIR,
  maxItems: num(process.env.MAX_ITEMS ?? arg('max-items', 80), 80),
  maxBytes: num(process.env.MAX_BYTES ?? arg('max-bytes', 800 * 1024 * 1024), 800 * 1024 * 1024),
});

const transfer = new TransferStore({
  dir: TRANSFER_DIR,
  maxItems: num(process.env.TRANSFER_MAX_ITEMS ?? arg('transfer-max-items', 500), 500),
  maxBytes: num(process.env.TRANSFER_MAX_BYTES ?? arg('transfer-max-bytes', 4 * 1024 ** 3), 4 * 1024 ** 3),
  ttlMs: TRANSFER_TTL_HOURS * 3600 * 1000,
});

/* ---------------------------------------------- 「这台机接过 iPad 吗」的记忆 */

/**
 * 缓存目录关页就清空，但「有没有接过 iPad」这个事实不该跟着丢：
 * 否则每次重启看板都显示「用 App 扫码」，明明早就连过了。
 */
const STATE_FILE = path.join(path.dirname(CACHE_DIR), '.photo-bridge-state.json');
let lastUploadAt = 0;
let uploadsThisRun = 0;
let stateSaveTimer = null;

async function loadState() {
  try {
    const raw = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    lastUploadAt = Number(raw?.lastUploadAt) || 0;
  } catch {
    lastUploadAt = 0;
  }
}

async function saveState() {
  try {
    await mkdir(path.dirname(STATE_FILE), { recursive: true });
    await writeFile(STATE_FILE, JSON.stringify({ lastUploadAt }));
  } catch {
    /* 记不住也不影响收照片 */
  }
}

function noteUpload() {
  lastUploadAt = Date.now();
  uploadsThisRun += 1;
  if (stateSaveTimer) return;
  stateSaveTimer = setTimeout(() => {
    stateSaveTimer = null;
    saveState();
  }, 500).unref();
}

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

/* 互传有自己的推送通道：手机页面/互传面板不占用「看板在线」名额，否则照片缓存永远清不掉 */
const fileWatchers = new Set();

function broadcastFile(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of fileWatchers) {
    try {
      res.write(payload);
    } catch {
      fileWatchers.delete(res);
    }
  }
}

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
    noteUpload();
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

/* ------------------------------------------------------------ file transfer */

const unlinkQuiet = (file) => unlink(file).catch(() => {});

function contentDisposition(kind, name) {
  const ascii = String(name)
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * 任意文件上传（电脑 → 手机、手机 → 电脑共用）。
 * 原始 body 直接流式落盘，不整块读进内存，所以能传几百 MB 的视频。
 */
async function handleSend(req, res, url) {
  const q = url.searchParams;
  const from = q.get('from') === 'phone' ? 'phone' : 'pc';
  const name = (q.get('name') || '').trim();
  let mime = String(q.get('type') || req.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!mime) mime = 'application/octet-stream';

  const declared = Number(req.headers['content-length'] || 0);
  if (declared && declared > MAX_FILE) {
    // 先把请求体抽干再答复，否则客户端还在写，会看到连接被重置而不是 413
    req.resume();
    res.setHeader('Connection', 'close');
    return text(res, 413, `文件太大（上限 ${Math.round(MAX_FILE / 1024 / 1024)} MB）`);
  }

  const tmpPath = transfer.incomingPath();
  const hash = crypto.createHash('sha1');
  let size = 0;

  const out = createWriteStream(tmpPath);
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > MAX_FILE) {
        cb(Object.assign(new Error('file too large'), { status: 413 }));
        return;
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  try {
    await pipeline(req, meter, out);
  } catch (err) {
    out.destroy();
    await unlinkQuiet(tmpPath);
    const tooBig = err?.status === 413;
    if (!res.headersSent) {
      text(res, tooBig ? 413 : 400, tooBig ? '文件太大，已被拒绝' : '传输中断，文件没有保存');
    }
    if (tooBig && !req.destroyed) {
      // 响应写完后掐断连接，别让对方继续白传
      res.on('finish', () => {
        if (!req.destroyed) req.destroy();
      });
    }
    return;
  }

  if (!size) {
    await unlinkQuiet(tmpPath);
    return text(res, 400, '没有收到文件内容');
  }

  const result = await transfer.commit({ tmpPath, name, mime, from, size, hash: hash.digest('hex') });
  if (!result.duplicate) {
    broadcastFile('file-add', fileMeta(result.record));
    if (result.evicted.length) broadcastFile('file-remove', { ids: result.evicted });
    console.log(
      `  ⇄ ${from === 'phone' ? '手机→电脑' : '电脑→手机'}  ${result.record.name}  ${(size / 1024 / 1024).toFixed(2)} MB  (${transfer.items.size} 个 / ${(transfer.bytes / 1024 / 1024).toFixed(1)} MB)`
    );
  }
  return json(res, 200, { ok: true, duplicate: result.duplicate, item: fileMeta(result.record), evicted: result.evicted });
}

/** 在资源管理器里打开互传目录（Windows）。 */
function openFolder(dir) {
  if (process.platform !== 'win32') return false;
  if (process.env.PHOTO_BRIDGE_NO_SHELL === '1') return true; // 测试用：只验证接口
  try {
    const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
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
        files: transfer.stats(),
        transferUrl: `http://${ip}:${activePort}/t`,
        maxFile: MAX_FILE,
        lastUploadAt: lastUploadAt || null,
        uploads: uploadsThisRun,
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

    /* ---- 互传：实时通道（不占用看板名额） ---- */
    if (url.pathname === '/api/file-events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 2000\n\n`);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ items: transfer.list(), stats: transfer.stats() })}\n\n`);
      fileWatchers.add(res);
      res.socket?.setKeepAlive(true, 10_000);

      const beat = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(beat);
          fileWatchers.delete(res);
          return;
        }
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          clearInterval(beat);
          fileWatchers.delete(res);
        }
      }, 25000);

      req.on('close', () => {
        clearInterval(beat);
        fileWatchers.delete(res);
      });
      return;
    }

    /* ---- 互传：上传（两边共用） ---- */
    if (url.pathname === '/api/send' && (method === 'POST' || method === 'PUT')) {
      return await handleSend(req, res, url);
    }

    /* ---- 互传：列表 / 清空 ---- */
    if (url.pathname === '/api/files' && method === 'GET') {
      const from = url.searchParams.get('from');
      return json(res, 200, {
        ok: true,
        items: transfer.list({ from: from === 'pc' || from === 'phone' ? from : null }),
        stats: transfer.stats(),
        ttlHours: TRANSFER_TTL_HOURS,
      });
    }

    if (url.pathname === '/api/files' && method === 'DELETE') {
      const from = url.searchParams.get('from');
      const ids = await transfer.clear({ from: from === 'pc' || from === 'phone' ? from : null });
      if (ids.length) broadcastFile('file-remove', { ids });
      return json(res, 200, { ok: true, removed: ids });
    }

    /* ---- 互传：单个文件 预览 / 下载 / 删除 ---- */
    const fileMatch = /^\/api\/files\/([\w-]+)(\/dl)?$/.exec(url.pathname);
    if (fileMatch) {
      const rec = transfer.get(fileMatch[1]);
      if (!rec) return text(res, 404, '文件已不在互传列表里（可能过期或被删）');

      if (method === 'DELETE' && !fileMatch[2]) {
        await transfer.remove(rec.id);
        broadcastFile('file-remove', { ids: [rec.id] });
        return json(res, 200, { ok: true });
      }

      const info = await stat(rec.file).catch(() => null);
      if (!info) return text(res, 404, '文件已经不在了');

      const inline = !fileMatch[2] && /^(image|video|audio|text|application\/pdf)/.test(rec.mime);
      res.writeHead(200, {
        'Content-Type': rec.mime,
        'Content-Length': info.size,
        'Cache-Control': 'no-store',
        'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', rec.name),
        'Accept-Ranges': 'none',
        'X-File-Name': encodeURIComponent(rec.name),
      });
      if (method === 'HEAD') return res.end();

      const stream = createReadStream(rec.file);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }

    /* ---- 互传：打开所在文件夹（Windows） ---- */
    if (url.pathname === '/api/open-folder' && method === 'POST') {
      if (!openFolder(transfer.dir)) return text(res, 400, '这个系统不支持自动打开文件夹');
      return json(res, 200, { ok: true, dir: transfer.dir });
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

    if (method === 'GET' || method === 'HEAD') {
      if (url.pathname === '/t' || url.pathname === '/t/') url.pathname = '/transfer.html';
      return await serveStatic(req, res, url);
    }
    return text(res, 405, 'method not allowed');
  } catch (err) {
    console.error('  ! ', err);
    if (!res.headersSent) text(res, 500, err.message || 'server error');
    else res.end();
  }
});

await store.init();
await loadState();
await transfer.init();

// 互传目录的过期清理：一分钟扫一次，过期/超量的连同文件一起删
setInterval(() => {
  transfer.sweep().then((ids) => {
    if (!ids.length) return;
    broadcastFile('file-remove', { ids });
    console.log(`  × 互传目录清理了 ${ids.length} 个过期文件`);
  });
}, 60_000).unref();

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
  console.log(`  手机互传   ${baseUrl}/t   （手机浏览器打开，双向传照片/文件）`);
  if (ips.length > 1) {
    console.log(`  其它网卡   ${ips.slice(1).map((i) => `http://${i.address}:${port}`).join('  ')}`);
  }
  console.log('');
  console.log(`  缓存目录   ${store.dir}`);
  console.log(`  最多保留   ${store.maxItems} 张（再新的进来，最旧的连同文件一起删掉）`);
  console.log(`  看板全关   ${Math.round(CLEAR_DELAY / 1000)} 秒后自动清空整个缓存目录`);
  console.log(`  互传目录   ${transfer.dir}`);
  console.log(`  互传保留   ${transfer.stats().ttlDays} 天 / 最多 ${transfer.maxItems} 个`);
  console.log('  按 Ctrl+C 停止 —— 缓存目录一并删除，互传文件保留');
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
    transfer.flushSync();
    console.log(`\n  已停止，缓存目录已删除（${cleared} 张）；互传文件保留在 ${transfer.dir}`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
