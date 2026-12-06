import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIcon } from '../lib/png.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 19000 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;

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

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else {
      const stat = statSync(full);
      out.push(`${path.relative(base, full)}|${stat.size}|${Math.round(stat.mtimeMs)}`);
    }
  }
  return out.sort().join('\n');
}

async function startServer(port = PORT, extraArgs = []) {
  const child = spawn(process.execPath, ['server.js', '--port', String(port), ...extraArgs], {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    if (process.env.VERBOSE) process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));

  for (let i = 0; i < 120; i++) {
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
  await sleep(150);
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

const icon = makeIcon(64);
const payload = new Uint8Array(icon);

console.log(`\n照片桥 · 集成测试  (port ${PORT})\n`);

const before = walk(ROOT);
const server = await startServer();

try {
  await okAsync('GET /api/ping 认出自己', async () => {
    const body = await fetch(`${BASE}/api/ping`).then((r) => r.json());
    assert.equal(body.app, 'photo-bridge');
    assert.equal(body.ok, true);
  });

  await okAsync('GET /api/status 给出局域网地址', async () => {
    const body = await fetch(`${BASE}/api/status`).then((r) => r.json());
    assert.match(body.baseUrl, /^http:\/\/[\d.]+:\d+$/);
    assert.equal(body.stats.count, 0);
  });

  await okAsync('看板页面能打开', async () => {
    const response = await fetch(`${BASE}/`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.ok(html.includes('照片桥'));
    assert.ok(html.includes('不落盘'));
  });

  let firstId = '';

  await okAsync('POST /api/upload 接收原图', async () => {
    const response = await fetch(`${BASE}/api/upload?name=IMG_0001.png&w=64&h=64`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: payload,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.duplicate, false);
    assert.equal(body.count, 1);
    firstId = body.id;
    assert.ok(firstId);
  });

  await okAsync('同一张再传一次会被识别为重复', async () => {
    const response = await fetch(`${BASE}/api/upload?name=IMG_0001-copy.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: payload,
    });
    const body = await response.json();
    assert.equal(body.duplicate, true);
    assert.equal(body.count, 1);
  });

  await okAsync('列表只返回元数据，不带图片数据', async () => {
    const body = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    assert.equal(body.items.length, 1);
    const item = body.items[0];
    assert.equal(item.name, 'IMG_0001.png');
    assert.equal(item.size, payload.byteLength);
    assert.equal(item.width, 64);
    assert.ok(!('buffer' in item));
  });

  await okAsync('原图字节完全一致，并且禁止缓存/下载', async () => {
    const response = await fetch(`${BASE}/api/photos/${firstId}/raw`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, payload.byteLength);
    assert.ok(bytes.equals(Buffer.from(payload)));
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    assert.match(response.headers.get('content-disposition') || '', /^inline/);
  });

  await okAsync('multipart 上传带缩略图', async () => {
    const multipartBytes = Buffer.concat([Buffer.from(payload), Buffer.from([9, 9, 9])]);
    const form = new FormData();
    form.append('file', new Blob([multipartBytes], { type: 'image/jpeg' }), 'IMG_0002.jpg');
    form.append('thumb', new Blob([Buffer.from('thumb-bytes')], { type: 'image/jpeg' }), 'thumb.jpg');

    const response = await fetch(`${BASE}/api/upload?w=100&h=80&source=app`, {
      method: 'POST',
      body: form,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.duplicate, false);
    assert.equal(body.count, 2);

    const list = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    const item = list.items.find((entry) => entry.name === 'IMG_0002.jpg');
    assert.ok(item, '找到刚上传的照片');
    assert.equal(item.hasThumb, true);
    assert.equal(item.source, 'app');
    assert.equal(item.height, 80);

    const thumb = await fetch(`${BASE}/api/photos/${item.id}/thumb`);
    assert.equal(Buffer.from(await thumb.arrayBuffer()).toString(), 'thumb-bytes');
  });

  await okAsync('新照片通过 SSE 实时推给看板', async () => {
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
      body: new Uint8Array(Buffer.concat([Buffer.from([0x89]), Buffer.from('second-photo')])),
    });
    assert.equal(response.status, 200);

    for (let i = 0; i < 30 && received.length === 0; i++) await sleep(50);
    controller.abort();
    await stream.catch(() => {});

    assert.equal(received.length, 1);
    assert.equal(received[0].name, 'IMG_0003.png');
  });

  await okAsync('DELETE 单张', async () => {
    const response = await fetch(`${BASE}/api/photos/${firstId}`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    const gone = await fetch(`${BASE}/api/photos/${firstId}/raw`);
    assert.equal(gone.status, 404);
  });

  await okAsync('DELETE 清空', async () => {
    const response = await fetch(`${BASE}/api/photos`, { method: 'DELETE' });
    const body = await response.json();
    assert.equal(body.ok, true);
    const list = await fetch(`${BASE}/api/photos`).then((r) => r.json());
    assert.equal(list.items.length, 0);
  });

  await okAsync('目录穿越拿不到源码', async () => {
    const response = await fetch(`${BASE}/..%2fserver.js`);
    assert.ok([403, 404].includes(response.status), `status ${response.status}`);
    const text = await response.text();
    assert.ok(!text.includes('PhotoStore'));
  });

  await okAsync('二维码接口可用', async () => {
    const response = await fetch(`${BASE}/api/qr.png?text=${encodeURIComponent(BASE)}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length > 200, 'png 有内容');
  });

  await okAsync('内存上限触发淘汰', async () => {
    const capPort = PORT + 1;
    const capBase = `http://127.0.0.1:${capPort}`;
    const capped = await startServer(capPort, ['--max-items', '2']);
    try {
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const bytes = Buffer.concat([Buffer.from(`photo-${i}-`), Buffer.alloc(32, i + 1)]);
        const response = await fetch(`${capBase}/api/upload?name=cap-${i}.jpg`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/jpeg' },
          body: bytes,
        });
        const body = await response.json();
        ids.push(body.id);
      }
      const list = await fetch(`${capBase}/api/photos`).then((r) => r.json());
      assert.equal(list.items.length, 2);
      assert.ok(!list.items.some((item) => item.id === ids[0]), '最旧的一张被丢掉');
      const gone = await fetch(`${capBase}/api/photos/${ids[0]}/raw`);
      assert.equal(gone.status, 404);
    } finally {
      await stopServer(capped);
    }
  });
} finally {
  await stopServer(server);
}

await okAsync('整个过程没有往磁盘写过东西', async () => {
  const after = walk(ROOT);
  if (before !== after) {
    const beforeSet = new Set(before.split('\n'));
    const added = after.split('\n').filter((line) => !beforeSet.has(line));
    throw new Error(`多出了文件/被改动：\n${added.join('\n')}`);
  }
});

console.log(`\n${passesSummary()}`);
process.exit(failures.length ? 1 : 0);

function passesSummary() {
  if (!failures.length) return `全部通过：${passed} 项`;
  return `通过 ${passed} 项，失败 ${failures.length} 项：\n` +
    failures.map(({ name, error }) => ` - ${name}: ${error.message}`).join('\n');
}
