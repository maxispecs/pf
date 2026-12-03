#!/usr/bin/env node
// Build the Likey extension into dist/extension, the folder Chrome loads unpacked.
//
//   node scripts/build.mjs           one build
//   node scripts/build.mjs --watch   rebuild the scripts on change (static files are copied once)
//
// esbuild bundles each entry (the service worker as a module, the page scripts and the injected content script
// as plain scripts); extension/ is copied as it is, with the version of manifest.json stamped from package.json.
// Build tools are dev dependencies only: the extension has no runtime dependency.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build, context } from 'esbuild';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(pkgDir, 'dist', 'extension');
const host = path.join(pkgDir, 'dist', 'host');
const watch = process.argv.includes('--watch');

const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));

/** Chrome wants one to four dot-separated integers. */
export function manifestVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) throw new Error(`package version "${v}" is not major.minor.patch`);
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
}

const common = { bundle: true, target: 'chrome114', logLevel: 'info', legalComments: 'none' };
const entries = [
  { entryPoints: [path.join(pkgDir, 'src', 'background.ts')], outfile: path.join(out, 'background.js'), format: 'esm' },
  { entryPoints: [path.join(pkgDir, 'src', 'content.ts')], outfile: path.join(out, 'content.js'), format: 'iife' },
  { entryPoints: [path.join(pkgDir, 'src', 'popup.ts')], outfile: path.join(out, 'popup.js'), format: 'iife' },
  { entryPoints: [path.join(pkgDir, 'src', 'saved.ts')], outfile: path.join(out, 'saved.js'), format: 'iife' },
  { entryPoints: [path.join(pkgDir, 'src', 'options.ts')], outfile: path.join(out, 'options.js'), format: 'iife' },
  // the native messaging host pf registers for Chrome (dist/host, next to the extension, not inside the folder Chrome loads)
  { entryPoints: [path.join(pkgDir, 'src', 'host', 'main.ts')], outfile: path.join(host, 'likey-host.mjs'), format: 'esm', platform: 'node', target: 'node18' },
];

rmSync(path.join(pkgDir, 'dist'), { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(path.join(pkgDir, 'extension'), out, { recursive: true });
const manifestPath = path.join(out, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.version = manifestVersion(pkg.version);
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

if (watch) {
  for (const e of entries) {
    const ctx = await context({ ...common, ...e });
    await ctx.watch();
  }
  console.log(`watching packages/ext-chrome-likey/src, output ${path.relative(process.cwd(), out)}`);
} else {
  for (const e of entries) await build({ ...common, ...e });
  console.log(`built packages/ext-chrome-likey (load ${path.relative(process.cwd(), out)} unpacked in chrome://extensions)`);
}
