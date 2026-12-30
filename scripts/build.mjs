#!/usr/bin/env node
// Clean dist and compile every package with tsc, in dependency order (kit, plugins, core), then bundle the
// suite extension and package its .vsix (`pf suite enable cursor` installs that file).
import { rmSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsc = path.join(root, 'node_modules', '.bin', 'tsc');
const PACKAGES = ['kit', 'plugin-aws', 'plugin-chrome', 'plugin-cri', 'plugin-csv', 'plugin-db', 'plugin-excel', 'plugin-io', 'plugin-json', 'plugin-mount', 'plugin-mxstudio', 'plugin-pdf', 'plugin-s3', 'plugin-system', 'plugin-yubikey', 'db-postgres', 'db-mysql', 'db-dynamodb', 'io-stella', 'pulpfixer'];

for (const name of PACKAGES) {
  const dir = path.join(root, 'packages', name);
  rmSync(path.join(dir, 'dist'), { recursive: true, force: true });
  const r = spawnSync(tsc, ['-p', dir], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log(`built packages/${name}`);
}
// Stamp the stack version into the pf package (dist is wiped above, so this comes after the loop). An editor
// compares it with a repo's versions.json to tell whether the installed pf is behind (`pf actions --json`).
try {
  const versions = JSON.parse(readFileSync(path.join(root, 'versions.json'), 'utf8'));
  const stack = versions?.stack?.version;
  if (typeof stack === 'string') {
    writeFileSync(path.join(root, 'packages', 'pulpfixer', 'dist', 'build-info.json'), JSON.stringify({ stack }) + '\n');
    console.log(`stamped stack ${stack} into packages/pulpfixer/dist/build-info.json`);
  }
} catch (e) {
  console.warn(`build: no stack stamp (${e.message})`);
}

const bin = path.join(root, 'packages', 'pulpfixer', 'dist', 'bin', 'pf.js');
if (!existsSync(bin)) {
  console.error('build: packages/pulpfixer/dist/bin/pf.js was not produced');
  process.exit(1);
}
chmodSync(bin, 0o755);

const pkg = spawnSync(process.execPath, [path.join(root, 'packages', 'ext-pulpfixer-vscode', 'scripts', 'package.mjs')], { cwd: root, stdio: 'inherit' });
if (pkg.status !== 0) process.exit(pkg.status ?? 1);
console.log('built packages/ext-pulpfixer-vscode (pulpfixer-vscode.vsix)');

// The Likey Chrome extension: bundled into packages/ext-chrome-likey/dist/extension (loaded unpacked in Chrome).
const likey = spawnSync(process.execPath, [path.join(root, 'packages', 'ext-chrome-likey', 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
if (likey.status !== 0) process.exit(likey.status ?? 1);

// The Chrome bridge extension and its native messaging host: packages/ext-chrome-bridge/dist/{extension,host}.
const bridge = spawnSync(process.execPath, [path.join(root, 'packages', 'ext-chrome-bridge', 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
if (bridge.status !== 0) process.exit(bridge.status ?? 1);
