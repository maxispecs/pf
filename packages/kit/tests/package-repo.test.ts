import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectPackageRepo } from '../src/detect/package-repo.js';
import { json, mkRepo } from './helpers.js';

const pipePkg = {
  name: '@pulpfixer/pipe-kitsdna',
  exports: { '.': { source: './src/index.ts', default: './dist/index.js' } },
};

test('a pipe package is recognized, with its command name, build and source', () => {
  const dir = mkRepo({ 'package.json': json(pipePkg) });
  const found = detectPackageRepo(dir);
  assert.ok(found);
  assert.equal(found.kind, 'pipe');
  assert.equal(found.packageName, '@pulpfixer/pipe-kitsdna');
  assert.equal(found.name, 'kitsdna');
  assert.equal(found.dir, dir);
  assert.equal(found.entry, './dist/index.js');
  assert.equal(found.srcDir, 'src');
});

test('a query package is recognized the same way', () => {
  const dir = mkRepo({ 'package.json': json({ name: '@pulpfixer/query-revrec', main: 'lib/index.js' }) });
  const found = detectPackageRepo(dir)!;
  assert.equal(found.kind, 'query');
  assert.equal(found.name, 'revrec');
  assert.equal(found.entry, 'lib/index.js');
  assert.equal(found.srcDir, 'src');
});

test('the entry prefers import, then default, and falls back to index.js', () => {
  const withImport = mkRepo({
    'package.json': json({ name: '@pulpfixer/pipe-a', exports: { '.': { import: './build/mod.js', default: './other.js' } } }),
  });
  assert.equal(detectPackageRepo(withImport)!.entry, './build/mod.js');
  const bare = mkRepo({ 'package.json': json({ name: '@pulpfixer/query-b' }) });
  assert.equal(detectPackageRepo(bare)!.entry, 'index.js');
  const nested = mkRepo({
    'package.json': json({ name: '@pulpfixer/pipe-c', exports: { '.': { source: './lib/app.ts', default: './dist/app.js' } } }),
  });
  assert.equal(detectPackageRepo(nested)!.srcDir, 'lib');
});

test('anything else is not a pipe or query package', () => {
  assert.equal(detectPackageRepo(mkRepo({})), null);
  assert.equal(detectPackageRepo(mkRepo({ 'package.json': json({ name: 'demo' }) })), null);
  assert.equal(detectPackageRepo(mkRepo({ 'package.json': json({ name: '@other/pipe-demo' }) })), null);
  assert.equal(detectPackageRepo(mkRepo({ 'package.json': json({ name: '@pulpfixer/plugin-db' }) })), null);
  assert.equal(detectPackageRepo(mkRepo({ 'package.json': '{ not json' })), null);
});
