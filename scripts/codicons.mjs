#!/usr/bin/env node
// Copies the codicon font and its name -> code point table into the pulpfixer service, so the window switcher can draw a
// repo's `bgTone.icon` (a codicon name) where the repo has no logo image.
//
//   node scripts/codicons.mjs          writes packages/plugin-system/assets/service/codicon.ttf (copied into the app's
//                                      Contents/Resources) and packages/plugin-system/assets/codicons.json
//   node scripts/codicons.mjs --check  exits 1 when either file is out of date (no write)
//
// Source: the `@vscode/codicons` dev dependency of the pulpfixer extension (run `pnpm install` first). The font is
// CC-BY-4.0, (c) Microsoft; the stylesheet's `.codicon-<name>:before { content: "\eb44" }` rules give the table.
// No dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'packages/ext-pulpfixer-vscode/node_modules/@vscode/codicons/dist');
const outFont = path.join(root, 'packages/plugin-system/assets/service/codicon.ttf');
const outTable = path.join(root, 'packages/plugin-system/assets/codicons.json');
const check = process.argv.includes('--check');

const css = fs.readFileSync(path.join(dist, 'codicon.css'), 'utf8');
const table = {};
for (const m of css.matchAll(/\.codicon-([a-z0-9-]+)::?before\s*\{\s*content:\s*"\\([0-9a-fA-F]+)"/g)) {
  table[m[1]] = parseInt(m[2], 16);
}
const names = Object.keys(table).sort();
if (!names.length) {
  console.error('no codicon rules found in ' + path.join(dist, 'codicon.css'));
  process.exit(1);
}
const json = JSON.stringify(Object.fromEntries(names.map((n) => [n, table[n]]))) + '\n';
const font = fs.readFileSync(path.join(dist, 'codicon.ttf'));

const same = (file, data) => fs.existsSync(file) && Buffer.compare(fs.readFileSync(file), Buffer.from(data)) === 0;
if (check) {
  const stale = [[outFont, font], [outTable, json]].filter(([f, d]) => !same(f, d)).map(([f]) => path.relative(root, f));
  if (stale.length) {
    console.error('out of date: ' + stale.join(', ') + ' (run node scripts/codicons.mjs)');
    process.exit(1);
  }
  process.exit(0);
}
fs.writeFileSync(outFont, font);
fs.writeFileSync(outTable, json);
console.log(`${names.length} icons -> ${path.relative(root, outTable)}, font -> ${path.relative(root, outFont)}`);
