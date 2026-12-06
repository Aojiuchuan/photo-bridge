import crypto from 'node:crypto';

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
 * Photos live here and nowhere else: this class only ever holds Buffers in RAM.
 * There is deliberately no fs import in this file — nothing can hit the disk.
 */
export class PhotoStore {
  constructor({ maxItems = 400, maxBytes = 400 * 1024 * 1024 } = {}) {
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
    this.items = new Map(); // id -> record, insertion ordered (oldest first)
    this.byHash = new Map(); // sha1 -> id, used to drop repeat uploads from Shortcuts
    this.bytes = 0;
    this.seq = 0;
    this.startedAt = Date.now();
  }

  get count() {
    return this.items.size;
  }

  add({ name, mime, buffer, thumb = null, thumbMime = 'image/jpeg', width = null, height = null, source = 'pad' }) {
    if (!buffer || !buffer.length) throw new Error('empty upload');

    const hash = crypto.createHash('sha1').update(buffer).digest('hex');
    const existingId = this.byHash.get(hash);
    if (existingId && this.items.has(existingId)) {
      return { duplicate: true, record: this.items.get(existingId), evicted: [] };
    }

    const ext = EXT_BY_MIME[mime] || 'jpg';
    const clean = sanitizeName(name) || `photo-${stamp()}.${ext}`;
    const id = `p${Date.now().toString(36)}${(this.seq++).toString(36)}${crypto.randomBytes(2).toString('hex')}`;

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
      buffer,
      thumb,
      thumbMime,
      thumbSize: thumb ? thumb.length : 0,
    };

    this.items.set(id, record);
    this.byHash.set(hash, id);
    this.bytes += record.size + record.thumbSize;

    const evicted = this._evict();
    return { duplicate: false, record, evicted };
  }

  _evict() {
    const evicted = [];
    while (this.items.size > this.maxItems || this.bytes > this.maxBytes) {
      const oldest = this.items.values().next();
      if (oldest.done) break;
      const rec = oldest.value;
      this.items.delete(rec.id);
      if (this.byHash.get(rec.hash) === rec.id) this.byHash.delete(rec.hash);
      this.bytes -= rec.size + rec.thumbSize;
      evicted.push(rec.id);
      if (this.items.size === 0) break;
    }
    return evicted;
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

  remove(id) {
    const rec = this.items.get(id);
    if (!rec) return false;
    this.items.delete(id);
    if (this.byHash.get(rec.hash) === id) this.byHash.delete(rec.hash);
    this.bytes -= rec.size + rec.thumbSize;
    return true;
  }

  clear() {
    const n = this.items.size;
    this.items.clear();
    this.byHash.clear();
    this.bytes = 0;
    return n;
  }

  stats() {
    return {
      count: this.items.size,
      bytes: this.bytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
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
    hasThumb: !!rec.thumb,
  };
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
