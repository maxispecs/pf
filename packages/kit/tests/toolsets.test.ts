import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listTools, loadRepoConfig, parseCommandTree, resolveCustom } from '../src/config.js';
import { json, mkRepo } from './helpers.js';

const tree = {
  hello: 'echo hi',
  data: {
    description: 'Data tools',
    icon: 'database',
    commands: {
      fetch: { run: 'pnpm start fetch', description: 'Fetch it' },
      clean: 'rm -rf out',
      deep: { commands: { one: 'echo 1', two: { commands: { three: 'echo 3', four: { commands: { five: 'echo 5' } } } } } },
    },
  },
};

test('a commands entry with commands and no run is a toolset; plain commands stay as they were', () => {
  const root = mkRepo({ 'pulpfixer.json': json({ commands: tree }) });
  const cfg = loadRepoConfig(root);
  assert.deepEqual(Object.keys(cfg.commands), ['hello']);
  assert.equal(cfg.commands.hello?.run, 'echo hi');
  const data = cfg.toolsets?.data;
  assert.equal(data?.description, 'Data tools');
  assert.equal(data?.icon, 'database');
  assert.equal(data?.commands.fetch?.run, 'pnpm start fetch');
  assert.equal(data?.commands.clean?.run, 'rm -rf out');
});

test('nesting stops at three levels and a bad entry is dropped', () => {
  const { toolsets } = parseCommandTree(tree);
  const deep = toolsets.data!.toolsets.deep!;
  assert.equal(deep.commands.one?.run, 'echo 1');
  const two = deep.toolsets.two!;
  assert.equal(two.commands.three?.run, 'echo 3');
  // data (1) > deep (2) > two (3) > four would be level 4
  assert.equal(two.toolsets.four, undefined);

  const dirty = parseCommandTree({
    ok: { commands: { a: 'x' } },
    BadName: { commands: { a: 'x' } },
    empty: 42,
    set: { run: 'x', commands: { a: 'y' } },
    inner: { commands: { 'Bad Name': 'x', good: 'y', __proto__: 'z' } },
  });
  assert.deepEqual(Object.keys(dirty.toolsets).sort(), ['inner', 'ok']);
  assert.equal(dirty.commands.set?.run, 'x');
  assert.deepEqual(Object.keys(dirty.toolsets.inner!.commands), ['good']);
});

test('resolveCustom walks a command line through commands and toolsets', () => {
  const cfg = parseCommandTree(tree);
  const c = { commands: cfg.commands, toolsets: cfg.toolsets };
  assert.equal(resolveCustom(c, [])?.kind, undefined);
  assert.equal(resolveCustom(c, ['nope']), null);

  const hello = resolveCustom(c, ['hello', '--x']);
  assert.ok(hello?.kind === 'command');
  assert.deepEqual(hello.path, ['hello']);
  assert.deepEqual(hello.rest, ['--x']);

  const set = resolveCustom(c, ['data']);
  assert.ok(set?.kind === 'toolset');
  assert.deepEqual(set.path, ['data']);
  assert.equal(resolveCustom(c, ['data', '--json'])?.kind, 'toolset');

  const fetch = resolveCustom(c, ['data', 'fetch', 'a', '--b']);
  assert.ok(fetch?.kind === 'command');
  assert.deepEqual(fetch.path, ['data', 'fetch']);
  assert.deepEqual(fetch.rest, ['a', '--b']);

  const three = resolveCustom(c, ['data', 'deep', 'two', 'three']);
  assert.ok(three?.kind === 'command');
  assert.deepEqual(three.path, ['data', 'deep', 'two', 'three']);

  const inner = resolveCustom(c, ['data', 'deep']);
  assert.ok(inner?.kind === 'toolset');
  assert.deepEqual(inner.path, ['data', 'deep']);

  const missing = resolveCustom(c, ['data', 'nope']);
  assert.ok(missing?.kind === 'missing');
  assert.equal(missing.name, 'nope');
  assert.deepEqual(missing.path, ['data']);
});

test('names that are properties of Object.prototype are not commands', () => {
  const c = parseCommandTree(tree);
  assert.equal(resolveCustom(c, ['constructor']), null);
  assert.equal(resolveCustom(c, ['data', 'toString'])?.kind, 'missing');
});

test('listTools lists every tool with its id and toolset path', () => {
  const tools = listTools(parseCommandTree(tree));
  assert.deepEqual(
    tools.map((t) => t.id),
    ['data:fetch', 'data:clean', 'data:deep:one', 'data:deep:two:three'],
  );
  assert.deepEqual(tools[2]!.toolset, ['data', 'deep']);
});
