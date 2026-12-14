/**
 * 手机端（也兼容任意浏览器）互传页面：
 *   · 电脑 → 手机：这里列出电脑发来的文件，点开预览、保存到相册 / 下载
 *   · 手机 → 电脑：选照片/视频/任意文件，直接流式上传到电脑
 * 实时性靠 /api/file-events（独立于照片看板的 SSE，不占用看板名额）
 */
const $ = (id) => document.getElementById(id);

const el = {
  host: $('host'),
  conn: $('conn'),
  sendHint: $('sendHint'),
  pickPhoto: $('pickPhoto'),
  pickFile: $('pickFile'),
  inputPhoto: $('inputPhoto'),
  inputAny: $('inputAny'),
  drop: $('drop'),
  prog: $('prog'),
  bar: $('bar'),
  progText: $('progText'),
  list: $('list'),
  empty: $('empty'),
  footHint: $('footHint'),
  viewer: $('viewer'),
  vimg: $('vimg'),
  vclose: $('vclose'),
  vname: $('vname'),
  vsave: $('vsave'),
  vdl: $('vdl'),
  refresh: $('refresh'),
  toast: $('toast'),
};

const state = {
  items: [], // 电脑发来的（from === 'pc'）
  meta: {}, // /api/status 里的信息
  maxFile: 2 * 1024 ** 3,
  ttlHours: 168,
  viewing: null,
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
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const p = (n) => String(n).padStart(2, '0');
  return sameDay
    ? `${p(d.getHours())}:${p(d.getMinutes())}`
    : `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const kindLabel = (kind) => (kind === 'image' ? '图片' : kind === 'video' ? '视频' : kind === 'audio' ? '音频' : '文件');

let toastTimer = null;
function toast(message) {
  el.toast.textContent = message;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2400);
}

function setConn(kind) {
  el.conn.dataset.state = kind;
  el.conn.querySelector('b').textContent =
    kind === 'live' ? '已连接' : kind === 'down' ? '连接断开了' : '连接中';
}

/* --------------------------------------------------------------------- boot */

async function boot() {
  try {
    const status = await (await fetch('/api/status', { cache: 'no-store' })).json();
    state.meta = status;
    state.maxFile = Number(status.maxFile) || state.maxFile;
    state.ttlHours = Number(status.files?.ttlDays ? status.files.ttlDays * 24 : status.ttlHours) || 168;
    el.host.textContent = new URL(status.baseUrl).host;
    el.sendHint.textContent = `照片、视频、PDF、文档、压缩包都行。单个文件最大 ${Math.round(
      state.maxFile / 1024 / 1024
    )} MB，选好就开始传。`;
    const days = Math.max(1, Math.round(state.ttlHours / 24));
    el.footHint.textContent = `文件存在电脑上，${days} 天后自动清理；在电脑看板上也能看到。`;
  } catch {
    el.host.textContent = location.host;
  }

  await refresh();
  connect();
}

async function refresh() {
  try {
    const data = await (await fetch('/api/files', { cache: 'no-store' })).json();
    state.items = (data.items || []).filter((item) => item.from === 'pc');
    render();
  } catch {
    /* 网络抖一下就算了，SSE 会补回来 */
  }
}

/* ------------------------------------------------------------------- render */

function render() {
  el.list.innerHTML = '';
  el.empty.hidden = state.items.length > 0;

  for (const item of state.items) {
    const li = document.createElement('li');
    li.className = 'file';
    li.dataset.id = item.id;

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    thumb.title = '点击预览';
    if (item.kind === 'image') {
      const img = document.createElement('img');
      img.src = item.url;
      img.alt = item.name;
      img.loading = 'lazy';
      thumb.appendChild(img);
    } else {
      thumb.textContent = item.kind === 'video' ? '🎬' : item.kind === 'audio' ? '🎵' : '📄';
    }
    thumb.addEventListener('click', () => preview(item));

    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('b');
    name.className = 'name';
    name.textContent = item.name;
    name.addEventListener('click', () => preview(item));
    const sub = document.createElement('span');
    sub.className = 'sub';
    sub.textContent = `${fmtBytes(item.size)} · ${kindLabel(item.kind)} · ${fmtTime(item.ts)}`;
    meta.append(name, sub);

    const acts = document.createElement('div');
    acts.className = 'acts';
    const save = document.createElement('button');
    save.className = 'mini';
    save.textContent = item.kind === 'image' ? '保存' : '下载';
    save.addEventListener('click', () => saveItem(item));
    const del = document.createElement('button');
    del.className = 'mini del';
    del.textContent = '删除';
    del.addEventListener('click', () => removeItem(item));
    acts.append(save, del);

    li.append(thumb, meta, acts);
    el.list.appendChild(li);
  }
}

/* ------------------------------------------------------------------ preview */

function preview(item) {
  if (item.kind !== 'image' && item.kind !== 'video') return saveItem(item);
  state.viewing = item;
  el.vname.textContent = `${item.name} · ${fmtBytes(item.size)}`;
  el.vimg.src = item.url;
  el.vdl.href = item.downloadUrl;
  el.vdl.setAttribute('download', item.name);
  el.viewer.hidden = false;
}

function closePreview() {
  el.viewer.hidden = true;
  el.vimg.removeAttribute('src');
  state.viewing = null;
}

/* --------------------------------------------------------------------- save */

async function saveItem(item) {
  // iOS 的「保存到相册」只有分享菜单能做到；能用就优先用分享
  try {
    if (navigator.canShare && item.size < 120 * 1024 * 1024) {
      const res = await fetch(item.url);
      const blob = await res.blob();
      const file = new File([blob], item.name, { type: item.mime || blob.type || 'application/octet-stream' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
        toast('选「存储图像」或「存储到文件」保存');
        return;
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    // 落到下面的下载
  }

  const a = document.createElement('a');
  a.href = item.downloadUrl;
  a.download = item.name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('开始下载，去「文件」App 的下载项里看');
}

async function removeItem(item) {
  if (!confirm(`删掉「${item.name}」？（电脑上也会删）`)) return;
  try {
    await fetch(`/api/files/${item.id}`, { method: 'DELETE' });
    state.items = state.items.filter((x) => x.id !== item.id);
    render();
    toast('已删除');
  } catch {
    toast('删除失败');
  }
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
      from: 'phone',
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
    xhr.onabort = () => reject(new Error('已取消'));
    xhr.send(file);
  });
}

async function sendFiles(fileList) {
  const files = [...fileList].filter(Boolean);
  if (!files.length) return;

  const total = files.reduce((sum, file) => sum + (file.size || 0), 0) || 1;
  let done = 0;
  let okCount = 0;
  const failed = [];

  el.prog.hidden = false;
  for (const file of files) {
    const base = done;
    setProgress(base / total, `0% · ${file.name}`);
    try {
      await uploadOne(file, (loaded) => {
        const ratio = (base + loaded) / total;
        setProgress(ratio, `${Math.round(ratio * 100)}% · ${fmtBytes(base + loaded)} / ${fmtBytes(total)}`);
      });
      okCount += 1;
    } catch (err) {
      failed.push(`${file.name}：${err.message}`);
    }
    done = base + (file.size || 0);
    setProgress(done / total);
  }

  if (okCount && !failed.length) toast(`已发到电脑：${okCount} 个文件`);
  else if (okCount) toast(`发了 ${okCount} 个，${failed.length} 个失败`);
  else toast(`没发出去：${failed[0] || '未知错误'}`);

  hideProgressSoon();
}

/* --------------------------------------------------------------------- sse */

let refreshTimer = null;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 200);
}

function connect() {
  let source = null;
  const open = () => {
    source = new EventSource('/api/file-events');

    source.addEventListener('open', () => setConn('live'));

    source.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse(event.data);
        state.items = (data.items || []).filter((item) => item.from === 'pc');
        render();
        setConn('live');
      } catch {
        /* ignore */
      }
    });

    source.addEventListener('file-add', (event) => {
      try {
        const item = JSON.parse(event.data);
        if (item.from !== 'pc') {
          refreshSoon();
          return;
        }
        if (!state.items.some((x) => x.id === item.id)) {
          state.items.unshift(item);
          render();
          toast(`电脑发来：${item.name}`);
        }
      } catch {
        refreshSoon();
      }
    });

    source.addEventListener('file-remove', (event) => {
      try {
        const ids = JSON.parse(event.data).ids || [];
        state.items = state.items.filter((item) => !ids.includes(item.id));
        render();
      } catch {
        refreshSoon();
      }
    });

    source.onerror = () => {
      setConn('down');
      // EventSource 自己会重连；断了就别一直转圈
    };
  };

  open();
  window.addEventListener('offline', () => setConn('down'));
  window.addEventListener('online', () => {
    setConn('connecting');
    source?.close();
    open();
  });
}

/* ------------------------------------------------------------------- wiring */

el.pickPhoto.addEventListener('click', () => el.inputPhoto.click());
el.pickFile.addEventListener('click', () => el.inputAny.click());
el.inputPhoto.addEventListener('change', () => {
  sendFiles(el.inputPhoto.files);
  el.inputPhoto.value = '';
});
el.inputAny.addEventListener('change', () => {
  sendFiles(el.inputAny.files);
  el.inputAny.value = '';
});

// 桌面浏览器上可以直接拖进来
['dragenter', 'dragover'].forEach((type) => {
  el.drop.addEventListener(type, (event) => {
    event.preventDefault();
    el.drop.classList.add('hot');
  });
});
['dragleave', 'drop'].forEach((type) => {
  el.drop.addEventListener(type, () => el.drop.classList.remove('hot'));
});
el.drop.addEventListener('drop', (event) => {
  event.preventDefault();
  if (event.dataTransfer?.files?.length) sendFiles(event.dataTransfer.files);
});

el.refresh.addEventListener('click', () => {
  refresh();
  toast('已刷新');
});

el.vclose.addEventListener('click', closePreview);
el.viewer.addEventListener('click', (event) => {
  if (event.target === el.viewer) closePreview();
});
el.vsave.addEventListener('click', () => {
  if (state.viewing) saveItem(state.viewing);
});
el.vdl.addEventListener('click', () => toast('开始下载，去「文件」App 的下载项里看'));

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.viewer.hidden) closePreview();
});

boot();
