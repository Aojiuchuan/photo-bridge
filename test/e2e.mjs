import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIcon } from '../lib/png.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 19000 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const CACHE = path.join(os.tmpdir(), `pb-test-cache-${process.pid}-${Date.now()}`);
const CLEAR_DELAY = 600;

let passed = 0;
const failures = [];

function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  \u2717 ${name}\n      ${error.message}`);
  }
}

async function okAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  \u2717 ${name}\n      ${error.message}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(50);
  }
  return false;
}

function cacheFiles() {
  try {
    return readdirSync(CACHE);
  } catch {
    return [];
  }
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else {
      const info = statSync(full);
      out.push(`${path.relative(base, full)}|${info.size}|${Math.round(info.mtimeMs)}`);
    }
  }
  return out.sort().join('\n');
}

function serverArgs(port, extra = []) {
  return ['server.js', '--port', String(port), '--cache-dir', CACHE, '--clear-delay', String(CLEAR_DELAY), ...extra];
}

async function startServer(port = PORT, extra = []) {
  const child = spawn(process.execPath, serverArgs(port, extra), {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    if (process.env.VERBOSE) process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));

  for (let i = 0; i < 150; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/ping`);
      if (response.ok) return child;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  child.kill();
  throw new Error('server did not start');
}

async function stopServer(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await sleep(250);
}

async function sse(url, handler, signal) {
  const response = await fetch(url, { signal, headers: { Accept: 'text/event-stream' } });
  assert.equal(response.status, 200, 'sse status');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let event = 'message';
        const data = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trim());
        }
        if (data.length) handler(event, data.join('\n'));
      }
    }
  } catch (error) {
    if (error?.name !== 'AbortError') throw error;
  }
}

const png = makeIcon(64);
const photoBytes = new Uint8Array(png);

console.log(`\n照片桥 · 集成测试  (port ${PORT})\n`);

const before = walk(ROOT);
let server = await startServer();

try {
  await okAsync('GET /api/ping 认出自己', async () => {
    const body = await fetch(`${BASE}/api/ping`).then((r) => r.json());
    assert.equal(body.app, 'photo-bridge');
  });

  await okAsync('status 报告缓存目录与 80 张上限', async () => {
    const body = await fetch(`${BASE}/api/status`).then((r) => r.json());
    assert.match(body.baseUrl, /^http:\/\/[\d.]+:\d+$/);
    assert.equal(body.stats.count, 0);
    assert.equal(body.stats.maxItems, 80);
    assert.equal(path.resolve(body.cacheDir), path.resolve(CACHE));
  });

  let firstId = '';

  await okAsync('上传后确实落成缓存文件', async () => {
    const response = await fetch(`${BASE}/api/upload?name=IMG_0001.png&w=64&h=64`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: photoBytes,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.duplicate, false);
    assert.equal(body.count, 1);
    firstId = body.id;

    const files = cacheFiles();
    assert.equal(files.length, 1, `缓存里应只有 1 个文件，实际 ${files.join(', ')}`);
    assert.ok(files[0].startsWith(firstId));
  });

  await okAsync('同一张再传一次按内容去重', async () => {
    const response = await fetch(`${BASE}/api/upload?name=copy.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: photoBytes,
    });
    const body = await response.json();
    assert.equal(body.duplicate, true);
    assert.equal(body.count, 1);
    assert.equal(cacheFiles().length, 1);
  });

  await okAsync('列表只返回元数据', async () => {
    const body = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    assert.equal(body.items.length, 1);
    const item = body.items[0];
    assert.equal(item.name, 'IMG_0001.png');
    assert.equal(item.size, photoBytes.byteLength);
    assert.ok(!('buffer' in item));
    assert.ok(!('file' in item));
  });

  await okAsync('原图字节一致，禁止缓存/下载', async () => {
    const response = await fetch(`${BASE}/api/photos/${firstId}/raw`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.equals(Buffer.from(photoBytes)));
    assert.equal(Number(response.headers.get('content-length')), photoBytes.byteLength);
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    assert.match(response.headers.get('content-disposition') || '', /^inline/);
  });

  await okAsync('multipart 上传带缩略图（两个文件）', async () => {
    const bytes = Buffer.concat([Buffer.from(photoBytes), Buffer.from([7, 7])]);
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/jpeg' }), 'IMG_0002.jpg');
    form.append('thumb', new Blob([Buffer.from('thumb-bytes')], { type: 'image/jpeg' }), 'thumb.jpg');

    const response = await fetch(`${BASE}/api/upload?w=100&h=80&source=app`, { method: 'POST', body: form });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);

    const list = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    const item = list.items.find((entry) => entry.name === 'IMG_0002.jpg');
    assert.ok(item);
    assert.equal(item.hasThumb, true);
    assert.equal(cacheFiles().filter((f) => f.startsWith(item.id)).length, 2, '原图 + 缩略图');

    const thumb = await fetch(`${BASE}/api/photos/${item.id}/thumb`);
    assert.equal(Buffer.from(await thumb.arrayBuffer()).toString(), 'thumb-bytes');
  });

  await okAsync('新照片通过 SSE 实时推送', async () => {
    const controller = new AbortController();
    const received = [];
    const stream = sse(
      `${BASE}/api/events`,
      (event, data) => {
        if (event === 'add') received.push(JSON.parse(data));
      },
      controller.signal
    );

    await sleep(250);
    const response = await fetch(`${BASE}/api/upload?name=IMG_0003.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.concat([Buffer.from([0x89]), Buffer.from('second-photo')]),
    });
    assert.equal(response.status, 200);

    for (let i = 0; i < 40 && received.length === 0; i++) await sleep(50);
    controller.abort();
    await stream.catch(() => {});

    assert.equal(received.length, 1);
    assert.equal(received[0].name, 'IMG_0003.png');
  });

  await okAsync('DELETE 单张会连文件一起删', async () => {
    const response = await fetch(`${BASE}/api/photos/${firstId}`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal((await fetch(`${BASE}/api/photos/${firstId}/raw`)).status, 404);
    assert.ok(!cacheFiles().some((f) => f.startsWith(firstId)), '缓存文件已删除');
  });

  await okAsync('DELETE 清空 → 目录空', async () => {
    const body = await fetch(`${BASE}/api/photos`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(body.ok, true);
    assert.equal(cacheFiles().length, 0);
  });

  await okAsync('只保留最近 80 张，旧的连文件一起淘汰', async () => {
    const ids = [];
    for (let i = 0; i < 85; i++) {
      const bytes = Buffer.concat([Buffer.from(`photo-${i}-`), Buffer.alloc(24, i % 251)]);
      const response = await fetch(`${BASE}/api/upload?name=cap-${i}.jpg`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: bytes,
      });
      assert.equal(response.status, 200);
      ids.push((await response.json()).id);
    }

    const list = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    assert.equal(list.items.length, 80);
    assert.ok(list.items[0].name === 'cap-84.jpg', '最新一张在最前');
    assert.ok(!list.items.some((item) => item.id === ids[0]), '最旧的一张被淘汰');
    assert.equal(cacheFiles().length, 80);
    assert.equal((await fetch(`${BASE}/api/photos/${ids[0]}/raw`)).status, 404);
  });

  await okAsync('看板全部关闭后自动清空整个缓存目录', async () => {
    const controller = new AbortController();
    const stream = sse(`${BASE}/api/events`, () => {}, controller.signal);
    await sleep(300);
    assert.equal(cacheFiles().length, 80, '看板开着时缓存还在');

    controller.abort();
    await stream.catch(() => {});

    const emptied = await waitFor(() => cacheFiles().length === 0, CLEAR_DELAY + 2500);
    assert.ok(emptied, `关页后缓存应被清空，实际还有 ${cacheFiles().length} 个文件`);
    const list = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    assert.equal(list.items.length, 0);
  });

  await okAsync('目录穿越拿不到源码', async () => {
    const response = await fetch(`${BASE}/..%2fserver.js`);
    assert.ok([403, 404].includes(response.status));
    assert.ok(!(await response.text()).includes('PhotoStore'));
  });

  await okAsync('二维码接口可用', async () => {
    const response = await fetch(`${BASE}/api/qr.png?text=${encodeURIComponent(BASE)}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await response.arrayBuffer()).length > 200);
  });

  await okAsync('重启前残留的缓存会被清掉', async () => {
    await stopServer(server);
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(path.join(CACHE, 'leftover.jpg'), 'stale');
    assert.equal(cacheFiles().length, 1);

    server = await startServer();
    assert.deepEqual(cacheFiles(), []);
    const list = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    assert.equal(list.items.length, 0);
  });
} finally {
  await stopServer(server);
}

await okAsync('缓存目录之外没有多出任何文件', async () => {
  const after = walk(ROOT);
  if (before !== after) {
    const beforeSet = new Set(before.split('\n'));
    const added = after.split('\n').filter((line) => !beforeSet.has(line));
    throw new Error(`多出了文件/被改动：\n${added.join('\n')}`);
  }
});

await okAsync('进程退出后缓存目录已删除', async () => {
  assert.ok(!cacheFiles().length || !statSync(CACHE).isDirectory(), '缓存目录应为空或不存在');
});

console.log(`\n${passesSummary()}`);
process.exit(failures.length ? 1 : 0);

function passesSummary() {
  if (!failures.length) return `全部通过：${passed} 项`;
  return (
    `通过 ${passed} 项，失败 ${failures.length} 项：\n` +
    failures.map(({ name, error }) => ` - ${name}: ${error.message}`).join('\n')
  );
}
