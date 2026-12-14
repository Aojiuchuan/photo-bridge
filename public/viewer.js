const $ = (id) => document.getElementById(id);

const el = {
  status: $('status'),
  statusText: $('statusText'),
  stats: $('stats'),
  empty: $('empty'),
  emptyEyebrow: $('emptyEyebrow'),
  emptyTitle: $('emptyTitle'),
  emptySub: $('emptySub'),
  emptyBind: $('emptyBind'),
  emptyLast: $('emptyLast'),
  emptyRebind: $('emptyRebind'),
  frame: $('frame'),
  photo: $('photo'),
  spinner: $('spinner'),
  capName: $('capName'),
  capMeta: $('capMeta'),
  counter: $('counter'),
  strip: $('strip'),
  stage: $('stage'),
  btnPrev: $('btnPrev'),
  btnNext: $('btnNext'),
  btnLatest: $('btnLatest'),
  btnFollow: $('btnFollow'),
  btnGrid: $('btnGrid'),
  btnSlide: $('btnSlide'),
  btnFull: $('btnFull'),
  btnConnect: $('btnConnect'),
  btnClear: $('btnClear'),
  gridOverlay: $('gridOverlay'),
  gridBody: $('gridBody'),
  gridCount: $('gridCount'),
  btnGridClose: $('btnGridClose'),
  modal: $('connectModal'),
  qrImg: $('qrImg'),
  modalQr: $('modalQr'),
  urlPill: $('urlPill'),
  urlText: $('urlText'),
  modalUrl: $('modalUrl'),
  shortcutUrl: $('shortcutUrl'),
  modalUrlPill: $('modalUrlPill'),
  shortcutPill: $('shortcutPill'),
  zoomBadge: $('zoomBadge'),
  cacheDir: $('cacheDir'),
  toast: $('toast'),
};

const CACHE_MAX = 12;

const state = {
  items: [],
  index: 0,
  follow: true,
  slideTimer: null,
  gridOpen: false,
  baseUrl: '',
  cache: new Map(),
  currentId: null,
  loadToken: 0,
  zoom: 1,
  tx: 0,
  ty: 0,
  drag: null,
  lastUploadAt: 0,
};

/* ------------------------------------------------------------------ helpers */

const fmtBytes = (bytes) => {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const fmtTime = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

let toastTimer = null;
function toast(message, ok = true) {
  el.toast.replaceChildren();
  if (ok) {
    const tick = document.createElement('span');
    tick.className = 'tick';
    tick.textContent = '✓';
    el.toast.append(tick);
  }
  el.toast.append(document.createTextNode(message));
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2800);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制地址');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      document.execCommand('copy');
      toast('已复制地址');
    } catch {
      toast('复制失败，手动选中吧', false);
    }
    area.remove();
  }
}

function setStatus(kind) {
  el.status.dataset.state = kind;
  el.statusText.textContent =
    kind === 'live' ? '看板已连接' : kind === 'down' ? '断开，重连中…' : '连接中…';
}

function updateStats() {
  const bytes = state.items.reduce((sum, item) => sum + (item.size || 0), 0);
  el.stats.textContent = `${state.items.length} 张 · ${fmtBytes(bytes)}`;
  document.title = state.items.length ? `(${state.items.length}) 照片桥 · 电脑看板` : '照片桥 · 电脑看板';
}

/* --------------------------------------------------------------------- boot */

async function boot() {
  let info = null;
  try {
    info = await fetch('/api/status', { cache: 'no-store' }).then((r) => r.json());
    state.baseUrl = info.baseUrl || location.origin;
    state.lastUploadAt = Number(info.lastUploadAt) || 0;
  } catch {
    state.baseUrl = location.origin;
  }

  el.urlText.textContent = state.baseUrl;
  el.modalUrl.textContent = state.baseUrl;
  el.shortcutUrl.textContent = `${state.baseUrl}/api/upload`;
  if (el.cacheDir) el.cacheDir.textContent = info?.cacheDir || '—';
  const qr = (size) => `/api/qr.png?text=${encodeURIComponent(state.baseUrl)}&size=${size}`;
  el.qrImg.src = qr(440);
  el.modalQr.src = qr(360);

  wireEvents();
  connect();
  renderAll();
}

/* ----------------------------------------------------------------- realtime */

function connect() {
  const source = new EventSource('/api/events');

  source.addEventListener('snapshot', (event) => {
    const payload = JSON.parse(event.data);
    const currentId = state.items[state.index]?.id;
    state.items = payload.items;
    const kept = state.items.findIndex((item) => item.id === currentId);
    state.index = kept >= 0 ? kept : 0;
    setStatus('live');
    renderAll();
    if (state.items.length) show(state.index);
  });

  source.addEventListener('add', (event) => {
    const item = JSON.parse(event.data);
    if (state.items.some((existing) => existing.id === item.id)) return;
    state.lastUploadAt = Date.now();
    state.items.unshift(item);
    if (state.follow) {
      state.index = 0;
      show(0);
    } else {
      state.index += 1;
      el.btnLatest.hidden = false;
    }
    renderStrip();
    updateStats();
    updateCounter();
    if (state.gridOpen) buildGrid();
    toast(`已同步 · ${item.name || '新照片'}`);
  });

  source.addEventListener('evict', (event) => {
    const { ids } = JSON.parse(event.data);
    dropIds(ids);
  });

  source.addEventListener('remove', (event) => {
    const { id } = JSON.parse(event.data);
    dropIds([id]);
  });

  source.addEventListener('clear', () => {
    revokeAll();
    state.items = [];
    state.index = 0;
    renderAll();
    toast('已清空缓存');
  });

  source.onopen = () => setStatus('live');
  source.onerror = () => setStatus('down');
}

function dropIds(ids) {
  const gone = new Set(ids);
  const currentId = state.items[state.index]?.id;
  state.items = state.items.filter((item) => !gone.has(item.id));
  for (const id of ids) {
    const url = state.cache.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      state.cache.delete(id);
    }
  }
  const kept = state.items.findIndex((item) => item.id === currentId);
  state.index = kept >= 0 ? kept : 0;
  renderAll();
  if (state.items.length) show(state.index);
  else showEmpty();
}

/* -------------------------------------------------------------------- render */

function renderAll() {
  updateStats();
  renderStrip();
  if (!state.items.length) showEmpty();
  else {
    el.empty.hidden = true;
    el.frame.hidden = false;
    updateCounter();
  }
}

function showEmpty() {
  el.empty.hidden = false;
  el.frame.hidden = true;
  el.spinner.hidden = true;
  el.btnPrev.disabled = true;
  el.btnNext.disabled = true;
  el.btnPrev.hidden = true;
  el.btnNext.hidden = true;
  el.photo.removeAttribute('src');
  el.photo.classList.remove('ready');
  state.currentId = null;
  revokeAll();
  renderStrip();
  updateStats();
  paintEmpty();
}

/**
 * 空状态有两种：一次都没接到过（该扫码），和接到过但缓存被清了（只是没有新照片）。
 * 后者再摆个二维码会让人以为「没连上」。
 */
function paintEmpty() {
  const known = state.lastUploadAt > 0;

  el.emptyEyebrow.textContent = known ? '等下一张' : '等待 iPad 推送';
  el.emptyTitle.textContent = known ? 'iPad 已经连上了' : '用「照片桥」App 扫这个码';
  el.emptySub.textContent = known
    ? '照片按设计只在看板开着的时候留；在 iPad 上打开「照片桥」或随手拍一张，下一秒就出现在这里。'
    : '同一个 Wi-Fi 下扫一次就记住这台电脑，之后新照片自动出现在这块屏幕上。';

  el.emptyBind.hidden = known;
  el.emptyRebind.hidden = !known;
  el.emptyLast.hidden = !known;
  if (known) el.emptyLast.textContent = `上次收到照片：${fmtTime(state.lastUploadAt)}`;
}

function renderStrip() {
  const scroll = el.strip.scrollLeft;
  el.strip.replaceChildren();

  if (!state.items.length) {
    const hint = document.createElement('div');
    hint.className = 'strip-empty';
    hint.textContent = '还没有照片 —— 等 iPad 推过来';
    el.strip.append(hint);
    return;
  }

  const fragment = document.createDocumentFragment();
  state.items.forEach((item, index) => {
    const button = document.createElement('button');
    button.className = `thumb${index === state.index ? ' active' : ''}`;
    button.dataset.index = String(index);
    button.title = `${item.name || ''}\n${fmtTime(item.ts)}`;
    button.type = 'button';

    const img = document.createElement('img');
    img.src = `/api/photos/${item.id}/thumb`;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    button.append(img);

    if (item.source === 'app') {
      const badge = document.createElement('span');
      badge.className = 'fast';
      badge.textContent = '⚡';
      button.append(badge);
    }

    fragment.append(button);
  });

  el.strip.append(fragment);
  el.strip.scrollLeft = scroll;
  if (state.follow) el.strip.scrollLeft = 0;
}

function updateActiveThumb() {
  for (const node of el.strip.children) {
    if (!(node instanceof HTMLElement) || !node.dataset.index) continue;
    node.classList.toggle('active', Number(node.dataset.index) === state.index);
  }
}

function updateCounter() {
  if (!state.items.length) {
    el.counter.textContent = '0 / 0';
    return;
  }
  el.counter.textContent = `${state.index + 1} / ${state.items.length}`;
}

/* --------------------------------------------------------------------- photo */

function show(index, options = {}) {
  if (!state.items.length) return showEmpty();

  const target = clamp(index, 0, state.items.length - 1);
  const item = state.items[target];
  state.index = target;

  el.empty.hidden = true;
  el.frame.hidden = false;
  resetZoom();

  el.capName.textContent = item.name || '未命名';
  const meta = [fmtBytes(item.size), fmtTime(item.ts)];
  if (item.width && item.height) meta.push(`${item.width}×${item.height}`);
  if (item.source === 'app') meta.push('自动');
  el.capMeta.textContent = meta.join(' · ');

  el.btnPrev.disabled = target === 0;
  el.btnNext.disabled = target === state.items.length - 1;
  el.btnPrev.hidden = false;
  el.btnNext.hidden = false;
  el.btnLatest.hidden = true;
  updateCounter();
  updateActiveThumb();
  load(item, options.quiet);
}

async function urlFor(item) {
  const hit = state.cache.get(item.id);
  if (hit) {
    state.cache.delete(item.id);
    state.cache.set(item.id, hit);
    return hit;
  }

  const response = await fetch(`/api/photos/${item.id}/raw`, { cache: 'no-store' });
  if (!response.ok) throw new Error('gone');

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  state.cache.set(item.id, url);

  while (state.cache.size > CACHE_MAX) {
    const [key, value] = state.cache.entries().next().value;
    state.cache.delete(key);
    if (key !== state.currentId) URL.revokeObjectURL(value);
  }
  return url;
}

async function load(item) {
  const token = ++state.loadToken;
  state.currentId = item.id;
  el.spinner.hidden = false;
  el.photo.classList.remove('ready');

  try {
    const url = await urlFor(item);
    if (token !== state.loadToken) return;
    el.photo.src = url;
    el.photo.alt = item.name || '';
    await el.photo.decode().catch(() => {});
    if (token !== state.loadToken) return;
    el.photo.classList.add('ready');
    el.spinner.hidden = true;
    prefetch(state.index + 1);
    prefetch(state.index - 1);
  } catch {
    if (token !== state.loadToken) return;
    el.spinner.hidden = true;
    toast('这张已经不在内存里了', false);
  }
}

function prefetch(index) {
  const item = state.items[index];
  if (!item || state.cache.has(item.id)) return;
  urlFor(item).catch(() => {});
}

function revokeAll() {
  for (const url of state.cache.values()) URL.revokeObjectURL(url);
  state.cache.clear();
}

/* ---------------------------------------------------------------------- zoom */

function applyZoom() {
  el.photo.style.setProperty('--scale', String(state.zoom));
  el.photo.style.setProperty('--tx', `${state.tx}px`);
  el.photo.style.setProperty('--ty', `${state.ty}px`);
  el.photo.classList.toggle('zoomed', state.zoom > 1.01);
  el.zoomBadge.hidden = state.zoom <= 1.01;
  el.zoomBadge.textContent = `${Math.round(state.zoom * 100)}%`;
}

function resetZoom() {
  state.zoom = 1;
  state.tx = 0;
  state.ty = 0;
  applyZoom();
}

/* ------------------------------------------------------------------ controls */

function step(delta) {
  if (state.items.length < 2) return;
  const next = clamp(state.index + delta, 0, state.items.length - 1);
  if (next === state.index) return;
  if (state.follow) {
    state.follow = false;
    el.btnFollow.classList.remove('on');
    toast('已暂停自动跟随');
  }
  show(next);
}

function toggleFollow() {
  state.follow = !state.follow;
  el.btnFollow.classList.toggle('on', state.follow);
  if (state.follow && state.items.length) {
    show(0);
    el.strip.scrollLeft = 0;
    toast('自动跟随已打开');
  }
}

function toggleSlide() {
  if (state.slideTimer) {
    clearInterval(state.slideTimer);
    state.slideTimer = null;
    el.btnSlide.classList.remove('on');
    return;
  }
  if (state.items.length < 2) return;
  el.btnSlide.classList.add('on');
  state.slideTimer = setInterval(() => {
    if (state.index >= state.items.length - 1) {
      clearInterval(state.slideTimer);
      state.slideTimer = null;
      el.btnSlide.classList.remove('on');
      toast('幻灯片放完了');
      return;
    }
    show(state.index + 1);
  }, 6000);
}

async function toggleFull() {
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    else await document.exitFullscreen();
  } catch {
    toast('这个浏览器不让全屏', false);
  }
}

function openGrid() {
  state.gridOpen = true;
  buildGrid();
  el.gridOverlay.hidden = false;
  el.btnGrid.classList.add('on');
}

function closeGrid() {
  state.gridOpen = false;
  el.gridOverlay.hidden = true;
  el.btnGrid.classList.remove('on');
}

function buildGrid() {
  el.gridBody.replaceChildren();
  el.gridCount.textContent = `· ${state.items.length}`;

  const fragment = document.createDocumentFragment();
  state.items.forEach((item, index) => {
    const button = document.createElement('button');
    button.className = 'grid-item';
    button.type = 'button';
    button.dataset.index = String(index);

    const img = document.createElement('img');
    img.src = `/api/photos/${item.id}/thumb`;
    img.loading = 'lazy';
    img.alt = '';
    button.append(img);

    const stamp = document.createElement('span');
    stamp.textContent = fmtTime(item.ts);
    button.append(stamp);

    fragment.append(button);
  });
  el.gridBody.append(fragment);
}

function toggleGrid() {
  if (state.gridOpen) closeGrid();
  else openGrid();
}

function openModal() {
  el.modal.hidden = false;
}

function closeModal() {
  el.modal.hidden = true;
}

function closeOverlays() {
  if (!el.modal.hidden) closeModal();
  else if (state.gridOpen) closeGrid();
  else if (state.slideTimer) toggleSlide();
}

/* -------------------------------------------------------------------- wiring */

function wireEvents() {
  el.btnPrev.addEventListener('click', () => step(-1));
  el.btnNext.addEventListener('click', () => step(1));
  el.btnLatest.addEventListener('click', () => {
    state.index = 0;
    show(0);
    el.btnFollow.classList.add('on');
    state.follow = true;
  });
  el.btnFollow.addEventListener('click', toggleFollow);
  el.btnSlide.addEventListener('click', toggleSlide);
  el.btnFull.addEventListener('click', toggleFull);
  el.btnGrid.addEventListener('click', toggleGrid);
  el.btnGridClose.addEventListener('click', closeGrid);
  el.btnConnect.addEventListener('click', openModal);
  $('btnAuto').addEventListener('click', openModal);
  el.emptyRebind.addEventListener('click', openModal);
  $('btnModalClose').addEventListener('click', closeModal);

  el.modal.addEventListener('click', (event) => {
    if (event.target === el.modal) closeModal();
  });

  el.gridOverlay.addEventListener('click', (event) => {
    if (event.target === el.gridOverlay) closeGrid();
  });

  el.strip.addEventListener('click', (event) => {
    const button = event.target.closest('.thumb');
    if (!button) return;
    const index = Number(button.dataset.index);
    if (Number.isNaN(index)) return;
    if (state.follow) {
      state.follow = false;
      el.btnFollow.classList.remove('on');
    }
    show(index);
  });

  el.gridBody.addEventListener('click', (event) => {
    const button = event.target.closest('.grid-item');
    if (!button) return;
    const index = Number(button.dataset.index);
    closeGrid();
    if (!Number.isNaN(index)) {
      state.follow = false;
      el.btnFollow.classList.remove('on');
      show(index);
    }
  });

  el.btnClear.addEventListener('click', async () => {
    if (!state.items.length) return;
    if (!window.confirm(`清空缓存里的 ${state.items.length} 张照片？文件会一起删掉。`)) return;
    try {
      await fetch('/api/photos', { method: 'DELETE' });
    } catch {
      toast('清空失败', false);
    }
  });

  el.urlPill.addEventListener('click', () => copy(state.baseUrl));
  el.modalUrlPill.addEventListener('click', () => copy(state.baseUrl));
  el.shortcutPill.addEventListener('click', () => copy(`${state.baseUrl}/api/upload`));

  el.stage.addEventListener(
    'wheel',
    (event) => {
      if (el.frame.hidden) return;
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.0016);
      const next = clamp(state.zoom * factor, 1, 6);
      if (next === 1) {
        state.tx = 0;
        state.ty = 0;
      }
      state.zoom = next;
      applyZoom();
    },
    { passive: false }
  );

  el.photo.addEventListener('pointerdown', (event) => {
    if (state.zoom <= 1.01) return;
    state.drag = { x: event.clientX, y: event.clientY, tx: state.tx, ty: state.ty };
    el.photo.setPointerCapture(event.pointerId);
    el.photo.classList.add('dragging');
  });

  el.photo.addEventListener('pointermove', (event) => {
    if (!state.drag) return;
    state.tx = state.drag.tx + (event.clientX - state.drag.x);
    state.ty = state.drag.ty + (event.clientY - state.drag.y);
    applyZoom();
  });

  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
    el.photo.addEventListener(type, () => {
      state.drag = null;
      el.photo.classList.remove('dragging');
    });
  }

  el.photo.addEventListener('dblclick', () => {
    if (state.zoom > 1.01) resetZoom();
    else {
      state.zoom = 2.4;
      applyZoom();
    }
  });

  document.addEventListener('fullscreenchange', () => {
    el.btnFull.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
  });

  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        step(-1);
        break;
      case 'ArrowRight':
        event.preventDefault();
        step(1);
        break;
      case 'Home':
        show(0);
        break;
      case 'End':
        show(state.items.length - 1);
        break;
      case ' ':
        event.preventDefault();
        toggleSlide();
        break;
      case 'g':
      case 'G':
        toggleGrid();
        break;
      case 'f':
      case 'F':
        toggleFull();
        break;
      case 'Escape':
        closeOverlays();
        break;
      default:
        break;
    }
  });

  window.addEventListener('beforeunload', revokeAll);
}

boot();
