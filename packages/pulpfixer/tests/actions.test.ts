import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRepoConfig } from '@pulpfixer/kit/config';
import { buildContext } from '@pulpfixer/kit/context';
import { suggestions } from '../src/actionlayout.js';
import { actionsDocument, listActions, listMenus, pfLine, setFeatured, setMenu } from '../src/commands/actions.js';
import { json, mkRepo } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'src', 'bin', 'pf.ts');
const loader = path.join(root, '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');

function pf(cwd: string, ...args: string[]) {
  const env = { ...process.env, NO_COLOR: '1', PF_NO_UPDATE_CHECK: '1', PF_HOME: mkRepo({}) };
  const r = spawnSync(process.execPath, ['--conditions=source', '--import', loader, entry, ...args], { cwd, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const SCRIPTS = {
  dev: 'node app.js',
  build: 'tsc',
  'deploy:staging': 'echo staging',
  'publish:staging': 'echo publish',
  docs: 'echo docs',
  'install:local': 'echo install',
};

const repo = (config: unknown = undefined, scripts: Record<string, string> = SCRIPTS) =>
  mkRepo({
    '.git/HEAD': '',
    'package.json': json({ name: 'demo', scripts }),
    'pnpm-lock.yaml': '',
    ...(config === undefined ? {} : { 'pulpfixer.json': json(config) }),
  });

const ids = (dir: string, all = true) => actionsDocument(buildContext(dir), all).actions.map((a) => a.id);

test('deploy, publish and docs are featured by default; run, install and build are not', () => {
  const dir = repo();
  assert.deepEqual(ids(dir, false).sort(), ['deploy:staging', 'doc', 'publish:staging']);
  assert.ok(ids(dir).includes('dev'));
  assert.ok(ids(dir).includes('build'));
  assert.ok(ids(dir).includes('install:local'));
});

test('each action carries the pf arguments that run it and a codicon', () => {
  const byId = Object.fromEntries(listActions(buildContext(repo())).map((a) => [a.id, a]));
  assert.deepEqual(byId['deploy:staging']?.argv, ['deploy', 'staging']);
  assert.deepEqual(byId['install:local']?.argv, ['install', 'local']);
  assert.deepEqual(byId['publish:staging']?.argv, ['publish', 'staging']);
  assert.equal(byId.dev?.icon, 'play');
  assert.equal(byId['deploy:staging']?.icon, 'rocket');
  assert.equal(byId['deploy:staging']?.label, 'Deploy to staging');
});

test('a custom command is featured only when it says so, with its own icon and label', () => {
  const dir = repo({
    commands: {
      seed: { run: './seed.sh', description: 'Seed the database', icon: 'database', featured: true },
      cleanup: './clean.sh',
    },
  });
  const byId = Object.fromEntries(listActions(buildContext(dir)).map((a) => [a.id, a]));
  assert.equal(byId.seed?.featured, true);
  assert.equal(byId.seed?.icon, 'database');
  assert.equal(byId.seed?.label, 'Seed the database');
  assert.deepEqual(byId.seed?.argv, ['seed']);
  assert.equal(byId.cleanup?.featured, false);
  assert.equal(byId.cleanup?.icon, 'terminal');
  assert.equal(byId.cleanup?.label, 'cleanup');
});

test('the actions section beats the defaults and a custom command', () => {
  const dir = repo({
    commands: { seed: { run: 'x', featured: true, icon: 'database' } },
    actions: { 'deploy:staging': { featured: false }, build: { featured: true, icon: 'tools' }, seed: { icon: 'flame' } },
  });
  const byId = Object.fromEntries(listActions(buildContext(dir)).map((a) => [a.id, a]));
  assert.equal(byId['deploy:staging']?.featured, false);
  assert.equal(byId.build?.featured, true);
  assert.equal(byId.build?.icon, 'tools');
  assert.equal(byId.seed?.featured, true);
  assert.equal(byId.seed?.icon, 'flame');
});

test("pf's own commands are listed in any repo, never featured, and can be featured", () => {
  const byId = (dir: string) => Object.fromEntries(listActions(buildContext(dir)).map((a) => [a.id, a]));
  const list = byId(repo());
  assert.deepEqual(list.agent?.argv, ['agent']);
  assert.deepEqual(list.update?.argv, ['update']);
  assert.deepEqual(list['git:status']?.argv, ['git', 'status']);
  for (const id of ['agent', 'troubleshoot', 'repo', 'ver', 'versions', 'doctor', 'update', 'git:status']) {
    assert.equal(list[id]?.featured, false, id);
  }
  // git push is offered before a remote exists (the menu entry needs one), not featured, and keeps its condition
  assert.deepEqual(list['git:push']?.argv, ['git', 'push']);
  assert.equal(list['git:push']?.featured, false);
  assert.deepEqual(list['git:push']?.when, ['unpushed']);
  assert.equal(byId(repo({ actions: { 'git:push': { featured: true }, agent: { featured: true } } }))['git:push']?.featured, true);
  assert.equal(byId(repo({ actions: { agent: { featured: true } } })).agent?.featured, true);
});

test("a git-only action needs the repo's own .git, and a custom command with the same id wins", () => {
  const noGit = mkRepo({ 'package.json': json({ name: 'demo', scripts: SCRIPTS }), 'pnpm-lock.yaml': '' });
  const ids2 = listActions(buildContext(noGit)).map((a) => a.id);
  assert.ok(ids2.includes('agent') && !ids2.includes('git:push') && !ids2.includes('git:status'));
  const dir = repo({ commands: { update: { run: './my-update.sh', description: 'My update' } } });
  const updates = listActions(buildContext(dir)).filter((a) => a.id === 'update');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0]?.argv, ['update']);
  assert.equal(updates[0]?.label, 'My update');
});

test('outside a repo there are no actions', () => {
  assert.deepEqual(listActions(buildContext(mkRepo({}))), []);
});

test('pf actions --json prints the document on stdout only', () => {
  const r = pf(repo(), 'actions', '--json');
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.out);
  assert.equal(doc.schema, 1);
  assert.equal(typeof doc.repo, 'string');
  assert.deepEqual(doc.actions.map((a: { id: string }) => a.id).sort(), ['deploy:staging', 'doc', 'publish:staging']);
  const all = JSON.parse(pf(repo(), 'actions', '--all', '--json').out);
  assert.ok(all.actions.length > doc.actions.length);
});

test('pf actions feature / unfeature write the actions section and keep the rest of the file', () => {
  const dir = repo({ id: 'demo-1', commands: { seed: 'x' } });
  assert.equal(pf(dir, 'actions', 'feature', 'build', 'seed', '--icon', 'package').code, 0);
  assert.equal(pf(dir, 'actions', 'unfeature', 'deploy:staging').code, 0);
  const cfg = loadRepoConfig(dir);
  assert.equal(cfg.id, 'demo-1');
  assert.equal(cfg.commands.seed?.run, 'x');
  assert.deepEqual(cfg.actions, {
    build: { featured: true, icon: 'package' },
    seed: { featured: true, icon: 'package' },
    'deploy:staging': { featured: false },
  });
  const featured = ids(dir, false);
  assert.ok(featured.includes('build') && featured.includes('seed') && !featured.includes('deploy:staging'));
});

test('feature keeps an icon set earlier, and --dry-run writes nothing', () => {
  const dir = repo({ actions: { build: { icon: 'package' } } });
  const file = path.join(dir, 'pulpfixer.json');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(pf(dir, 'actions', 'feature', 'build', '--dry-run').code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(pf(dir, 'actions', 'feature', 'build').code, 0);
  assert.deepEqual(loadRepoConfig(dir).actions?.build, { icon: 'package', featured: true });
});

test('feature refuses an unknown id, a bad icon and a missing id, and changes nothing', () => {
  const dir = repo({ id: 'x-1' });
  const file = path.join(dir, 'pulpfixer.json');
  const before = fs.readFileSync(file, 'utf8');
  const unknown = pf(dir, 'actions', 'feature', 'nope');
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /no such action: nope/);
  assert.equal(pf(dir, 'actions', 'feature', 'build', '--icon', 'Bad Icon').code, 1);
  assert.equal(pf(dir, 'actions', 'feature').code, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('setFeatured refuses a pulpfixer.json that is not valid JSON', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'pulpfixer.json'), '{ nope');
  const before = fs.readFileSync(path.join(dir, 'pulpfixer.json'), 'utf8');
  assert.equal(setFeatured(buildContext(dir), ['dev'], false), 1);
  assert.equal(fs.readFileSync(path.join(dir, 'pulpfixer.json'), 'utf8'), before);
});

test('the pulpfixer checkout gets a cycle action (pf c), featured only where the repo says so', () => {
  const files = {
    '.git/HEAD': '',
    'pf': '',
    'scripts/release.mjs': '',
    'package.json': json({ name: 'pulpfixer-monorepo', scripts: { dev: 'node app.js' } }),
    'packages/pulpfixer/package.json': json({ name: 'pulpfixer' }),
  };
  const plain = Object.fromEntries(listActions(buildContext(mkRepo(files))).map((a) => [a.id, a]));
  assert.deepEqual(plain.cycle?.argv, ['c']);
  assert.equal(plain.cycle?.icon, 'sync');
  assert.equal(plain.cycle?.featured, false);
  const featured = Object.fromEntries(listActions(buildContext(mkRepo({ ...files, 'pulpfixer.json': json({ actions: { cycle: { featured: true } } }) }))).map((a) => [a.id, a]));
  assert.equal(featured.cycle?.featured, true);
  assert.equal(listActions(buildContext(repo())).some((a) => a.id === 'cycle'), false);
});

test('when: defaults for the git and cycle actions, a custom command and the actions section override them', () => {
  const files = {
    '.git/HEAD': '',
    'pf': '',
    'scripts/release.mjs': '',
    'package.json': json({ name: 'pulpfixer-monorepo', scripts: { dev: 'node app.js' } }),
    'packages/pulpfixer/package.json': json({ name: 'pulpfixer' }),
  };
  const byId = (config?: unknown) =>
    Object.fromEntries(listActions(buildContext(mkRepo({ ...files, ...(config ? { 'pulpfixer.json': json(config) } : {}) }))).map((a) => [a.id, a]));
  assert.deepEqual(byId().cycle?.when, ['pfBehind']);
  assert.deepEqual(byId().dev?.when, []);
  assert.deepEqual(byId({ actions: { cycle: { when: [] } } }).cycle?.when, []);
  assert.deepEqual(byId({ actions: { dev: { when: 'changes' } } }).dev?.when, ['changes']);
  const custom = byId({ commands: { seed: { run: 'x', when: ['unpushed'] }, plain: 'y' }, actions: { plain: { when: ['changes', 'pfBehind'] } } });
  assert.deepEqual(custom.seed?.when, ['unpushed']);
  assert.deepEqual(custom.plain?.when, ['changes', 'pfBehind']);
});

test('a menu comes from the command, and an actions override beats it, including "" which leaves the menu', () => {
  const dir = repo({
    commands: {
      admin: { run: 'pnpm --filter admin dev', description: 'Admin', featured: true, menu: 'services' },
      web: { run: 'pnpm --filter web dev', description: 'Frontend', featured: true, menu: 'services' },
    },
    actions: { web: { menu: '' }, doc: { menu: 'services' } },
    menus: { services: { label: 'Services', icon: 'server' }, apps: {} },
  });
  const byId = Object.fromEntries(listActions(buildContext(dir)).map((a) => [a.id, a]));
  assert.equal(byId.admin?.menu, 'services');
  assert.equal(byId.web?.menu, undefined);
  assert.equal(byId.doc?.menu, 'services');
  assert.equal(byId.dev?.menu, undefined);
  const doc = actionsDocument(buildContext(dir), true);
  assert.equal(doc.schema, 1);
  assert.deepEqual(doc.menus, [
    { id: 'services', label: 'Services', icon: 'server' },
    { id: 'apps', label: 'apps', icon: 'list-tree' },
  ]);
  assert.deepEqual(listMenus(buildContext(repo())), []);
  assert.equal(actionsDocument(buildContext(repo()), false).menus, undefined);
});

test('pf actions feature --menu writes the menu and keeps it when featured again', () => {
  const dir = repo({ commands: { admin: { run: 'x', description: 'Admin', menu: 'services' } } });
  assert.equal(pf(dir, 'actions', 'feature', 'admin', 'doc', '--menu', 'services').code, 0);
  assert.deepEqual(loadRepoConfig(dir).actions?.admin, { featured: true, menu: 'services' });
  assert.deepEqual(loadRepoConfig(dir).actions?.doc, { featured: true, menu: 'services' });
  assert.equal(pf(dir, 'actions', 'feature', 'admin').code, 0);
  assert.equal(loadRepoConfig(dir).actions?.admin?.menu, 'services');
  assert.equal(pf(dir, 'actions', 'feature', 'web', '--menu', 'Bad Name').code, 1);
  assert.equal(pf(dir, 'actions', 'unfeature', 'doc', '--menu', '').code, 0);
  assert.deepEqual(loadRepoConfig(dir).actions?.doc, { featured: false, menu: '' });
  assert.equal(listActions(buildContext(dir)).find((a) => a.id === 'doc')?.menu, undefined);
});

test('pf actions menu writes the parent, and remove drops only that parent', () => {
  const dir = repo({ id: 'demo-1', commands: { admin: { run: 'x', menu: 'services', featured: true } } });
  assert.equal(pf(dir, 'actions', 'menu', 'services', '--icon', 'server', '--label', 'Services').code, 0);
  assert.deepEqual(loadRepoConfig(dir).menus, { services: { icon: 'server', label: 'Services' } });
  assert.equal(loadRepoConfig(dir).commands.admin?.menu, 'services');
  const file = path.join(dir, 'pulpfixer.json');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(pf(dir, 'actions', 'menu', 'apps', '--dry-run').code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(pf(dir, 'actions', 'menu', 'apps').code, 0);
  assert.equal(pf(dir, 'actions', 'menu', 'remove', 'apps').code, 0);
  assert.deepEqual(loadRepoConfig(dir).menus, { services: { icon: 'server', label: 'Services' } });
  assert.equal(loadRepoConfig(dir).commands.admin?.menu, 'services');
  assert.equal(pf(dir, 'actions', 'menu', 'remove', 'missing').code, 1);
  assert.equal(pf(dir, 'actions', 'menu', 'Bad').code, 1);
  assert.equal(pf(dir, 'actions', 'menu', 'services', '--icon', 'NOT').code, 1);
  assert.equal(setMenu(buildContext(dir), 'services', { label: 'Still services' }), 0);
  assert.equal(loadRepoConfig(dir).menus?.services?.label, 'Still services');
  assert.equal(loadRepoConfig(dir).menus?.services?.icon, 'server');
});

test('pf actions move records buttonOrder, and --menu moves an action into a parent', () => {
  const dir = repo({ commands: { admin: { run: 'x', description: 'Admin', featured: true, menu: 'services' } }, menus: { services: { label: 'Services' } } });
  const moved = pf(dir, 'actions', 'move', 'doc', '--down');
  assert.equal(moved.code, 0);
  assert.match(moved.err, /moved/);
  const order = loadRepoConfig(dir).buttonOrder ?? [];
  assert.ok(order.indexOf('deploy:staging') < order.indexOf('doc'));
  assert.equal(pf(dir, 'actions', 'move', 'build', '--menu', 'services').code, 0);
  assert.equal(listActions(buildContext(dir)).find((a) => a.id === 'build')?.menu, 'services');
  assert.deepEqual(loadRepoConfig(dir).menus?.services?.items, ['admin', 'build']);
  assert.equal(pf(dir, 'actions', 'move', 'missing', '--up').code, 1);
  assert.equal(pf(dir, 'actions', 'move', 'doc').code, 1);
});

test('pf actions menu --promote-single and remove --release', () => {
  const dir = repo({ commands: { admin: { run: 'x', description: 'Admin', featured: true, menu: 'services' } } });
  assert.equal(pf(dir, 'actions', 'menu', 'services', '--promote-single', '--label', 'Services').code, 0);
  assert.equal(loadRepoConfig(dir).menus?.services?.promoteSingle, true);
  assert.equal(loadRepoConfig(dir).menus?.services?.label, 'Services');
  assert.equal(pf(dir, 'actions', 'menu', 'services', '--no-promote-single').code, 0);
  assert.equal(loadRepoConfig(dir).menus?.services?.promoteSingle, false);
  assert.equal(pf(dir, 'actions', 'menu', 'remove', 'services', '--release').code, 0);
  assert.equal(loadRepoConfig(dir).menus?.services, undefined);
  assert.equal(loadRepoConfig(dir).actions?.admin?.menu, '');
  assert.ok(loadRepoConfig(dir).buttonOrder?.includes('admin'));
});

test('pf actions suggest lists git when commit and push exist, and apply writes the group', () => {
  const dir = mkRepo({ 'package.json': json({ name: 'demo', scripts: { dev: 'node app.js', docs: 'echo docs' } }), 'pnpm-lock.yaml': '' });
  spawnSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
  const before = suggestions(listActions(buildContext(dir)).map((a) => ({ id: a.id, label: a.label, featured: a.featured, ...(a.menu ? { menu: a.menu } : {}) })));
  assert.ok(before.some((s) => s.id === 'git' && s.promoteSingle && s.actions.includes('repo:commit') && s.actions.includes('git:push')));
  const listed = pf(dir, 'actions', 'suggest', '--json');
  assert.equal(listed.code, 0);
  assert.ok(JSON.parse(listed.out).suggestions.some((s: { id: string }) => s.id === 'git'));
  assert.equal(pf(dir, 'actions', 'suggest', 'apply', 'git').code, 0);
  const cfg = loadRepoConfig(dir);
  assert.equal(cfg.menus?.git?.promoteSingle, true);
  assert.equal(cfg.menus?.git?.icon, 'source-control');
  assert.deepEqual(cfg.actions?.['repo:commit'], { featured: true, menu: 'git' });
  assert.equal(cfg.actions?.['git:push']?.menu, 'git');
  assert.equal(cfg.actions?.['git:push']?.featured, true);
  assert.ok(cfg.buttonOrder?.includes('git'));
  assert.equal(cfg.buttonOrder?.includes('repo:commit'), false);
  const doc = actionsDocument(buildContext(dir), true);
  assert.equal(doc.schema, 1);
  assert.equal(doc.suggestions?.some((s) => s.id === 'git') ?? false, false);
  assert.equal(pf(dir, 'actions', 'suggest', 'apply', 'git').code, 1);
});

test('the actions document names the pf that printed it, with its build stack', () => {
  const ctx = buildContext(repo());
  assert.deepEqual(actionsDocument(ctx, true, { version: '7.17.0', stack: '3.48' }).pf, { version: '7.17.0', stack: '3.48' });
  const doc = JSON.parse(pf(repo(), 'actions', '--json').out);
  assert.equal(typeof doc.pf.version, 'string');
  assert.ok(doc.pf.stack === null || typeof doc.pf.stack === 'string');
  assert.ok(doc.actions.every((a: { when: unknown }) => Array.isArray(a.when)));
});

test('pf actions ends the table with the pf version and its build stack', () => {
  assert.equal(pfLine({ version: '7.17.0', stack: '3.48' }), 'pf 7.17 (3.48)');
  assert.match(pfLine({ version: '7.17.0', stack: null }), /^pf 7\.17 \(unknown/);
  const r = pf(repo(), 'actions');
  assert.equal(r.code, 0);
  assert.match(r.out.trimEnd().split('\n').at(-1) ?? '', /^pf \S+ \(\S+/);
  const none = pf(repo(undefined, { dev: 'node app.js' }), 'actions');
  assert.match(none.out, /No featured actions/);
  assert.match(none.out.trimEnd().split('\n').at(-1) ?? '', /^pf \S+ \(\S+/);
});

test('pf actions edit renames an action and gives it an icon, without touching whether it is a button', () => {
  const dir = repo({ commands: { seed: { run: 'x', description: 'Seed the database', icon: 'database' } } });
  const find = (id: string) => listActions(buildContext(dir)).find((a) => a.id === id)!;
  assert.equal(pf(dir, 'actions', 'edit', 'seed', '--label=Fill it', '--icon', 'beaker').code, 0);
  assert.deepEqual(loadRepoConfig(dir).actions?.seed, { label: 'Fill it', icon: 'beaker' });
  assert.equal(find('seed').label, 'Fill it');
  assert.equal(find('seed').defaultLabel, 'Seed the database');
  assert.equal(find('seed').icon, 'beaker');
  assert.equal(find('seed').defaultIcon, 'database');
  assert.equal(find('seed').featured, false);
  // featuring and moving keep the name
  assert.equal(pf(dir, 'actions', 'feature', 'seed').code, 0);
  assert.equal(pf(dir, 'actions', 'move', 'seed', '--menu', 'tools').code, 0);
  assert.equal(loadRepoConfig(dir).actions?.seed?.label, 'Fill it');
  // pf's own command and a default action can be renamed too
  assert.equal(pf(dir, 'actions', 'edit', 'agent', '--label=-help me').code, 0);
  assert.equal(find('agent').label, '-help me');
  assert.equal(pf(dir, 'actions', 'edit', 'seed', '--reset-label', '--reset-icon').code, 0);
  assert.equal(find('seed').label, 'Seed the database');
  assert.equal(find('seed').defaultLabel, undefined);
  assert.equal(find('seed').icon, 'database');
  assert.deepEqual(loadRepoConfig(dir).actions?.seed, { featured: true, menu: 'tools' });
  assert.equal(pf(dir, 'actions', 'edit', 'agent', '--reset-label').code, 0);
  assert.equal(loadRepoConfig(dir).actions?.agent, undefined);
});

test('pf actions edit refuses what it cannot store and writes nothing', () => {
  const dir = repo({ id: 'x-1' });
  const file = path.join(dir, 'pulpfixer.json');
  const before = fs.readFileSync(file, 'utf8');
  for (const args of [['nope', '--label', 'x'], ['build', '--label', '  '], ['build', '--label', 'a'.repeat(121)], ['build', '--label', 'a\nb'], ['build', '--icon', 'No Good'], ['build'], ['build', '--label', 'x', '--reset-label']]) {
    assert.equal(pf(dir, 'actions', 'edit', ...args).code, 1, args.join(' '));
  }
  assert.equal(pf(dir, 'actions', 'edit', 'build', '--label', 'x', '--dry-run').code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('pf actions move --before and --last place parents and actions, and --feature adds the button', () => {
  const dir = repo({
    commands: { admin: { run: 'x', description: 'Admin', featured: true, menu: 'services' }, web: { run: 'y', description: 'Web', featured: true, menu: 'services' } },
    menus: { services: {}, later: {} },
  });
  const order = () => actionsDocument(buildContext(dir), true).order ?? [];
  assert.equal(pf(dir, 'actions', 'move', 'later', '--before', 'services').code, 0);
  assert.ok(order().indexOf('later') === order().indexOf('services') - 1);
  assert.equal(pf(dir, 'actions', 'move', 'later', '--last').code, 0);
  assert.equal(order().at(-1), 'later');
  assert.equal(pf(dir, 'actions', 'move', 'build', '--menu', 'services', '--before', 'web', '--feature').code, 0);
  assert.deepEqual(loadRepoConfig(dir).menus?.services?.items, ['admin', 'build', 'web']);
  assert.deepEqual(loadRepoConfig(dir).actions?.build, { featured: true, menu: 'services' });
  assert.equal(pf(dir, 'actions', 'move', 'build', '--menu', '', '--before', 'later').code, 0);
  assert.equal(loadRepoConfig(dir).actions?.build?.menu, '');
  assert.ok(order().indexOf('build') === order().indexOf('later') - 1);
  assert.deepEqual(loadRepoConfig(dir).menus?.services?.items, ['admin', 'web']);
  const file = path.join(dir, 'pulpfixer.json');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(pf(dir, 'actions', 'move', 'web', '--menu', 'services', '--before', 'admin', '--dry-run').code, 0);
  for (const args of [['web', '--before', 'admin'], ['web', '--menu', 'services', '--before', 'build'], ['build', '--feature', '--last'], ['build', '--last', '--before', 'later'], ['build', '--last', '--up']]) {
    assert.equal(pf(dir, 'actions', 'move', ...args).code, 1, args.join(' '));
  }
  assert.equal(pf(dir, 'actions', 'feature', 'build', '--last').code, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a parent named like its action keeps both when the action leaves it', () => {
  const dir = repo({ commands: { ui: { run: 'x', description: 'UI', featured: true, menu: 'ui' }, kiosk: { run: 'y', description: 'Kiosk', featured: true, menu: 'ui' } } });
  assert.equal(pf(dir, 'actions', 'move', 'ui', '--menu', '', '--before', 'ui').code, 0);
  const doc = actionsDocument(buildContext(dir), true);
  assert.ok(doc.order?.includes('action:ui') && doc.order.includes('ui'));
  const ids2 = doc.actions.map((a) => a.id);
  assert.ok(ids2.indexOf('ui') < ids2.indexOf('kiosk'));
});

test('pf actions menu --reset-label and --reset-icon, and a toolset menu keeps its own name and icon', () => {
  const dir = repo({
    commands: { data: { icon: 'database', commands: { fetch: { run: 'x' }, clean: { run: 'y' } } } },
    menus: { services: { label: 'Services', icon: 'server' } },
  });
  assert.equal(pf(dir, 'actions', 'menu', 'services', '--reset-label', '--reset-icon').code, 0);
  assert.deepEqual(loadRepoConfig(dir).menus?.services, {});
  const data = () => listMenus(buildContext(dir)).find((m) => m.id === 'data');
  assert.deepEqual(data(), { id: 'data', label: 'data', icon: 'database' });
  assert.equal(pf(dir, 'actions', 'move', 'data:clean', '--menu', 'data', '--before', 'data:fetch').code, 0);
  assert.deepEqual(data(), { id: 'data', label: 'data', icon: 'database', items: ['data:clean', 'data:fetch'] });
});

test('the actions document says which writes this pf has', () => {
  assert.deepEqual(actionsDocument(buildContext(repo()), true).supports, ['place', 'edit']);
});
