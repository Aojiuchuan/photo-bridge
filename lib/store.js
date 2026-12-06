import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

/**
 * 临时缓存：照片落到 dir 里的文件，元数据留在内存。
 * 生命周期由服务端管：最多 maxItems 张（默认 80），看板全关时整目录清空，
 * 进程退出时清空，启动时先把上次可能残留的目录删掉。
 */
export class PhotoStore {
  constructor({ dir, maxItems = 80, maxBytes = 800 * 1024 * 1024 } = {}) {
    if (!dir) throw new Error('cache dir required');
    this.dir = dir;
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
    this.items = new Map(); // id -> record, insertion ordered (oldest first)
    this.byHash = new Map(); // sha1 -> id
    this.bytes = 0;
    this.seq = 0;
    this.startedAt = Date.now();
    this.writes = 0;
  }

  /** 启动时清空 —— 上一次异常退出留下的东西一张都不留。 */
  async init() {
    await fs.rm(this.dir, { recursive: true, force: true });
    await fs.mkdir(this.dir, { recursive: true });
  }

  get count() {
    return this.items.size;
  }

  async add({ name, mime, buffer, thumb = null, thumbMime = 'image/jpeg', width = null, height = null, source = 'pad' }) {
    if (!buffer || !buffer.length) throw new Error('empty upload');

    const hash = crypto.createHash('sha1').update(buffer).digest('hex');
    const existingId = this.byHash.get(hash);
    if (existingId && this.items.has(existingId)) {
      return { duplicate: true, record: this.items.get(existingId), evicted: [] };
    }

    const ext = EXT_BY_MIME[mime] || 'jpg';
    const clean = sanitizeName(name) || `photo-${stamp()}.${ext}`;
    const id = `p${Date.now().toString(36)}${(this.seq++).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const file = path.join(this.dir, `${id}.${ext}`);
    const thumbFile = thumb ? path.join(this.dir, `${id}.thumb.jpg`) : null;

    await fs.writeFile(file, buffer);
    if (thumbFile) await fs.writeFile(thumbFile, thumb);
    this.writes += 1;

    const record = {
      id,
      name: clean,
      mime,
      size: buffer.length,
      width,
      height,
      ts: Date.now(),
      source,
      hash,
      file,
      thumbFile,
      thumbMime,
      thumbSize: thumb ? thumb.length : 0,
    };

    this.items.set(id, record);
    this.byHash.set(hash, id);
    this.bytes += record.size + record.thumbSize;

    const evicted = await this._evict();
    return { duplicate: false, record, evicted };
  }

  async _evict() {
    const evicted = [];
    while (this.items.size > this.maxItems || this.bytes > this.maxBytes) {
      const oldest = this.items.values().next();
      if (oldest.done) break;
      const rec = oldest.value;
      await this._drop(rec);
      evicted.push(rec.id);
      if (this.items.size === 0) break;
    }
    return evicted;
  }

  async _drop(rec) {
    this.items.delete(rec.id);
    if (this.byHash.get(rec.hash) === rec.id) this.byHash.delete(rec.hash);
    this.bytes -= rec.size + rec.thumbSize;
    await unlinkQuiet(rec.file);
    if (rec.thumbFile) await unlinkQuiet(rec.thumbFile);
  }

  get(id) {
    return this.items.get(id) || null;
  }

  /** Newest first. */
  list() {
    const out = [];
    for (const rec of this.items.values()) out.push(meta(rec));
    return out.reverse();
  }

  async remove(id) {
    const rec = this.items.get(id);
    if (!rec) return false;
    await this._drop(rec);
    return true;
  }

  async clear() {
    const count = this.items.size;
    this.items.clear();
    this.byHash.clear();
    this.bytes = 0;
    await fs.rm(this.dir, { recursive: true, force: true });
    await fs.mkdir(this.dir, { recursive: true });
    return count;
  }

  /** 同步版清空，给进程退出用。 */
  clearSync() {
    const count = this.items.size;
    this.items.clear();
    this.byHash.clear();
    this.bytes = 0;
    try {
      fsSync.rmSync(this.dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return count;
  }

  stats() {
    return {
      count: this.items.size,
      bytes: this.bytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
      dir: this.dir,
      writes: this.writes,
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }
}

export function meta(rec) {
  return {
    id: rec.id,
    name: rec.name,
    mime: rec.mime,
    size: rec.size,
    width: rec.width,
    height: rec.height,
    ts: rec.ts,
    source: rec.source,
    hasThumb: !!rec.thumbFile,
  };
}

async function unlinkQuiet(file) {
  try {
    await fs.unlink(file);
  } catch {
    /* already gone */
  }
}

function sanitizeName(name) {
  if (!name) return '';
  return String(name)
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
