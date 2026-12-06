// Dev helper: drive headless Edge over CDP to screenshot the board and surface JS errors.
// usage: node tools/shot.mjs <url> <out.png> [width] [height]
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const url = process.argv[2] || 'http://127.0.0.1:8787/';
const out = process.argv[3] || 'shot.png';
const width = Number(process.argv[4] || 1600);
const height = Number(process.argv[5] || 1000);
const port = 9300 + Math.floor(Math.random() * 300);

const edge = EDGE_CANDIDATES.find((candidate) => existsSync(candidate));

if (!edge) {
  console.error('Edge not found');
  process.exit(1);
}

const profile = mkdtempSync(path.join(os.tmpdir(), 'pb-edge-'));

const child = spawn(
  edge,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--force-device-scale-factor=1',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { stdio: 'ignore' }
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function json(pathname, init) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, init);
  return response.json();
}

let ws;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      await json('/json/version');
      ready = true;
      break;
    } catch {
      await sleep(100);
    }
  }
  if (!ready) throw new Error('devtools not reachable');

  const target = await json(`/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  ws = new WebSocket(target.webSocketDebuggerUrl);

  let nextId = 1;
  const pending = new Map();
  const logs = [];

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      logs.push(`EXCEPTION: ${detail.text} ${detail.exception?.description || ''}`);
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      logs.push(`console.${message.params.type}: ${message.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
    if (message.method === 'Log.entryAdded') {
      logs.push(`log.${message.params.entry.level}: ${message.params.entry.text}`);
    }
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await sleep(2600);

  if (process.env.PB_EVAL) {
    const acted = await send('Runtime.evaluate', {
      expression: process.env.PB_EVAL,
      awaitPromise: true,
      returnByValue: true,
    });
    if (acted.exceptionDetails) console.log('EVAL FAILED:', acted.exceptionDetails.text);
    await sleep(1200);
  }

  const state = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      thumbs: document.querySelectorAll('.thumb').length,
      photos: document.querySelectorAll('.grid-item').length,
      stats: document.getElementById('stats')?.textContent,
      status: document.getElementById('statusText')?.textContent,
      emptyHidden: document.getElementById('empty')?.hidden,
      imgReady: document.getElementById('photo')?.classList.contains('ready')
    })`,
    returnByValue: true,
  });
  console.log('PAGE STATE:', state.result.value);
  if (logs.length) console.log('LOGS:\n' + logs.slice(0, 8).join('\n'));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('WROTE', out);
} finally {
  try {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ id: 999999, method: 'Browser.close', params: {} }));
      await sleep(300);
    }
  } catch {
    /* ignore */
  }
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  child.kill();
  await sleep(200);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
