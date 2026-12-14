import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/zip': '.zip',
};

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.zip': 'application/zip',
};

/**
 * 互传文件库（电脑 ⇄ 手机）。
 *
 * 和照片缓存是两回事：照片缓存是「看板一关就清空」的临时区；
 * 互传的文件必须活得够久（手机可能过一会儿才来取），所以单独一个目录、
 * 单独一套生命周期：按 TTL 过期 + 数量/体积上限，重启后仍在。
 *
 * 落盘命名 `<id>__<原始文件名>`，方便直接在资源管理器里认。
 */
export class TransferStore {
  constructor({ dir, maxItems = 500, maxBytes = 4 * 1024 ** 3, ttlMs = 7 * 24 * 3600 * 1000 } = {}) {
    if (!dir) throw new Error('transfer dir required');
    this.dir = dir;
    this.incomingDir = path.join(dir, '.incoming');
    this.indexFile = path.join(dir, '.index.json');
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.items = new Map(); // id -> record，插入顺序（旧的在前）
    this.byHash = new Map(); // sha1 -> id
    this.bytes = 0;
    this.seq = 0;
    this.startedAt = Date.now();
    this.writes = 0;
  }

  get count() {
    return this.items.size;
  }

  /** 启动：建目录、读回索引、补一遍过期清理。绝不删掉用户之前发的东西。 */
  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.rm(this.incomingDir, { recursive: true, force: true });
    await fs.mkdir(this.incomingDir, { recursive: true });

    let raw = null;
    try {
      raw = JSON.parse(await fs.readFile(this.indexFile, 'utf8'));
    } catch {
      raw = null;
    }

    const stale = [];
    for (const entry of raw?.items ?? []) {
      if (!entry?.id || !entry?.file) continue;
      const file = path.join(this.dir, path.basename(entry.file));
      let info = null;
      try {
        info = await fs.stat(file);
      } catch {
        continue; // 文件没了，索引里也丢掉
      }
      if (!info.isFile()) continue;
      const record = {
        id: entry.id,
        name: sanitizeName(entry.name) || 'file',
        mime: entry.mime || 'application/octet-stream',
        size: info.size,
        from: entry.from === 'phone' ? 'phone' : 'pc',
        ts: Number(entry.ts) || info.mtimeMs,
        hash: entry.hash || '',
        file,
      };
      if (Date.now() - record.ts > this.ttlMs) {
        stale.push(record);
        continue;
      }
      this.items.set(record.id, record);
      if (record.hash) this.byHash.set(record.hash, record.id);
      this.bytes += record.size;
    }

    for (const rec of stale) await unlinkQuiet(rec.file);
    const adopted = await this._adoptOrphans();
    const removed = await this._evict();
    if (stale.length || removed.length || adopted) await this._saveNow();
  }

  /**
   * 兜底：磁盘上有文件但索引里没有（索引写坏 / 被外部挪过、拷过），
   * 按 `<id>__<文件名>` 认回来，免得文件躺在文件夹里却永远删不掉。
   */
  async _adoptOrphans() {
    let entries = [];
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let adopted = 0;
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const match = /^(f[0-9a-z]+)__(.+)$/.exec(entry.name);
      if (!match || this.items.has(match[1])) continue;
      const file = path.join(this.dir, entry.name);
      let info = null;
      try {
        info = await fs.stat(file);
      } catch {
        continue;
      }
      const record = {
        id: match[1],
        name: match[2],
        mime: mimeFromName(match[2]),
        size: info.size,
        from: 'pc',
        ts: info.mtimeMs,
        hash: '',
        file,
      };
      this.items.set(record.id, record);
      this.bytes += record.size;
      adopted += 1;
    }
    if (adopted) console.log(`  · 互传目录有 ${adopted} 个文件不在索引里，已重新收编`);
    return adopted;
  }

  /** 给流式上传用的临时文件名。 */
  incomingPath() {
    return path.join(this.incomingDir, `${crypto.randomBytes(9).toString('hex')}.part`);
  }

  newId() {
    return `f${Date.now().toString(36)}${(this.seq++).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
  }

  /** 上传完成后落库：改名、去重、超限回收。 */
  async commit({ tmpPath, name, mime, from = 'pc', size, hash }) {
    const dupId = this.byHash.get(hash);
    if (dupId && this.items.has(dupId)) {
      await unlinkQuiet(tmpPath);
      return { duplicate: true, record: this.items.get(dupId), evicted: [] };
    }

    const id = this.newId();
    const clean = sanitizeName(name) || `file-${stamp()}${extFor(mime)}`;
    const file = path.join(this.dir, `${id}__${clean}`);
    await fs.rename(tmpPath, file);

    const record = {
      id,
      name: clean,
      mime: String(mime || 'application/octet-stream').toLowerCase(),
      size: Number(size) || 0,
      from: from === 'phone' ? 'phone' : 'pc',
      ts: Date.now(),
      hash,
      file,
    };
    this.items.set(id, record);
    if (hash) this.byHash.set(hash, id);
    this.bytes += record.size;
    this.writes += 1;

    const evicted = await this._evict();
    await this._saveNow();
    return { duplicate: false, record, evicted };
  }

  get(id) {
    return this.items.get(id) || null;
  }

  /** 新的在前；from = 'pc' | 'phone' 可过滤。 */
  list({ from = null } = {}) {
    const out = [];
    for (const rec of this.items.values()) out.push(meta(rec));
    const filtered = from ? out.filter((item) => item.from === from) : out;
    return filtered.reverse();
  }

  async remove(id) {
    const rec = this.items.get(id);
    if (!rec) return false;
    await this._drop(rec);
    await this._saveNow();
    return true;
  }

  /** 清空（可按方向）。返回被删的 id。 */
  async clear({ from = null } = {}) {
    const ids = [];
    for (const rec of [...this.items.values()]) {
      if (from && rec.from !== from) continue;
      ids.push(rec.id);
      await this._drop(rec);
    }
    await this._saveNow();
    return ids;
  }

  /** 定期清理过期 + 守着上限；返回被删的 id。 */
  async sweep(now = Date.now()) {
    const ids = [];
    for (const rec of [...this.items.values()]) {
      if (now - rec.ts <= this.ttlMs) continue;
      ids.push(rec.id);
      await this._drop(rec);
    }
    ids.push(...(await this._evict()));
    if (ids.length) await this._saveNow();
    return ids;
  }

  async _evict() {
    const evicted = [];
    while (this.items.size > this.maxItems || this.bytes > this.maxBytes) {
      const oldest = this.items.values().next();
      if (oldest.done) break;
      const rec = oldest.value;
      await this._drop(rec);
      evicted.push(rec.id);
      if (!this.items.size) break;
    }
    return evicted;
  }

  async _drop(rec) {
    this.items.delete(rec.id);
    if (this.byHash.get(rec.hash) === rec.id) this.byHash.delete(rec.hash);
    this.bytes -= rec.size;
    await unlinkQuiet(rec.file);
  }

  stats() {
    return {
      count: this.items.size,
      bytes: this.bytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
      ttlDays: Math.round((this.ttlMs / 86_400_000) * 10) / 10,
      dir: this.dir,
      writes: this.writes,
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  /* ------------------------------------------------------------ persistence */

  _payload() {
    return JSON.stringify({
      version: 1,
      items: [...this.items.values()].map((rec) => ({
        id: rec.id,
        name: rec.name,
        mime: rec.mime,
        size: rec.size,
        from: rec.from,
        ts: rec.ts,
        hash: rec.hash,
        file: path.basename(rec.file),
      })),
    });
  }

  /** 每次改动都立刻落索引：Windows 上 child.kill() 走的是 TerminateProcess，等不到退出钩子。 */
  async _saveNow() {
    const tmp = `${this.indexFile}.tmp`;
    try {
      await fs.writeFile(tmp, this._payload());
      await fs.rename(tmp, this.indexFile);
    } catch (err) {
      console.error('  ! 互传索引写入失败:', err.message);
    }
  }

  /** 进程退出前再刷一次（正常退出走这条）。 */
  flushSync() {
    try {
      fsSync.writeFileSync(this.indexFile, this._payload());
    } catch {
      /* ignore */
    }
  }
}

export function meta(rec) {
  return {
    id: rec.id,
    name: rec.name,
    mime: rec.mime,
    size: rec.size,
    from: rec.from,
    ts: rec.ts,
    kind: kindOf(rec.mime, rec.name),
    url: `/api/files/${rec.id}`,
    downloadUrl: `/api/files/${rec.id}/dl`,
  };
}

/** 前端只管三种：图片 / 视频 / 音频 / 其它文件。 */
export function kindOf(mime = '', name = '') {
  const type = String(mime).toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (/\.(jpe?g|png|gif|webp|heic|heif|bmp|avif)$/i.test(name)) return 'image';
  if (/\.(mp4|mov|m4v|webm)$/i.test(name)) return 'video';
  return 'file';
}

function extFor(mime = '') {
  return EXT_BY_MIME[String(mime).toLowerCase()] || '.bin';
}

function mimeFromName(name = '') {
  const ext = path.extname(String(name)).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

async function unlinkQuiet(file) {
  try {
    await fs.unlink(file);
  } catch {
    /* already gone */
  }
}

export function sanitizeName(name) {
  if (!name) return '';
  return String(name)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 96);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
