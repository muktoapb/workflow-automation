// Draws the app icon with a rounded-rect signed distance field and writes
// PNGs without dependencies. Usage: node scripts/make-icons.js [iconset-dir]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const sdRoundRect = (px, py, cx, cy, hw, hh, r) => {
  const qx = Math.abs(px - cx) - hw + r, qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};
const cov = (d) => Math.min(1, Math.max(0, 0.5 - d));

// full=true: edge-to-edge (maskable / iOS); else macOS-style inset squircle.
function draw(size, { full = false } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const s = size / 1024;
  const inset = full ? 0 : 100 * s, half = size / 2 - inset, rad = full ? 0 : 185 * s;
  const bars = [[-170, 300], [0, 380], [170, 220]]; // three "sites" of different health
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;
      const bg = full ? 1 : cov(sdRoundRect(px, py, size / 2, size / 2, half, half, rad));
      let r = 9, g = 9, b = 11; // zinc-950
      let fg = 0, fr = 250, fgc = 250, fb = 250;
      bars.forEach(([dx, h], i) => {
        const cx = size / 2 + dx * s, cy = size / 2 + 190 * s - (h * s) / 2;
        const c = cov(sdRoundRect(px, py, cx, cy, 58 * s, (h * s) / 2, 58 * s));
        if (c > fg) { fg = c; [fr, fgc, fb] = i === 2 ? [74, 222, 128] : [250, 250, 250]; }
      });
      r = r * (1 - fg) + fr * fg; g = g * (1 - fg) + fgc * fg; b = b * (1 - fg) + fb * fg;
      const o = (y * size + x) * 4;
      buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = Math.round(255 * bg);
    }
  }
  return png(size, buf);
}

const out = path.join(ROOT, 'public', 'icons');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon-192.png'), draw(192));
fs.writeFileSync(path.join(out, 'icon-512.png'), draw(512));
fs.writeFileSync(path.join(out, 'maskable-512.png'), draw(512, { full: true }));
fs.writeFileSync(path.join(out, 'apple-touch-icon.png'), draw(180, { full: true }));

const iconset = process.argv[2];
if (iconset) {
  fs.mkdirSync(iconset, { recursive: true });
  for (const sz of [16, 32, 128, 256, 512]) {
    fs.writeFileSync(path.join(iconset, `icon_${sz}x${sz}.png`), draw(sz));
    fs.writeFileSync(path.join(iconset, `icon_${sz}x${sz}@2x.png`), draw(sz * 2));
  }
}
console.log('Icons written');
