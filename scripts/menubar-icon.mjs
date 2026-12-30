#!/usr/bin/env node
// Makes the macOS menu bar icon of the pulpfixer service from the logo (`packages/pulpfixer/assets/pulpfixer.png`).
//
// A menu bar icon is a *template image*: black pixels with an alpha channel; macOS tints it for light, dark and
// highlighted bars. The logo is a dark figure on a yellow gradient, so the figure becomes the alpha mask (the yellow
// parts inside it, like the face and the tie, stay see-through), cropped to the figure and fitted into a square.
//
//   node scripts/menubar-icon.mjs [--out <dir>] [--preview]
//
// Writes `menubar.png` (18x18, @1x) and `menubar@2x.png` (36x36) into `packages/plugin-system/assets/service/`
// (or --out). `--preview` also writes `menubar-preview.png` (a 288x288 view on a light and a dark bar, not shipped).
// No dependencies; reuses the PNG decoder of the art scripts and the encoder of gif.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from './png.mjs';
import { encodePng } from './gif.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outDir = path.resolve(outIdx >= 0 ? args[outIdx + 1] : path.join(root, 'packages/plugin-system/assets/service'));
const preview = args.includes('--preview');

const SOURCE = path.join(root, 'packages/pulpfixer/assets/pulpfixer.png');
const POINTS = 18; // the height of a menu bar icon, in points
const PAD = 0.04; // empty margin around the figure, as a fraction of the square

const img = decodePng(SOURCE);
const { width: W, height: H, channels, px } = img;

// luminance -> ink coverage: dark is ink, the yellow is not; a soft edge between 90 and 160 keeps the outline smooth
const smooth = (lo, hi, v) => {
  const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};
const ink = new Float32Array(W * H);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * channels;
    const a = channels === 4 ? px[i + 3] / 255 : 1;
    const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    ink[y * W + x] = (1 - smooth(90, 160, lum)) * a;
  }
}

// the figure's box, then a square around it
let x0 = W, y0 = H, x1 = -1, y1 = -1;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (ink[y * W + x] > 0.5) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
}
if (x1 < 0) throw new Error('no dark figure found in the logo');
const side = Math.max(x1 - x0 + 1, y1 - y0 + 1) * (1 + PAD * 2);
const sx = (x0 + x1 + 1) / 2 - side / 2;
const sy = (y0 + y1 + 1) / 2 - side / 2;

/** A size x size RGBA icon: black, alpha = the average ink under each pixel (box filter over the source). */
function render(size) {
  const out = Buffer.alloc(size * size * 4);
  const cell = side / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const ax = sx + x * cell, bx = ax + cell;
      const ay = sy + y * cell, by = ay + cell;
      let sum = 0, area = 0;
      for (let yy = Math.floor(ay); yy < Math.ceil(by); yy++) {
        const wy = Math.min(by, yy + 1) - Math.max(ay, yy);
        for (let xx = Math.floor(ax); xx < Math.ceil(bx); xx++) {
          const w = wy * (Math.min(bx, xx + 1) - Math.max(ax, xx));
          const inside = xx >= 0 && xx < W && yy >= 0 && yy < H;
          sum += (inside ? ink[yy * W + xx] : 0) * w;
          area += w;
        }
      }
      const o = (y * size + x) * 4;
      out[o + 3] = Math.round(Math.min(1, sum / area) * 255); // r, g, b stay 0: black
    }
  }
  return out;
}

fs.mkdirSync(outDir, { recursive: true });
const files = [];
for (const [name, size] of [['menubar.png', POINTS], ['menubar@2x.png', POINTS * 2]]) {
  fs.writeFileSync(path.join(outDir, name), encodePng(render(size), size, size));
  files.push(`${name} (${size}x${size})`);
}

if (preview) {
  // the @2x icon enlarged 8x, tinted black on a light bar and white on a dark one
  const icon = render(POINTS * 2);
  const scale = 4, tile = POINTS * 2 * scale, w = tile * 2, h = tile;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dark = x >= tile;
      const a = icon[(Math.floor(y / scale) * POINTS * 2 + Math.floor((x % tile) / scale)) * 4 + 3] / 255;
      const bg = dark ? 40 : 235, fg = dark ? 255 : 0;
      const v = Math.round(bg * (1 - a) + fg * a);
      const o = (y * w + x) * 4;
      out[o] = out[o + 1] = out[o + 2] = v;
      out[o + 3] = 255;
    }
  }
  fs.writeFileSync(path.join(outDir, 'menubar-preview.png'), encodePng(out, w, h));
  files.push('menubar-preview.png');
}

console.log(`wrote ${files.join(', ')} in ${path.relative(root, outDir) || '.'}`);
