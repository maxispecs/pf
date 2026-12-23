import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { packagedSkillFile } from '../src/skills/packages.js';

// The ver CLI the skill ships: the featured levels (regular, promoted, main).
const CLI = packagedSkillFile('version', 'scripts/version.mjs') as string;
const NAMES = ['api', 'kit', 'web', 'zed'];

function repo(extra: Record<string, unknown> = {}, perPackage: Record<string, Record<string, unknown>> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ver-feat-'));
  const packages: Record<string, unknown> = {};
  for (const name of NAMES) {
    fs.mkdirSync(path.join(root, 'packages', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages', name, 'package.json'), `{ "name": "@x/${name}", "version": "1.0.0" }\n`);
    packages[`packages/${name}`] = { version: '1.0', since: '2026-11-01', type: 'node', ...perPackage[name] };
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{ "name": "root", "version": "1.0.0" }\n');
  fs.writeFileSync(
    path.join(root, 'versions.json'),
    `${JSON.stringify({ stack: { version: '1.0', since: '2026-11-01' }, packages, ...extra }, null, 2)}\n`,
  );
  return root;
}

function ver(root: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, '--root', root, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const read = (root: string) => JSON.parse(fs.readFileSync(path.join(root, 'versions.json'), 'utf8'));
const listed = (root: string) => JSON.parse(ver(root, 'list', '--json').out);
const paths = (root: string) => listed(root).packages.map((p: { path: string }) => p.path.replace('packages/', ''));

test('feature sets a level on the package and unfeature clears it', () => {
  const root = repo();
  assert.equal(ver(root, 'feature', 'kit').code, 0);
  assert.equal(read(root).packages['packages/kit'].featured, 'regular');
  assert.equal(ver(root, 'feature', '--level', 'promoted', 'web').code, 0);
  assert.equal(read(root).packages['packages/web'].featured, 'promoted');
  assert.equal(ver(root, 'feature', '--level=main', 'api').code, 0);
  assert.equal(read(root).packages['packages/api'].featured, 'main');
  assert.equal('featured' in read(root), false);
  assert.equal(ver(root, 'unfeature', 'kit', 'web').code, 0);
  assert.equal(read(root).packages['packages/kit'].featured, undefined);
  assert.equal(read(root).packages['packages/web'].featured, undefined);
  assert.match(ver(root, 'unfeature', 'kit').out, /not featured/);
});

test('several packages can be main: a new main leaves the others alone', () => {
  const root = repo({}, { api: { featured: 'main' } });
  const r = ver(root, 'feature', '--level', 'main', 'web');
  assert.equal(r.code, 0);
  assert.equal(read(root).packages['packages/web'].featured, 'main');
  assert.equal(read(root).packages['packages/api'].featured, 'main');
  assert.equal(ver(root, 'feature', '--level', 'main', 'kit', 'zed').code, 0);
  for (const name of ['api', 'kit', 'web', 'zed']) assert.equal(read(root).packages[`packages/${name}`].featured, 'main');
  const json = listed(root);
  assert.deepEqual(json.mains, ['packages/api', 'packages/kit', 'packages/web', 'packages/zed']);
  assert.equal(json.main, 'packages/api');
  // With nothing else featured, every main leads and the stack row follows them.
  assert.deepEqual(paths(root), ['api', 'kit', 'web', 'zed']);
  const out = ver(root, 'list').out;
  const rows = out.split('\n').filter((l) => /(◆|^)\s*(stack|packages\/)/.test(l) && !/bump/.test(l));
  assert.match(rows[3]!, /◆ packages\/zed/);
  assert.match(rows[4]!, /stack/);
  const commands = out.split('Bump commands')[1]!.split('\n').filter((l) => / bump (packages\/\w+|stack) minor/.test(l));
  assert.match(commands[3]!, /packages\/zed/);
  assert.match(commands[4]!, /stack/);
});

test('refuses a bad level, --level on unfeature, the stack, and a dry run writes nothing', () => {
  const root = repo();
  const before = fs.readFileSync(path.join(root, 'versions.json'), 'utf8');
  for (const args of [
    ['feature', '--level', 'top', 'kit'],
    ['feature', '--level', 'main', 'stack'],
    ['feature', 'stack'],
    ['unfeature', '--level', 'main', 'kit'],
    ['feature'],
  ]) {
    assert.equal(ver(root, ...args).code, 1, args.join(' '));
  }
  assert.equal(ver(root, 'feature', '--level', 'main', 'kit', '--dry-run').code, 0);
  assert.equal(fs.readFileSync(path.join(root, 'versions.json'), 'utf8'), before);
  assert.equal(ver(repo({}, { kit: { featured: 'huge' } }), 'list').code, 1);
  assert.equal(ver(repo({}, { kit: { featured: 'main' }, web: { featured: 'main' } }), 'list').code, 0);
});

test('order: main, promoted, then each category with its regular packages first', () => {
  const root = repo(
    { categories: { core: {}, extra: {} } },
    {
      api: { category: 'core' },
      kit: { category: 'core', featured: 'regular' },
      web: { category: 'extra', featured: 'promoted' },
      zed: { featured: 'main' },
    },
  );
  assert.deepEqual(paths(root), ['zed', 'web', 'kit', 'api']);
  const json = listed(root);
  assert.equal(json.main, 'packages/zed');
  assert.deepEqual(
    json.packages.map((p: { level: string | null; featured: boolean }) => [p.level, p.featured]),
    [['main', true], ['promoted', true], ['regular', true], [null, false]],
  );

  // The list puts the main package above the stack row, with a glyph per level.
  const rows = ver(root, 'list').out.split('\n').filter((l) => /^\S?\s*(◆|★|☆)?\s*(stack|packages\/)/.test(l));
  assert.match(rows[0]!, /◆ packages\/zed/);
  assert.match(rows[1]!, /stack/);
  assert.match(rows[2]!, /★ packages\/web/);
  assert.match(rows[3]!, /☆ packages\/kit/);
  // The bump commands follow the same order.
  const commands = ver(root, 'list').out.split('Bump commands')[1]!.split('\n').filter((l) => / bump (packages\/\w+|stack) minor/.test(l));
  assert.match(commands[0]!, /packages\/zed/);
  assert.match(commands[1]!, /stack/);
});

test('without categories the regular packages still come first among the rest', () => {
  const root = repo({}, { zed: { featured: 'regular' }, web: { featured: 'promoted' } });
  assert.deepEqual(paths(root), ['web', 'zed', 'api', 'kit']);
});

test('a legacy top-level featured array is read as promoted and dropped on the next write', () => {
  const root = repo({ featured: ['packages/zed', 'packages/api'] }, { zed: { featured: 'main' } });
  const json = listed(root);
  assert.deepEqual(
    json.packages.map((p: { path: string; level: string | null }) => [p.path, p.level]),
    [['packages/zed', 'main'], ['packages/api', 'promoted'], ['packages/kit', null], ['packages/web', null]],
  );
  // Reading changes nothing on disk; the next write migrates.
  assert.deepEqual(read(root).featured, ['packages/zed', 'packages/api']);
  assert.equal(ver(root, 'feature', 'kit').code, 0);
  const doc = read(root);
  assert.equal('featured' in doc, false);
  assert.equal(doc.packages['packages/api'].featured, 'promoted');
  assert.equal(doc.packages['packages/zed'].featured, 'main');
  assert.equal(doc.packages['packages/kit'].featured, 'regular');
  assert.equal(ver(repo({ featured: 'nope' }), 'list').code, 1);
});

test('bumps and init --prune keep the levels', () => {
  const root = repo({}, { kit: { featured: 'promoted' }, web: { featured: 'regular' } });
  assert.equal(ver(root, 'bump', 'kit', 'minor', '--no-hooks').code, 0);
  assert.equal(read(root).packages['packages/kit'].featured, 'promoted');
  fs.rmSync(path.join(root, 'packages', 'web'), { recursive: true });
  assert.equal(ver(root, 'init', '--prune').code, 0);
  assert.equal(read(root).packages['packages/web'], undefined);
  assert.equal(read(root).packages['packages/kit'].featured, 'promoted');
});
