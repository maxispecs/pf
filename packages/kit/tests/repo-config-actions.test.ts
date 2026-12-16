import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ICON_NAME, isSlotId, loadRepoConfig, parseActionOverrides, parseButtonOrder, parseMenuRef, parseMenus, parseWhen } from '../src/config.js';
import { buildStack, parseBuildStack } from '../src/version.js';
import { json, mkRepo } from './helpers.js';

test('a custom command reads its icon and featured flag, and drops a bad icon name', () => {
  const root = mkRepo({
    'pulpfixer.json': json({
      commands: {
        seed: { run: './seed.sh', icon: 'database', featured: true },
        bad: { run: 'x', icon: 'Not An Icon', featured: 'yes' },
        plain: 'echo hi',
      },
    }),
  });
  const { commands } = loadRepoConfig(root);
  assert.equal(commands.seed?.icon, 'database');
  assert.equal(commands.seed?.featured, true);
  assert.equal(commands.bad?.icon, undefined);
  assert.equal(commands.bad?.featured, undefined);
  assert.equal(commands.plain?.icon, undefined);
});

test('the actions section keeps well-formed overrides only', () => {
  const root = mkRepo({
    'pulpfixer.json': json({
      actions: {
        install: { featured: false },
        'deploy:staging': { icon: 'cloud-upload', featured: true },
        junk: 'text',
        empty: {},
        wrong: { featured: 'no', icon: 'BAD' },
      },
    }),
  });
  assert.deepEqual(loadRepoConfig(root).actions, {
    install: { featured: false },
    'deploy:staging': { icon: 'cloud-upload', featured: true },
  });
});

test('menu is a short name; an override of "" leaves the menu, a bad name is ignored', () => {
  assert.equal(parseMenuRef('services'), 'services');
  assert.equal(parseMenuRef('  apps  '), 'apps');
  assert.equal(parseMenuRef(''), '');
  assert.equal(parseMenuRef('   '), '');
  assert.equal(parseMenuRef('Not A Name'), undefined);
  assert.equal(parseMenuRef(true), undefined);
  const root = mkRepo({
    'pulpfixer.json': json({
      commands: {
        admin: { run: 'pnpm --filter admin dev', menu: 'services' },
        web: { run: 'pnpm --filter web dev', menu: '' },
        bad: { run: 'x', menu: 'Bad Name' },
      },
      actions: {
        admin: { menu: '' },
        doc: { menu: 'services' },
        dev: { menu: 'nope name' },
        build: { featured: true },
      },
      menus: {
        services: { label: 'Services', icon: 'server' },
        apps: {},
        'Bad Name': { label: 'no' },
        broken: 'text',
        junk: { label: 'has\nnewline', icon: 'NOT' },
      },
    }),
  });
  const cfg = loadRepoConfig(root);
  assert.equal(cfg.commands.admin?.menu, 'services');
  assert.equal(cfg.commands.web?.menu, undefined);
  assert.equal(cfg.commands.bad?.menu, undefined);
  assert.deepEqual(cfg.actions, {
    admin: { menu: '' },
    doc: { menu: 'services' },
    build: { featured: true },
  });
  assert.deepEqual(cfg.menus, {
    services: { label: 'Services', icon: 'server' },
    apps: {},
    junk: {},
  });
  assert.equal(parseMenus([]), undefined);
  assert.equal(parseMenus({}), undefined);
});

test('menus keep items and promoteSingle, and buttonOrder drops a bad id', () => {
  assert.equal(isSlotId('repo:commit'), true);
  assert.equal(isSlotId('name:pipe:dry-run'), true);
  assert.equal(isSlotId('Bad'), false);
  assert.equal(isSlotId('a--b'), false);
  assert.equal(isSlotId('a:'), false);
  assert.deepEqual(parseButtonOrder(['dev', 'nope name', 'dev', 'git:push', 3, 'git']), ['dev', 'git:push', 'git']);
  assert.equal(parseButtonOrder([]), undefined);
  assert.equal(parseButtonOrder('dev'), undefined);
  const root = mkRepo({
    'pulpfixer.json': json({
      buttonOrder: ['build', 'Bad', 'doc'],
      menus: {
        git: { label: 'Git', icon: 'source-control', items: ['repo:commit', 'nope', 'git:push'], promoteSingle: true },
        apps: { promoteSingle: 'yes', items: [] },
        docs: { promoteSingle: false },
      },
    }),
  });
  const cfg = loadRepoConfig(root);
  assert.deepEqual(cfg.buttonOrder, ['build', 'doc']);
  assert.deepEqual(cfg.menus, {
      git: { label: 'Git', icon: 'source-control', items: ['repo:commit', 'nope', 'git:push'], promoteSingle: true },
    apps: {},
    docs: { promoteSingle: false },
  });
});

test('no actions section means no actions key', () => {
  assert.equal(loadRepoConfig(mkRepo({ 'pulpfixer.json': json({}) })).actions, undefined);
  assert.equal(parseActionOverrides([]), undefined);
  assert.equal(parseActionOverrides({ a: {} }), undefined);
});

test('when is a name or a list, unknown names are dropped, and [] is kept (always show)', () => {
  assert.deepEqual(parseWhen('unpushed'), ['unpushed']);
  assert.deepEqual(parseWhen([' changes ', 'pfBehind', 'changes', 'nope', 3]), ['changes', 'pfBehind']);
  assert.deepEqual(parseWhen([]), []);
  assert.deepEqual(parseWhen('nope'), []);
  assert.equal(parseWhen(true), undefined);
  assert.equal(parseWhen(undefined), undefined);
});

test('an action override and a custom command read when', () => {
  const root = mkRepo({
    'pulpfixer.json': json({
      commands: { seed: { run: './seed.sh', when: 'changes' }, plain: { run: 'x', when: 5 } },
      actions: { 'git:push': { when: [] }, cycle: { when: ['pfBehind', 'bad'] }, dev: { when: 'bad' } },
    }),
  });
  const cfg = loadRepoConfig(root);
  assert.deepEqual(cfg.commands.seed?.when, ['changes']);
  assert.equal(cfg.commands.plain?.when, undefined);
  assert.deepEqual(cfg.actions, { 'git:push': { when: [] }, cycle: { when: ['pfBehind'] }, dev: { when: [] } });
});

test('buildStack reads dist/build-info.json and is null without a good one', () => {
  const root = mkRepo({ 'dist/build-info.json': json({ stack: '3.47' }) });
  assert.equal(buildStack(root), '3.47');
  assert.equal(buildStack(mkRepo({})), null);
  assert.equal(buildStack(mkRepo({ 'dist/build-info.json': 'nope' })), null);
  assert.equal(parseBuildStack(json({ stack: 'v3' })), null);
  assert.equal(parseBuildStack(json({ stack: 3 })), null);
  assert.equal(parseBuildStack(null), null);
});

test('ICON_NAME accepts codicon names only', () => {
  for (const ok of ['rocket', 'cloud-upload', 'debug-start', 'x2']) assert.ok(ICON_NAME.test(ok), ok);
  for (const bad of ['', 'Rocket', 'a b', '-a', 'a-', 'a--b', '$(rocket)', 'a/b']) assert.ok(!ICON_NAME.test(bad), bad);
});
