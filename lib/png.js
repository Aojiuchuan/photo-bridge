import zlib from 'node:zlib';

/** Minimal RGBA PNG encoder (no native deps, no temp files). */
export function encodePNG(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function roundRectInside(x, y, cx, cy, w, h, r) {
  const qx = Math.abs(x - cx) - (w / 2 - r);
  const qy = Math.abs(y - cy) - (h / 2 - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function pointInTriangle(px, py, x1, y1, x2, y2, x3, y3) {
  const d1 = (px - x2) * (y1 - y2) - (x1 - x2) * (py - y2);
  const d2 = (px - x3) * (y2 - y3) - (x2 - x3) * (py - y3);
  const d3 = (px - x1) * (y3 - y1) - (x3 - x1) * (py - y1);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/** App icon: full-bleed blue-violet gradient with a white photo frame. */
export function makeIcon(size) {
  const SS = 3; // supersampling for smooth edges
  const S = size * SS;
  const rgba = Buffer.alloc(size * size * 4);

  const cx = S / 2;
  const cy = S / 2;

  const frameW = S * 0.52;
  const frameH = S * 0.39;
  const frameBorder = S * 0.038;
  const innerW = frameW - frameBorder * 2;
  const innerH = frameH - frameBorder * 2;

  const sunR = S * 0.046;
  const sunX = cx + innerW * 0.27;
  const sunY = cy - innerH * 0.28;

  const bottom = cy + innerH / 2 - S * 0.01;
  const triA = [cx - innerW * 0.42, bottom, cx + innerW * 0.04, bottom, cx - innerW * 0.19, bottom - innerH * 0.68];
  const triB = [cx + innerW * 0.09, bottom, cx + innerW * 0.44, bottom, cx + innerW * 0.26, bottom - innerH * 0.46];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x * SS + sx + 0.5;
          const py = y * SS + sy + 0.5;

          // background gradient (top-left #3b82f6 -> bottom-right #8b5cf6)
          const t = (px / S + py / S) / 2;
          let cr = 59 + (139 - 59) * t;
          let cg = 130 + (92 - 130) * t;
          let cb = 246 + (246 - 246) * t;
          let ca = 255;

          const inOuter = roundRectInside(px, py, cx, cy, frameW, frameH, S * 0.055) <= 0;
          const inInner = roundRectInside(px, py, cx, cy, innerW, innerH, S * 0.03) <= 0;
          const inSun = (px - sunX) ** 2 + (py - sunY) ** 2 <= sunR * sunR;
          const inMountainA = inInner && pointInTriangle(px, py, triA[0], triA[1], triA[2], triA[3], triA[4], triA[5]);
          const inMountainB = inInner && pointInTriangle(px, py, triB[0], triB[1], triB[2], triB[3], triB[4], triB[5]);

          const white = (inOuter && !inInner) || (inInner && (inSun || inMountainA || inMountainB));
          if (white) {
            cr = 255;
            cg = 255;
            cb = 255;
          }

          r += cr * (ca / 255);
          g += cg * (ca / 255);
          b += cb * (ca / 255);
          a += ca;
        }
      }

      const n = SS * SS;
      const i = (y * size + x) * 4;
      const alpha = a / n;
      rgba[i] = alpha > 0 ? Math.round(r / (a / 255)) : 0;
      rgba[i + 1] = alpha > 0 ? Math.round(g / (a / 255)) : 0;
      rgba[i + 2] = alpha > 0 ? Math.round(b / (a / 255)) : 0;
      rgba[i + 3] = Math.round(alpha);
    }
  }

  return encodePNG(size, size, rgba);
}
