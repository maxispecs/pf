#!/usr/bin/env node
// Draw the bridge icons (a white browser window with two tabs on a rounded blue square) into extension/icons/ as PNGs.
// Plain node: zlib plus a tiny PNG encoder, 4x supersampling for smooth edges. The output is committed;
// rerun `pnpm icons` only when the design changes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
const png = (size, rgba) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};

/** Inside a rounded rectangle [x0,x1] x [y0,y1] with corner radius r, in unit coordinates 0..1. */
const inRound = (u, v, x0, y0, x1, y1, r) => {
  const dx = Math.max(x0 + r - u, 0, u - (x1 - r));
  const dy = Math.max(y0 + r - v, 0, v - (y1 - r));
  return dx * dx + dy * dy <= r * r;
};
const inSquare = (u, v) => inRound(u, v, 0, 0, 1, 1, 0.22);
/** A browser window: a rounded body with two tabs on top; the tab strip and the page are separated by a gap. */
const inGlyph = (u, v) => {
  const body = inRound(u, v, 0.2, 0.38, 0.8, 0.78, 0.07) && !inRound(u, v, 0.26, 0.5, 0.74, 0.72, 0.03);
  const tabA = inRound(u, v, 0.2, 0.24, 0.47, 0.42, 0.05);
  const tabB = inRound(u, v, 0.51, 0.24, 0.78, 0.42, 0.05);
  return body || tabA || tabB;
};

const draw = (size) => {
  const ss = 4;
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let sq = 0;
      let glyph = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (px + (sx + 0.5) / ss) / size;
          const v = (py + (sy + 0.5) / ss) / size;
          if (inSquare(u, v)) {
            sq++;
            if (inGlyph(u, v)) glyph++;
          }
        }
      }
      const n = ss * ss;
      const v = py / size;
      // blue, a little lighter at the top
      const base = [Math.round(58 - 18 * v), Math.round(120 - 30 * v), Math.round(222 - 30 * v)];
      const h = glyph / Math.max(sq, 1);
      const o = (py * size + px) * 4;
      out[o] = Math.round(base[0] * (1 - h) + 255 * h);
      out[o + 1] = Math.round(base[1] * (1 - h) + 255 * h);
      out[o + 2] = Math.round(base[2] * (1 - h) + 255 * h);
      out[o + 3] = Math.round((sq / n) * 255);
    }
  }
  return out;
};

mkdirSync(dir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(path.join(dir, `icon-${size}.png`), png(size, draw(size)));
  console.log(`wrote extension/icons/icon-${size}.png`);
}
