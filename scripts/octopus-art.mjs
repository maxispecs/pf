#!/usr/bin/env node
// Draw the Pulp Fiction octopus (`pf g` / `pf repo commit`) and turn it into terminal art, the way
// scripts/travolta-art.mjs does for the confused Travolta.
//
//   node scripts/octopus-art.mjs [--cols 48] [--rows 26] [--png preview.png]
//
// Writes packages/kit/src/ui/octopus-art.ts. The output is committed; run this again only to change the picture.
// The picture is original and drawn here (no source image): shapes with signed-distance edges, shaded in a few
// flat bands, supersampled 4x4 and averaged into a (cols*2) x (rows*2) pixel grid. Then the same conversion as
// Travolta: every character is a 2x2 block of pixels drawn with a quadrant character in two colors (colors are
// stored as RGB and mapped to true color or xterm-256 when drawn), plus a flat version (spaces on background
// colors) for terminals that draw block characters unevenly.
// `--png` also writes a preview: the drawing and, next to it, what the characters will show. No dependencies.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const COLS = Number(opt('--cols', 48));
const ROWS = Number(opt('--rows', 26));
const pngOut = opt('--png', null);
const W = COLS * 2; // pixels (a quadrant each)
const H = ROWS * 2;
const SS = 4; // supersampling per pixel, each way

// ---------------------------------------------------------------------------------------------- colors

const rgbCache = new Map();
const rgb = (h) => {
  let v = rgbCache.get(h);
  if (!v) rgbCache.set(h, (v = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))));
  return v;
};

const ORANGE = ['a84c16', 'd0691f', 'f08a30', 'ffb25c']; // dark, low, mid, high
const OUTLINE = rgb('6e2f10');
const SUIT = ['22222d', '2d2d3b', '3b3b4e']; // low, mid, high
const SUIT_RIM = rgb('62628a');
const LEATHER = ['5e3d1c', '86592b', '9a6a35', 'b98348'];
const GOLD = rgb('f2c14e');
const GLOW = rgb('fff6c8');
const GLOW2 = rgb('ffe27a');

// ---------------------------------------------------------------------------------------------- geometry

const inPoly = (x, y, p) => {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i];
    const [xj, yj] = p[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const segDist = (x, y, ax, ay, bx, by) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
};
const polyEdge = (x, y, p) => {
  let m = Infinity;
  for (let i = 0; i < p.length; i++) {
    const [ax, ay] = p[i];
    const [bx, by] = p[(i + 1) % p.length];
    m = Math.min(m, segDist(x, y, ax, ay, bx, by));
  }
  return m;
};
/** Signed distance to a polygon: negative inside. */
const sdPoly = (x, y, p) => (inPoly(x, y, p) ? -polyEdge(x, y, p) : polyEdge(x, y, p));
/** Mirror a point list around the picture's middle line (x = MID). */
const MID = 40;
const mirror = (p) => p.map(([x, y]) => [2 * MID - x, y]).reverse();

/** First-order signed distance to an axis-aligned ellipse. */
function sdEllipse(x, y, cx, cy, rx, ry) {
  const dx = x - cx;
  const dy = y - cy;
  const q = (dx / rx) ** 2 + (dy / ry) ** 2;
  const g = Math.sqrt((dx / (rx * rx)) ** 2 + (dy / (ry * ry)) ** 2) * 2 || 1;
  return (q - 1) / g;
}

/** A curve through the points (Catmull-Rom), as a row of discs with a radius that tapers from r0 to r1. */
function tube(points, r0, r1, side = 1, step = 0.35) {
  const P = [points[0], ...points, points[points.length - 1]];
  const path = [];
  for (let i = 1; i < P.length - 2; i++) {
    const [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]];
    const n = Math.max(2, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / step));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      path.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  path.push(points[points.length - 1]);
  const n = path.length;
  const samples = path.map(([x, y], i) => ({ x, y, r: r0 + (r1 - r0) * (i / (n - 1)) }));
  const rmax = Math.max(r0, r1) + 1;
  const xs = samples.map((s) => s.x);
  const ys = samples.map((s) => s.y);
  const box = [Math.min(...xs) - rmax, Math.min(...ys) - rmax, Math.max(...xs) + rmax, Math.max(...ys) + rmax];
  // Suckers along one side, every ~3.4 px of the curve where it is thick enough.
  const suckers = [];
  let run = 0;
  for (let i = 1; i < n - 1; i++) {
    run += Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y);
    if (run >= 3.4 && samples[i].r >= 1.5) {
      run = 0;
      const tx = samples[i + 1].x - samples[i - 1].x;
      const ty = samples[i + 1].y - samples[i - 1].y;
      const tl = Math.hypot(tx, ty) || 1;
      const nx = (-ty / tl) * side;
      const ny = (tx / tl) * side;
      suckers.push({ x: samples[i].x + nx * samples[i].r * 0.5, y: samples[i].y + ny * samples[i].r * 0.5, r: 0.45 + samples[i].r * 0.13 });
    }
  }
  return { samples, box, suckers };
}
function tubeHit(tb, x, y) {
  const [x0, y0, x1, y1] = tb.box;
  if (x < x0 || x > x1 || y < y0 || y > y1) return null;
  let bd = Infinity;
  let best = null;
  for (const s of tb.samples) {
    const d = Math.hypot(x - s.x, y - s.y) - s.r;
    if (d < bd) {
      bd = d;
      best = s;
    }
  }
  return bd < 0 ? { d: bd, s: best } : null;
}

// ---------------------------------------------------------------------------------------------- shading

// Light comes from the upper left, a little toward the viewer.
const LIGHT = [-0.45, -0.55, 0.7];
const band = (k, pal) => (k > 0.62 ? pal[3] : k > 0.05 ? pal[2] : k > -0.45 ? pal[1] : pal[0]);
const orangeAt = (nx, ny, drop = 0) => {
  const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
  const k = nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2];
  const i = Math.max(0, ORANGE.indexOf(band(k, ORANGE)) - drop);
  return rgb(ORANGE[i]);
};

/** An orange tube (a tentacle or a hand). */
function orangeTube(tb) {
  return (x, y) => {
    const hit = tubeHit(tb, x, y);
    if (!hit) return null;
    if (hit.d > -0.85) return OUTLINE;
    for (const s of tb.suckers) if ((x - s.x) ** 2 + (y - s.y) ** 2 < s.r * s.r) return rgb('ffd9b8');
    return orangeAt((x - hit.s.x) / hit.s.r, (y - hit.s.y) / hit.s.r);
  };
}

// ---------------------------------------------------------------------------------------------- the picture

const layers = [];
const add = (fn) => layers.push(fn);

// Sparkles, a few four-point stars around the glow.
for (const [cx, cy, a] of [[62, 6, 2.6], [93, 5, 2.2], [66, 14, 1.8], [88, 2.5, 1.6]]) {
  add((x, y) => {
    const dx = Math.abs(x - cx);
    const dy = Math.abs(y - cy);
    return (dy < 0.5 && dx < a) || (dx < 0.5 && dy < a) || dx + dy < 0.9 ? GLOW : null;
  });
}

// The hand that holds the briefcase: a tentacle tip curled under and up its near side.
const handR = tube([[71, 31], [77, 32], [84, 30.5], [88.5, 26], [88, 22.5]], 3.3, 1.4, -1);
add(orangeTube(handR));
// The other hand, resting low on the left.
const handL = tube([[12, 44], [8.5, 47.5], [9, 51], [13.5, 51.5]], 3.2, 1.4, 1);
add(orangeTube(handL));

// White cuffs where the sleeves end.
const cuff = (ax, ay, bx, by) => (x, y) => {
  const d = segDist(x, y, ax, ay, bx, by) - 3.75;
  if (d > 0) return null;
  return d > -0.8 ? rgb('9a9cb0') : x < (ax + bx) / 2 ? rgb('f4f4f6') : rgb('d6d8e2');
};
add(cuff(68.2, 31.6, 70.4, 31.2));
add(cuff(13.4, 41.4, 12.2, 42.8));

// Sunglasses, a glint on each lens, then the mouth.
const FRAME = rgb('0c0c13');
const lensL = [[24.5, 19.4], [36.8, 19.4], [36.2, 24.6], [33.2, 27.2], [27, 27.2], [24.8, 23.6]];
const lensR = mirror(lensL);
const sheen = (p) => (x, y) => (inPoly(x, y, p) ? rgb('566696') : null);
const sheenL = [[26.2, 20.4], [29.6, 20.4], [27.4, 25], [25.4, 25]];
const sheenR = [[51.8, 20.4], [54.6, 20.4], [54.6, 23], [53, 25]].map(([x, y]) => [x, y]);
add((x, y) => ((x - 27.4) ** 2 + (y - 21.4) ** 2 < 0.8 || (x - 52.6) ** 2 + (y - 21.4) ** 2 < 0.8 ? rgb('ffffff') : null));
add((x, y) => sheen(sheenL)(x, y) || sheen(sheenR)(x, y));
add((x, y) => {
  for (const p of [lensL, lensR]) {
    if (inPoly(x, y, p)) return polyEdge(x, y, p) < 1.0 ? FRAME : rgb('1b1b2e');
  }
  if (y > 18 && y < 20.4 && x > 24 && x < 56) return FRAME; // brow bar and bridge
  if (segDist(x, y, 24.6, 19.6, 19.6, 20) < 0.7 || segDist(x, y, 55.4, 19.6, 60.4, 20) < 0.7) return FRAME; // temples
  return null;
});
add((x, y) => (segDist(x, y, 36, 30.6, 42.6, 30.6) < 0.6 || segDist(x, y, 42.6, 30.6, 44.4, 29.6) < 0.55 ? rgb('4a1d0c') : null));

// The head: a tall dome, shaded in bands, with spots and a highlight.
const HEAD = [MID, 17.4, 21, 16.4];
const SPOTS = [[29, 8, 2.1], [45, 5.5, 1.6], [52, 12, 1.9], [24.5, 15.5, 1.3], [37, 11.5, 1.2], [56, 20, 1.0], [33, 4, 1.0]];
add((x, y) => {
  const d = sdEllipse(x, y, ...HEAD);
  if (d > 0) return null;
  if (d > -0.9) return OUTLINE;
  const nx = (x - HEAD[0]) / HEAD[2];
  const ny = (y - HEAD[1]) / HEAD[3];
  let drop = 0;
  for (const [sx, sy, sr] of SPOTS) if ((x - sx) ** 2 + (y - sy) ** 2 < sr * sr) drop = 1;
  const dxh = (x - 31) * Math.cos(-0.5) - (y - 8.5) * Math.sin(-0.5);
  const dyh = (x - 31) * Math.sin(-0.5) + (y - 8.5) * Math.cos(-0.5);
  if ((dxh / 3.6) ** 2 + (dyh / 1.4) ** 2 < 1) return rgb('ffd28f');
  return orangeAt(nx, ny, drop);
});

// Tie, shirt, pocket square, lapels.
add((x, y) => {
  if (inPoly(x, y, [[38.7, 34], [41.3, 34], [41.8, 36.3], [38.2, 36.3]])) return rgb('2a2a38'); // knot
  if (inPoly(x, y, [[38.3, 36.3], [41.7, 36.3], [42.4, 40.4], [40, 42.4], [37.6, 40.4]])) return x < 40 ? rgb('1a1a24') : rgb('121219');
  return null;
});
add((x, y) => (inPoly(x, y, [[25.5, 39.4], [25.5, 36.6], [27.5, 37.8], [28.7, 36.2], [30.3, 37.8], [32.2, 36.6], [31.8, 39.4]]) ? rgb('f4f4f6') : null));
const lapelL = [[33.2, 31.6], [36, 31.6], [41, 43.2], [37.2, 43.2], [32, 37]];
const lapelPaint = (p) => (x, y) => {
  const d = sdPoly(x, y, p);
  if (d > 0) return null;
  return d > -0.7 ? SUIT_RIM : rgb(SUIT[2]);
};
add(lapelPaint(lapelL));
add(lapelPaint(mirror(lapelL)));
add((x, y) => (inPoly(x, y, [[34.2, 31.6], [45.8, 31.6], [40, 42.6]]) ? (x < 40 ? rgb('f4f4f6') : rgb('c9ccd8')) : null));

// The suit: jacket and both sleeves as one shape, so there are no seams where they meet.
const jacket = [[19.5, 31], [60.5, 31], [63.6, 35], [64.4, 42.5], [15.6, 42.5], [16.4, 35]];
const sleeveR = [[57, 36.5], [69.2, 31.4], 4.3, 3.9];
const sleeveL = [[23, 36.5], [13.6, 41.6], 4.3, 3.9];
const suitD = (x, y) => {
  const capsule = ([[ax, ay], [bx, by], r0, r1]) => {
    const dx = bx - ax;
    const dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy) - (r0 + (r1 - r0) * t);
  };
  return Math.min(sdPoly(x, y, jacket), capsule(sleeveR), capsule(sleeveL));
};
add((x, y) => {
  const d = suitD(x, y);
  if (d > 0) return null;
  if (d > -0.8) return SUIT_RIM;
  const e = 0.6;
  const gx = suitD(x + e, y) - suitD(x - e, y);
  const gy = suitD(x, y + e) - suitD(x, y - e);
  const gl = Math.hypot(gx, gy) || 1;
  const k = (gx / gl) * LIGHT[0] + (gy / gl) * LIGHT[1];
  return rgb(k > 0.5 ? SUIT[2] : k > -0.4 ? SUIT[1] : SUIT[0]);
});

// The briefcase: leather, brass corners and latches, a handle, and light leaking out of the lid.
const CASE = { x0: 66, x1: 92, y0: 14, y1: 27, crack: 19.4 };
add((x, y) => {
  // brass latches
  for (const lx of [72.5, 85.5]) if (x > lx - 1.3 && x < lx + 1.3 && y > 17.4 && y < 22.2) return x < lx ? rgb('ffe08a') : GOLD;
  return null;
});
add((x, y) => (segDist(x, y, 75.5, 14.6, 75.5, 11.8) < 0.65 || segDist(x, y, 83.5, 14.6, 83.5, 11.8) < 0.65 || segDist(x, y, 75.5, 11.8, 83.5, 11.8) < 0.65 ? rgb('3d2711') : null));
add((x, y) => {
  if (x < CASE.x0 || x > CASE.x1 || y < CASE.y0 || y > CASE.y1) return null;
  const dxEdge = Math.min(x - CASE.x0, CASE.x1 - x);
  const dyEdge = Math.min(y - CASE.y0, CASE.y1 - y);
  if (dxEdge < 1.8 && dyEdge < 1.8) return GOLD; // corners
  if (dxEdge < 0.9 || dyEdge < 0.9) return rgb('3d2711'); // outline
  if (Math.abs(y - CASE.crack) < 0.6) return GLOW; // the light
  if (Math.abs(y - CASE.crack) < 1.1) return GLOW2;
  if (y < CASE.crack) return y < CASE.y0 + 2.6 ? rgb(LEATHER[3]) : rgb(LEATHER[2]); // lid
  return y > CASE.y1 - 2.6 ? rgb(LEATHER[0]) : rgb(LEATHER[1]); // body
});
// Rays from the lid, behind the case.
for (const deg of [-176, -156, -136, -116, -96, -76, -56, -36, -16, 4]) {
  const a = (deg * Math.PI) / 180;
  const len = 23 + (Math.abs(deg) % 3) * 3;
  const cx = 79;
  const cy = CASE.crack;
  const tri = [
    [cx + Math.cos(a + Math.PI / 2) * 2.2, cy + Math.sin(a + Math.PI / 2) * 2.2],
    [cx + Math.cos(a) * len, cy + Math.sin(a) * len],
    [cx + Math.cos(a - Math.PI / 2) * 2.2, cy + Math.sin(a - Math.PI / 2) * 2.2],
  ];
  add((x, y) => (inPoly(x, y, tri) ? (Math.abs(deg) % 44 < 22 ? GLOW2 : GLOW) : null));
}

// Tentacles under the jacket, back to front.
const legs = [
  tube([[22, 41], [16, 47], [8, 49], [3.5, 45], [4.5, 41]], 4.2, 1.2, 1),
  tube([[29, 42], [25, 49.5], [17, 51.2], [12, 48.8]], 4.4, 1.3, -1),
  tube([[36, 42], [35, 48.5], [30, 51.2], [25, 50]], 4.4, 1.3, -1),
  tube([[44, 42], [46, 48.5], [51, 51.2], [56, 50]], 4.4, 1.3, 1),
  tube([[51, 42], [56, 49.5], [64, 51.2], [69, 48.8]], 4.4, 1.3, 1),
  tube([[58, 41], [64, 47], [72, 49], [76.5, 45], [75.5, 41]], 4.2, 1.2, -1),
];
for (const leg of legs) add(orangeTube(leg));

// ---------------------------------------------------------------------------------------------- rasterize

const px = []; // { rgb, alpha } per pixel
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const sum = [0, 0, 0];
    let n = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const fx = x + (sx + 0.5) / SS;
        const fy = y + (sy + 0.5) / SS;
        let c = null;
        for (const layer of layers) if ((c = layer(fx, fy))) break;
        if (c) {
          sum[0] += c[0];
          sum[1] += c[1];
          sum[2] += c[2];
          n++;
        }
      }
    }
    px.push({ rgb: n ? sum.map((v) => v / n) : [0, 0, 0], alpha: n / (SS * SS) });
  }
}

// ---------------------------------------------------------------------------------------------- characters

const mean = (list) => [0, 1, 2].map((k) => list.reduce((s, c) => s + c[k], 0) / list.length);
const dist = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
const hex = (c) => c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const QUADRANT = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█';
const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const bits = (m) => [0, 1, 2, 3].filter((q) => m & (1 << q)).length;

/** Same conversion as travolta-art.mjs: quadrant characters in two colors, or flat (a space on a background color). */
function paint(flat) {
  const chars = [];
  const fgs = [];
  const bgs = [];
  const cells = [];
  for (let row = 0; row < ROWS; row++) {
    let line = '';
    let fgLine = '';
    let bgLine = '';
    for (let col = 0; col < COLS; col++) {
      const quad = [0, 1, 2, 3].map((q) => px[(row * 2 + (q >> 1)) * W + col * 2 + (q & 1)]);
      const solid = quad.map((p) => p.alpha >= 0.5);
      let best = { mask: 0, fg: null, bg: null };
      if (flat) {
        const on = quad.filter((_, q) => solid[q]);
        if (on.length >= 2) best = { mask: 0, fg: null, bg: mean(on.map((p) => p.rgb)) };
      } else if (solid.every((s) => !s)) {
        // nothing: the terminal's own background
      } else if (solid.some((s) => !s)) {
        const want = solid.reduce((m, s, q) => (s ? m | (1 << q) : m), 0);
        const mask = ALL.reduce((b, m) => (bits(m ^ want) < bits(b ^ want) ? m : b), ALL[0]);
        best = { mask, fg: mean(quad.filter((_, q) => solid[q]).map((p) => p.rgb)), bg: null };
      } else {
        let bestErr = Infinity;
        for (const mask of ALL) {
          const on = quad.filter((_, q) => mask & (1 << q)).map((p) => p.rgb);
          const off = quad.filter((_, q) => !(mask & (1 << q))).map((p) => p.rgb);
          const fg = mean(on);
          const bg = off.length ? mean(off) : fg;
          const e = on.reduce((s, c) => s + dist(c, fg), 0) + off.reduce((s, c) => s + dist(c, bg), 0);
          if (e < bestErr) {
            bestErr = e;
            best = { mask, fg, bg: off.length ? bg : null };
          }
        }
      }
      line += QUADRANT[best.mask];
      fgLine += best.fg ? hex(best.fg) : '------';
      bgLine += best.bg ? hex(best.bg) : '------';
      cells.push(best);
    }
    chars.push(line);
    fgs.push(fgLine);
    bgs.push(bgLine);
  }
  return { chars, fgs, bgs, cells };
}
const color = paint(false);
const flat = paint(true);

const list = (lines) => `[\n${lines.map((l) => `  '${l}',`).join('\n')}\n]`;
fs.writeFileSync(
  path.join(root, 'packages', 'kit', 'src', 'ui', 'octopus-art.ts'),
  `// Generated by scripts/octopus-art.mjs. Do not edit by hand.

/** The Pulp Fiction octopus (\`pf g\`, \`pf repo commit\`): one quadrant character per cell, one string per terminal row. */
export const OCTOPUS_CHARS: string[] = ${list(color.chars)};

/** The same picture as spaces on background colors, for terminals that draw block characters unevenly. */
export const OCTOPUS_HALF_CHARS: string[] = ${list(flat.chars)};
export const OCTOPUS_HALF_FG: string[] = ${list(flat.fgs)};
export const OCTOPUS_HALF_BG: string[] = ${list(flat.bgs)};

/** Per cell, the foreground as 6 hex digits (RGB); ------ means none. */
export const OCTOPUS_FG: string[] = ${list(color.fgs)};

/** Per cell, the background as 6 hex digits (RGB); ------ means the terminal's own. */
export const OCTOPUS_BG: string[] = ${list(color.bgs)};
`,
);

// ---------------------------------------------------------------------------------------------- preview

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function writePng(file, w, h, data) {
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), body])));
    return Buffer.concat([len, Buffer.from(type), body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) data.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

if (pngOut) {
  const S = 8;
  const BG = [13, 17, 23];
  const pw = W * S;
  const ph = H * S;
  const buf = Buffer.alloc(pw * 2 * ph * 3);
  const put = (x, y, c) => buf.set(c.map((v) => Math.round(v)), (y * pw * 2 + x) * 3);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const p = px[Math.floor(y / S) * W + Math.floor(x / S)];
      put(x, y, p.alpha >= 0.5 ? p.rgb : BG); // the drawing
      const cell = color.cells[Math.floor(y / S / 2) * COLS + Math.floor(x / S / 2)];
      const q = (Math.floor(y / S) & 1) * 2 + (Math.floor(x / S) & 1);
      const on = cell.mask & (1 << q);
      put(pw + x, y, on ? cell.fg : cell.bg || (cell.fg && cell.mask === 0 ? cell.fg : BG)); // what the characters show
    }
  }
  writePng(pngOut, pw * 2, ph, buf);
  console.log(`wrote ${pngOut}`);
}
console.log(`wrote packages/kit/src/ui/octopus-art.ts (${COLS} columns x ${ROWS} rows)`);
