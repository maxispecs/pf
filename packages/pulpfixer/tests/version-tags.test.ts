import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { packagedSkillFile } from '../src/skills/packages.js';

// The ver CLI the skill ships (what pf runs and copies into repos): `tag` and `untag`.
const CLI = packagedSkillFile('version', 'scripts/version.mjs') as string;

function repo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ver-tag-'));
  const entry = (version: string) => ({ version, since: '2026-11-01', type: 'node' });
  for (const name of ['kit', 'aws']) {
    fs.mkdirSync(path.join(root, 'packages', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages', name, 'package.json'), `{ "name": "@x/${name}", "version": "1.0.0" }\n`);
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{ "name": "root", "version": "1.0.0" }\n');
  fs.writeFileSync(
    path.join(root, 'versions.json'),
    `${JSON.stringify({ stack: { version: '1.0', since: '2026-11-01' }, packages: { 'packages/aws': entry('1.0'), 'packages/kit': entry('1.0') } }, null, 2)}\n`,
  );
  return root;
}

function ver(root: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, '--root', root, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const read = (root: string) => JSON.parse(fs.readFileSync(path.join(root, 'versions.json'), 'utf8'));

test('tag sets, replaces and clears the label of the stack and of packages', () => {
  const root = repo();
  assert.equal(ver(root, 'tag', 'kit', 'stable').code, 0);
  assert.equal(read(root).packages['packages/kit'].tag, 'stable');
  assert.equal(read(root).packages['packages/kit'].version, '1.0');
  assert.equal(read(root).packages['packages/kit'].since, '2026-11-01');
  assert.equal(read(root).packages['packages/aws'].tag, undefined);

  assert.equal(ver(root, 'tag', 'stack', 'on staging').code, 0);
  assert.equal(read(root).stack.tag, 'on staging');
  assert.equal(read(root).stack.version, '1.0');

  const again = ver(root, 'tag', 'packages/kit', 'stable');
  assert.equal(again.code, 0);
  assert.match(again.out, /already "stable"/);
  const replaced = ver(root, 'tag', 'packages/kit', 'rc');
  assert.match(replaced.out, /"stable" -> "rc"/);
  assert.equal(read(root).packages['packages/kit'].tag, 'rc');

  const removed = ver(root, 'untag', 'kit', 'stack', 'aws');
  assert.equal(removed.code, 0);
  assert.match(removed.out, /removed "rc"/);
  assert.match(removed.out, /had no tag/);
  assert.equal('tag' in read(root).packages['packages/kit'], false);
  assert.equal('tag' in read(root).stack, false);
});

test('a bump drops the tag of the entries it changes and keeps the others', () => {
  const root = repo();
  assert.equal(ver(root, 'tag', 'kit', 'stable').code, 0);
  assert.equal(ver(root, 'tag', 'aws', 'stable').code, 0);
  assert.equal(ver(root, 'tag', 'stack', 'release').code, 0);

  assert.equal(ver(root, 'bump', 'kit', 'minor', '--no-hooks').code, 0);
  const doc = read(root);
  assert.equal(doc.packages['packages/kit'].version, '1.1');
  assert.equal('tag' in doc.packages['packages/kit'], false);
  assert.equal(doc.packages['packages/aws'].tag, 'stable');
  // The package bump raised the stack minor, so the stack's label went too.
  assert.equal(doc.stack.version, '1.1');
  assert.equal('tag' in doc.stack, false);

  // A tag set after the bump labels the new version and survives sync.
  assert.equal(ver(root, 'tag', 'kit', 'new').code, 0);
  assert.equal(ver(root, 'sync', '--no-hooks').code, 0);
  assert.equal(read(root).packages['packages/kit'].tag, 'new');
});

test('tag refuses bad input and writes nothing on a dry run', () => {
  const root = repo();
  const before = fs.readFileSync(path.join(root, 'versions.json'), 'utf8');
  for (const args of [
    ['tag', 'kit'],
    ['tag', 'kit', ''],
    ['tag', 'kit', '  padded '],
    ['tag', 'kit', 'a\tb'],
    ['tag', 'kit', 'x'.repeat(41)],
    ['tag', 'missing', 'stable'],
    ['tag', 'kit', 'a', 'b'],
    ['untag'],
    ['untag', 'missing'],
  ]) {
    const r = ver(root, ...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, /error:/);
  }
  assert.equal(ver(root, 'tag', 'kit', 'x'.repeat(40)).code, 0);
  fs.writeFileSync(path.join(root, 'versions.json'), before);
  assert.equal(ver(root, 'tag', 'kit', 'stable', '--dry-run').code, 0);
  assert.equal(ver(root, 'untag', 'stack', '--dry-run').code, 0);
  assert.equal(fs.readFileSync(path.join(root, 'versions.json'), 'utf8'), before);
});

test('a malformed tag in versions.json stops the CLI', () => {
  for (const bad of [3, '', ' x', 'x'.repeat(41), 'a\nb']) {
    const root = repo();
    const doc = read(root);
    doc.packages['packages/kit'].tag = bad;
    fs.writeFileSync(path.join(root, 'versions.json'), JSON.stringify(doc));
    assert.equal(ver(root, 'list').code, 1, JSON.stringify(bad));
  }
  const root = repo();
  const doc = read(root);
  doc.stack.tag = 7;
  fs.writeFileSync(path.join(root, 'versions.json'), JSON.stringify(doc));
  assert.equal(ver(root, 'list').code, 1);
});

test('list shows a TAG column only once a tag exists, and --json carries tag', () => {
  const root = repo();
  assert.doesNotMatch(ver(root, 'list').out, /TAG/);
  let json = JSON.parse(ver(root, 'list', '--json').out);
  assert.equal(json.stack.tag, null);
  assert.deepEqual(json.packages.map((p: { tag: string | null }) => p.tag), [null, null]);

  assert.equal(ver(root, 'tag', 'kit', 'stable').code, 0);
  assert.match(ver(root, 'list').out, /TAG/);
  assert.match(ver(root, 'list').out, /stable/);
  json = JSON.parse(ver(root, 'list', '--json').out);
  assert.equal(json.packages.find((p: { path: string }) => p.path === 'packages/kit').tag, 'stable');
  assert.equal(json.packages.find((p: { path: string }) => p.path === 'packages/aws').tag, null);
});
