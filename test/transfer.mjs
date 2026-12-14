import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransferStore } from '../lib/transfer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 19500 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const STAMP = `${process.pid}-${Date.now()}`;
const CACHE = path.join(os.tmpdir(), `pb-t-cache-${STAMP}`);
const TRANSFER = path.join(os.tmpdir(), `pb-t-transfer-${STAMP}`);
const MAX_FILE = 5 * 1024 * 1024;

let passed = 0;
const failures = [];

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

async function waitFor(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(50);
  }
  return false;
}

function serverArgs(port) {
  return [
    'server.js',
    '--port',
    String(port),
    '--cache-dir',
    CACHE,
    '--transfer-dir',
    TRANSFER,
    '--clear-delay',
    '500',
    '--max-file',
    String(MAX_FILE),
  ];
}

async function startServer(port = PORT) {
  const child = spawn(process.execPath, serverArgs(port), {
    cwd: ROOT,
    env: { ...process.env, PHOTO_BRIDGE_NO_SHELL: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk.toString()));
  child.stderr.on('data', (chunk) => (output += chunk.toString()));

  const ready = await waitFor(async () => {
    try {
      const res = await fetch(`${BASE}/api/ping`);
      return res.ok;
    } catch {
      return false;
    }
  });
  if (!ready) {
    child.kill();
    throw new Error(`服务器没起来（端口 ${port}）：\n${output}`);
  }
  return { child, output: () => output };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
    setTimeout(resolve, 2000);
  });
}

/** 直接把原始字节 POST 到 /api/send（跟浏览器 fetch/XHR 的行为一致）。 */
async function send(buffer, { name = 'test.bin', type = 'application/octet-stream', from = 'pc' } = {}) {
  const q = new URLSearchParams({ name, type, from });
  const res = await fetch(`${BASE}/api/send?${q.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': type },
    body: buffer,
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

const listFiles = async () => (await (await fetch(`${BASE}/api/files`)).json()).items;

function sseEvents(pathname, timeout = 4000) {
  const events = [];
  let buffer = '';
  const req = http.get(`${BASE}${pathname}`, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const eventLine = /^event: (.+)$/m.exec(frame);
        const dataLine = /^data: (.+)$/m.exec(frame);
        if (eventLine) events.push({ event: eventLine[1], data: dataLine ? JSON.parse(dataLine[1]) : null });
      }
    });
  });
  req.on('error', () => {});
  return { events, close: () => req.destroy() };
}

const sha1 = (buffer) => createHash('sha1').update(buffer).digest('hex');

const main = async () => {
  console.log(`\n照片桥 · 互传测试（端口 ${PORT}）\n`);

  let server = await startServer();
  const { child } = server;

  await okAsync('启动横幅里有互传地址', async () => {
    await sleep(120);
    assert.match(server.output(), /\/t/);
  });

  await okAsync('/api/status 暴露互传信息', async () => {
    const status = await (await fetch(`${BASE}/api/status`)).json();
    assert.equal(status.ok, true);
    assert.match(status.transferUrl, /\/t$/);
    assert.equal(status.maxFile, MAX_FILE);
    assert.equal(status.files.count, 0);
  });

  await okAsync('手机端页面 /t 能打开', async () => {
    const res = await fetch(`${BASE}/t`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /互传/);
    assert.match(html, /\.\/transfer\.js|\/transfer\.js/);
  });

  const text = 'hello 互传\n';
  let textId = null;

  await okAsync('电脑 → 手机：上传一个小文件', async () => {
    const { status, body } = await send(Buffer.from(text), { name: '说明.txt', type: 'text/plain', from: 'pc' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.item.name, '说明.txt');
    assert.equal(body.item.from, 'pc');
    assert.equal(body.item.kind, 'file');
    textId = body.item.id;
  });

  await okAsync('文件真的落盘了，内容和大小都对', async () => {
    const entries = readdirSync(TRANSFER).filter((name) => name.endsWith('说明.txt'));
    assert.equal(entries.length, 1, entries.join(','));
    const file = path.join(TRANSFER, entries[0]);
    assert.equal(readFileSync(file, 'utf8'), text);
  });

  await okAsync('列表里能看到，来源标记正确', async () => {
    const items = await listFiles();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, textId);
    assert.equal(items[0].from, 'pc');
  });

  await okAsync('下载就是原文件（附件头 + 中文名）', async () => {
    const res = await fetch(`${BASE}/api/files/${textId}/dl`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(body, text);
    const cd = res.headers.get('content-disposition') || '';
    assert.match(cd, /attachment/);
    assert.match(cd, /filename\*=UTF-8''/);
  });

  await okAsync('图片/文本预览是 inline', async () => {
    const res = await fetch(`${BASE}/api/files/${textId}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') || '', /inline/);
  });

  await okAsync('重复上传同一内容 → 去重，不新增条目', async () => {
    const { body } = await send(Buffer.from(text), { name: '副本.txt', type: 'text/plain', from: 'pc' });
    assert.equal(body.duplicate, true);
    assert.equal(body.item.id, textId);
    const items = await listFiles();
    assert.equal(items.length, 1);
  });

  await okAsync('手机 → 电脑：方向标记是 phone', async () => {
    const { status, body } = await send(Buffer.from('from phone'), { name: 'pad-note.txt', type: 'text/plain', from: 'phone' });
    assert.equal(status, 200);
    assert.equal(body.item.from, 'phone');
    const items = await listFiles();
    assert.equal(items.filter((i) => i.from === 'phone').length, 1);
  });

  const big = randomBytes(3 * 1024 * 1024);

  await okAsync('3 MB 二进制流式上传，字节完全一致', async () => {
    const { status, body } = await send(big, { name: 'video.bin', type: 'application/octet-stream', from: 'pc' });
    assert.equal(status, 200, JSON.stringify(body));
    const res = await fetch(`${BASE}/api/files/${body.item.id}/dl`);
    const got = Buffer.from(await res.arrayBuffer());
    assert.equal(got.length, big.length);
    assert.equal(sha1(got), sha1(big));
  });

  await okAsync('超过 max-file 直接被拒（413），不留垃圾文件', async () => {
    const before = readdirSync(path.join(TRANSFER, '.incoming')).length;
    const { status } = await send(randomBytes(MAX_FILE + 512 * 1024), { name: 'too-big.bin' });
    assert.equal(status, 413);
    const after = readdirSync(path.join(TRANSFER, '.incoming')).length;
    assert.equal(after, before, '临时文件应该被清掉');
  });

  await okAsync('文件名里的危险字符被清掉，但还能正常下载', async () => {
    const { status, body } = await send(Buffer.from('x'), { name: '../../etc/pass:wd?.txt', type: 'text/plain' });
    assert.equal(status, 200);
    assert.doesNotMatch(body.item.name, /[\\/:*?"<>|]/);
    const res = await fetch(`${BASE}/api/files/${body.item.id}/dl`);
    assert.equal(res.status, 200);
  });

  await okAsync('SSE 推送 file-add（电脑和手机两边共用）', async () => {
    const stream = sseEvents('/api/file-events');
    await waitFor(() => stream.events.some((e) => e.event === 'snapshot'));
    await send(Buffer.from('sse'), { name: 'sse.txt', type: 'text/plain', from: 'phone' });
    const got = await waitFor(() => stream.events.some((e) => e.event === 'file-add' && e.data.name === 'sse.txt'));
    stream.close();
    assert.ok(got, JSON.stringify(stream.events.map((e) => e.event)));
  });

  await okAsync('互传不受照片缓存清空影响（两套生命周期）', async () => {
    const photoRes = await fetch(`${BASE}/api/upload?name=p.jpg&type=image/jpeg`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    assert.equal(photoRes.status, 200);
    await fetch(`${BASE}/api/photos`, { method: 'DELETE' });
    assert.equal((await (await fetch(`${BASE}/api/photos`)).json()).items.length, 0);
    assert.ok((await listFiles()).length > 0, '互传文件不该被照片清理带走');
  });

  await okAsync('删除单个 → 文件消失', async () => {
    const res = await fetch(`${BASE}/api/files/${textId}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    const items = await listFiles();
    assert.equal(items.some((i) => i.id === textId), false);
    const dl = await fetch(`${BASE}/api/files/${textId}/dl`);
    assert.equal(dl.status, 404);
  });

  const beforeRestart = (await listFiles()).length;

  await okAsync('重启服务后互传文件还在（照片缓存会被清）', async () => {
    await stopServer(child);
    server = await startServer();
    const items = await listFiles();
    assert.equal(items.length, beforeRestart);
    const photos = (await (await fetch(`${BASE}/api/photos`)).json()).items;
    assert.equal(photos.length, 0, '照片缓存重启后应清空');
  });

  await okAsync('打开文件夹接口可用（Windows 上返回 ok）', async () => {
    const res = await fetch(`${BASE}/api/open-folder`, { method: 'POST' });
    const body = await res.json();
    if (process.platform === 'win32') {
      assert.equal(body.ok, true);
      assert.equal(body.dir, TRANSFER);
    } else {
      assert.equal(res.status, 400);
    }
  });

  await okAsync('清空互传目录 → 0 个，磁盘也空了（除索引）', async () => {
    const res = await fetch(`${BASE}/api/files`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal((await listFiles()).length, 0);
    const left = readdirSync(TRANSFER).filter((name) => !name.startsWith('.'));
    assert.deepEqual(left, []);
  });

  await stopServer(server.child);

  /* ------------------------------------------------ lib 层：TTL 与上限 */

  await okAsync('TransferStore：过期文件会被 sweep 掉', async () => {
    const dir = path.join(os.tmpdir(), `pb-t-ttl-${STAMP}`);
    const store = new TransferStore({ dir, ttlMs: 1000 });
    await store.init();
    const fs = await import('node:fs/promises');
    const tmp = store.incomingPath();
    await fs.writeFile(tmp, 'old');
    const { record } = await store.commit({ tmpPath: tmp, name: 'old.txt', mime: 'text/plain', from: 'pc', size: 3, hash: 'h1' });
    await sleep(1100);
    const ids = await store.sweep();
    assert.deepEqual(ids, [record.id]);
    assert.equal(store.count, 0);
    assert.equal(existsSync(record.file), false);
    await fs.rm(dir, { recursive: true, force: true });
  });

  await okAsync('TransferStore：超过 maxItems 时按最旧淘汰', async () => {
    const dir = path.join(os.tmpdir(), `pb-t-evict-${STAMP}`);
    const store = new TransferStore({ dir, maxItems: 2 });
    await store.init();
    const fs = await import('node:fs/promises');
    for (const i of [1, 2, 3]) {
      const tmp = store.incomingPath();
      await fs.writeFile(tmp, `n${i}`);
      await store.commit({ tmpPath: tmp, name: `f${i}.txt`, mime: 'text/plain', from: 'pc', size: 2, hash: `h${i}` });
      await sleep(5);
    }
    assert.equal(store.count, 2);
    const names = store.list().map((i) => i.name).sort();
    assert.deepEqual(names, ['f2.txt', 'f3.txt']);
    await fs.rm(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------------ 结果 */

  console.log(`\n${failures.length ? '\u2717' : '\u2713'} ${passed} 项通过，${failures.length} 项失败\n`);
  for (const failure of failures) console.log(`  ${failure.name}\n    ${failure.error.stack || failure.error.message}\n`);
  process.exit(failures.length ? 1 : 0);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
