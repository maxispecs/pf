import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '@pulpfixer/kit/context';
import { actionsDocument } from '../src/commands/actions.js';
import { entriesFor } from '../src/menu.js';
import { json, mkRepo } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'src', 'bin', 'pf.ts');
const loader = path.join(root, '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');

function pf(cwd: string, ...args: string[]) {
  const env = { ...process.env, NO_COLOR: '1', PF_NO_UPDATE_CHECK: '1', PF_HOME: mkRepo({}) };
  const r = spawnSync(process.execPath, ['--conditions=source', '--import', loader, entry, ...args], { cwd, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const CONFIG = {
  commands: {
    hello: 'echo hello-plain',
    data: {
      description: 'Data tools',
      icon: 'database',
      commands: {
        fetch: { run: 'echo fetched', description: 'Fetch it', featured: true },
        say: { run: 'echo said' },
        deep: { commands: { one: { run: 'echo deep-one', icon: 'zap' } } },
      },
    },
  },
};

const repo = () => mkRepo({ '.git/HEAD': '', 'package.json': json({ name: 'demo' }), 'pulpfixer.json': json(CONFIG) });

test('pf <toolset> <tool> runs the tool with its arguments, at any depth', () => {
  const dir = repo();
  const a = pf(dir, 'data', 'fetch');
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /fetched/);
  const b = pf(dir, 'data', 'say', 'more');
  assert.match(b.out, /said more/);
  const c = pf(dir, 'data', 'deep', 'one');
  assert.match(c.out, /deep-one/);
  assert.match(pf(dir, 'hello').out, /hello-plain/);
});

test('without a terminal a toolset lists its tools, and an unknown tool is a usage error', () => {
  const dir = repo();
  const list = pf(dir, 'data');
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /pf data fetch/);
  assert.match(list.out, /pf data say/);
  assert.match(list.out, /pf data deep/);
  const bad = pf(dir, 'data', 'nope');
  assert.equal(bad.code, 2);
  assert.match(bad.err, /no tool "nope"/);
  assert.match(bad.err, /fetch/);
});

test('the menu has one entry for a toolset, which holds its tools', () => {
  const ctx = buildContext(repo());
  const set = entriesFor(ctx).find((e) => e.name === 'data');
  assert.ok(set);
  assert.equal(set.cli, 'pf data');
  assert.equal(set.icon, 'database');
  assert.equal(set.detail, '3 tools');
  assert.ok(!entriesFor(ctx).some((e) => e.name === 'fetch'));
});

test('pf actions lists the tools as <set>:<tool> under a menu named like the toolset', () => {
  const doc = actionsDocument(buildContext(repo()), true);
  const fetch = doc.actions.find((a) => a.id === 'data:fetch');
  assert.deepEqual(fetch?.argv, ['data', 'fetch']);
  assert.equal(fetch?.menu, 'data');
  assert.equal(fetch?.featured, true);
  assert.equal(fetch?.icon, 'database');
  const say = doc.actions.find((a) => a.id === 'data:say');
  assert.equal(say?.featured, false);
  const one = doc.actions.find((a) => a.id === 'data:deep:one');
  assert.deepEqual(one?.argv, ['data', 'deep', 'one']);
  assert.equal(one?.menu, 'data-deep');
  assert.equal(one?.icon, 'zap');
  assert.ok(doc.menus?.some((m) => m.id === 'data' && m.icon === 'database'));
  assert.ok(doc.menus?.some((m) => m.id === 'data-deep'));
});

test('an actions override beats the toolset menu', () => {
  const dir = mkRepo({
    '.git/HEAD': '',
    'package.json': json({ name: 'demo' }),
    'pulpfixer.json': json({ ...CONFIG, actions: { 'data:say': { menu: '' }, 'data:fetch': { menu: 'other' } } }),
  });
  const doc = actionsDocument(buildContext(dir), true);
  assert.equal(doc.actions.find((a) => a.id === 'data:say')?.menu, undefined);
  assert.equal(doc.actions.find((a) => a.id === 'data:fetch')?.menu, 'other');
});
