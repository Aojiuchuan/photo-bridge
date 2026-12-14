/**
 * 电脑看板上的「互传」面板：
 *   · 发给手机：拖/选文件 → 流式上传到本机互传目录，手机端 /t 立刻能看到
 *   · 手机发来的：列出、下载、删除、打开所在文件夹
 * 走 /api/file-events 这条独立 SSE，不占「看板在线」名额，不会影响照片缓存的自动清理。
 */
const $ = (id) => document.getElementById(id);

const el = {
  open: $('btnTransfer'),
  modal: $('transferModal'),
  close: $('btnXferClose'),
  qr: $('xferQr'),
  url: $('xferUrl'),
  pill: $('xferPill'),
  drop: $('xferDrop'),
  pick: $('xferPick'),
  input: $('xferInput'),
  maxFile: $('xferMaxFile'),
  prog: $('xferProg'),
  bar: $('xferBar'),
  progText: $('xferProgText'),
  out: $('xferOut'),
  outCount: $('xferOutCount'),
  outEmpty: $('xferOutEmpty'),
  inList: $('xferIn'),
  inCount: $('xferInCount'),
  inEmpty: $('xferInEmpty'),
  stats: $('xferStats'),
  openDir: $('xferOpenDir'),
  clear: $('xferClear'),
  toast: $('toast'),
};

const state = {
  items: [],
  meta: null,
  open: false,
  ready: false,
  maxFile: 2 * 1024 ** 3,
};

/* ------------------------------------------------------------------ helpers */

const fmtBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
};

const fmtTime = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? `${p(d.getHours())}:${p(d.getMinutes())}`
    : `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

let toastTimer = null;
function toast(message) {
  if (!el.toast) return;
  el.toast.textContent = message;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2400);
}

/* --------------------------------------------------------------------- data */

async function loadMeta() {
  try {
    const status = await (await fetch('/api/status', { cache: 'no-store' })).json();
    state.meta = status;
    state.maxFile = Number(status.maxFile) || state.maxFile;
    const url = status.transferUrl || `${status.baseUrl}/t`;
    el.url.textContent = url.replace(/^https?:\/\//, '');
    el.maxFile.textContent = `${Math.round(state.maxFile / 1024 / 1024)} MB`;
    el.qr.src = `/api/qr.png?size=360&text=${encodeURIComponent(url)}`;
  } catch {
    /* 打不开就算了，列表还能用 */
  }
}

async function loadFiles() {
  try {
    const data = await (await fetch('/api/files', { cache: 'no-store' })).json();
    state.items = data.items || [];
    state.ready = true;
    render();
  } catch {
    toast('读不到互传列表');
  }
}

/* ------------------------------------------------------------------- render */

function fileRow(item) {
  const li = document.createElement('li');
  li.className = 'xf';

  const ico = document.createElement('div');
  ico.className = 'ico';
  if (item.kind === 'image') {
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = '';
    img.loading = 'lazy';
    ico.appendChild(img);
  } else {
    ico.textContent = item.kind === 'video' ? '🎬' : item.kind === 'audio' ? '🎵' : '📄';
  }

  const info = document.createElement('div');
  info.className = 'info';
  const nm = document.createElement('span');
  nm.className = 'nm';
  nm.textContent = item.name;
  nm.title = item.name;
  const sm = document.createElement('span');
  sm.className = 'sm';
  sm.textContent = `${fmtBytes(item.size)} · ${fmtTime(item.ts)}`;
  info.append(nm, sm);

  const ops = document.createElement('div');
  ops.className = 'ops';

  const dl = document.createElement('a');
  dl.className = 'op';
  dl.href = item.downloadUrl;
  dl.download = item.name;
  dl.textContent = '下载';
  ops.appendChild(dl);

  const del = document.createElement('button');
  del.className = 'op del';
  del.textContent = '删除';
  del.addEventListener('click', () => removeItem(item));
  ops.appendChild(del);

  li.append(ico, info, ops);
  return li;
}

function render() {
  const out = state.items.filter((item) => item.from === 'pc');
  const inc = state.items.filter((item) => item.from === 'phone');

  el.out.innerHTML = '';
  el.inList.innerHTML = '';
  for (const item of out) el.out.appendChild(fileRow(item));
  for (const item of inc) el.inList.appendChild(fileRow(item));

  el.outCount.textContent = out.length ? `· ${out.length}` : '';
  el.inCount.textContent = inc.length ? `· ${inc.length}` : '';
  el.outEmpty.hidden = out.length > 0;
  el.inEmpty.hidden = inc.length > 0;

  const bytes = state.items.reduce((sum, item) => sum + item.size, 0);
  el.stats.textContent = `共 ${state.items.length} 个文件 · ${fmtBytes(bytes)} · 到点自动清理`;

  // 有新东西进来时在按钮上留个记号
  const fresh = state.items.filter((item) => item.from === 'phone' && Date.now() - item.ts < 60_000).length;
  el.open.dataset.badge = fresh ? String(fresh) : '';
}

/* --------------------------------------------------------------------- open */

async function openPanel() {
  state.open = true;
  el.modal.hidden = false;
  if (!state.meta) await loadMeta();
  await loadFiles();
}

function closePanel() {
  state.open = false;
  el.modal.hidden = true;
}

/* ------------------------------------------------------------------- upload */

function setProgress(ratio, text) {
  el.prog.hidden = false;
  const pct = Math.max(0, Math.min(1, ratio));
  el.bar.style.width = `${(pct * 100).toFixed(1)}%`;
  el.progText.textContent = text ?? `${Math.round(pct * 100)}%`;
}

function hideProgressSoon() {
  setTimeout(() => {
    el.prog.hidden = true;
    el.bar.style.width = '0%';
  }, 1600);
}

function uploadOne(file, onProgress) {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({
      name: file.name,
      type: file.type || 'application/octet-stream',
      from: 'pc',
    });
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/send?${q.toString()}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded);
    };
    xhr.onload = () => {
      let body = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status === 200 && body?.ok) resolve(body);
      else reject(new Error(body?.error || `服务器返回 ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('网络中断'));
    xhr.send(file);
  });
}

async function sendFiles(fileList) {
  const files = [...fileList].filter(Boolean);
  if (!files.length) return;

  const total = files.reduce((sum, file) => sum + (file.size || 0), 0) || 1;
  let done = 0;
  let ok = 0;
  const failed = [];

  el.prog.hidden = false;
  for (const file of files) {
    if (file.size > state.maxFile) {
      failed.push(`${file.name}：超过 ${fmtBytes(state.maxFile)}`);
      done += file.size || 0;
      continue;
    }
    const base = done;
    try {
      await uploadOne(file, (loaded) => {
        const ratio = (base + loaded) / total;
        setProgress(ratio, `${Math.round(ratio * 100)}% · ${fmtBytes(base + loaded)} / ${fmtBytes(total)}`);
      });
      ok += 1;
    } catch (err) {
      failed.push(`${file.name}：${err.message}`);
    }
    done = base + (file.size || 0);
    setProgress(done / total);
  }

  if (ok && !failed.length) toast(`已发到手机：${ok} 个文件`);
  else if (ok) toast(`发了 ${ok} 个，${failed.length} 个失败（${failed[0]}）`);
  else toast(`没发出去：${failed[0] || '未知错误'}`);

  hideProgressSoon();
  await loadFiles();
}

/* ------------------------------------------------------------------ actions */

async function removeItem(item) {
  try {
    await fetch(`/api/files/${item.id}`, { method: 'DELETE' });
    state.items = state.items.filter((x) => x.id !== item.id);
    render();
  } catch {
    toast('删除失败');
  }
}

async function clearAll() {
  if (!state.items.length) return;
  if (!confirm(`清空互传目录里的 ${state.items.length} 个文件？`)) return;
  try {
    await fetch('/api/files', { method: 'DELETE' });
    state.items = [];
    render();
    toast('已清空');
  } catch {
    toast('清空失败');
  }
}

async function openDir() {
  try {
    const data = await (await fetch('/api/open-folder', { method: 'POST' })).json();
    if (!data.ok) toast(data.error || '打不开文件夹');
  } catch {
    toast('打不开文件夹');
  }
}

/* --------------------------------------------------------------------- sse */

function connect() {
  const source = new EventSource('/api/file-events');

  source.addEventListener('snapshot', (event) => {
    try {
      const data = JSON.parse(event.data);
      state.items = data.items || [];
      if (state.open) render();
    } catch {
      /* ignore */
    }
  });

  source.addEventListener('file-add', (event) => {
    try {
      const item = JSON.parse(event.data);
      if (state.items.some((x) => x.id === item.id)) return;
      state.items.unshift(item);
      if (state.open) render();
      if (item.from === 'phone') toast(`手机发来：${item.name}`);
      else if (state.open) toast(`已发给手机：${item.name}`);
    } catch {
      /* ignore */
    }
  });

  source.addEventListener('file-remove', (event) => {
    try {
      const ids = JSON.parse(event.data).ids || [];
      state.items = state.items.filter((item) => !ids.includes(item.id));
      if (state.open) render();
    } catch {
      /* ignore */
    }
  });
}

/* ------------------------------------------------------------------ wiring */

el.open.addEventListener('click', () => (state.open ? closePanel() : openPanel()));
el.close.addEventListener('click', closePanel);
el.modal.addEventListener('click', (event) => {
  if (event.target === el.modal) closePanel();
});

el.pick.addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  el.input.click();
});
el.input.addEventListener('change', () => {
  sendFiles(el.input.files);
  el.input.value = '';
});

['dragenter', 'dragover'].forEach((type) =>
  el.drop.addEventListener(type, (event) => {
    event.preventDefault();
    el.drop.classList.add('hot');
  })
);
['dragleave', 'drop'].forEach((type) =>
  el.drop.addEventListener(type, (event) => {
    event.preventDefault();
    el.drop.classList.remove('hot');
  })
);
el.drop.addEventListener('drop', (event) => {
  if (event.dataTransfer?.files?.length) sendFiles(event.dataTransfer.files);
});

el.pill.addEventListener('click', async () => {
  const text = state.meta?.transferUrl || el.url.textContent;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('复制失败，手动选中吧');
  }
});

el.openDir.addEventListener('click', openDir);
el.clear.addEventListener('click', clearAll);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.open) closePanel();
  if ((event.key === 't' || event.key === 'T') && !state.open && !event.metaKey && !event.ctrlKey) {
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') openPanel();
  }
});

loadMeta();
connect();

// 可以直接用 http://<ip>:8788/#transfer 打开互传面板
if (location.hash === '#transfer') openPanel();
