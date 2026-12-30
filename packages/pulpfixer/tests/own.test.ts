import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { detectPackageRepo } from '@pulpfixer/kit/detect/index';
import { listActions } from '../src/commands/actions.js';
import { findCommand } from '../src/commands/index.js';
import { entriesFor } from '../src/menu.js';
import { loadInstalledPlugins } from '../src/plugins/loader.js';
import { isTrusted, loadOwnPackage, needsBuild, ownPlugin, resetOwnPlugin, shouldLoadOwn, trustCheckout } from '../src/plugins/own.js';
import { json, mkRepo } from './helpers.js';

const PLUGIN = (summary: string, group: string, sub: string) =>
  `export default { name: 'demo', summary: ${JSON.stringify(summary)}, commands: [{ name: 'demo', summary: ${JSON.stringify(summary)}, group: 'Tools', usage: 'pf demo', async run() { return 0; } }], own() { return [
    { name: ${JSON.stringify(`demo ${sub}`)}, summary: 'Move rows', group: ${JSON.stringify(group)}, cli: ${JSON.stringify(`pf demo ${sub}`)}, id: ${JSON.stringify(`demo:${sub}`)}, argv: ['demo', ${JSON.stringify(sub)}], icon: 'play', featured: false, async run() { return 0; } },
    { name: ${JSON.stringify(`demo ${sub} (dry run)`)}, summary: 'Move rows', group: ${JSON.stringify(group)}, cli: ${JSON.stringify(`pf demo ${sub} --dry-run`)}, id: ${JSON.stringify(`demo:${sub}:dry-run`)}, argv: ['demo', ${JSON.stringify(sub)}, '--dry-run'], icon: 'beaker', featured: false, async run() { return 0; } },
  ]; } };\n`;

/** A pipe (or query) checkout whose build is newer than its source. */
function packageRepo(kind: 'pipe' | 'query' = 'pipe', opts: { summary?: string; build?: string } = {}): string {
  const summary = opts.summary ?? 'Checkout demo';
  const sub = kind === 'pipe' ? 'migrate' : 'monthly';
  const dir = mkRepo({
    '.git/HEAD': '',
    'package.json': json({
      name: `@pulpfixer/${kind}-demo`,
      type: 'module',
      exports: { '.': { source: './src/index.ts', default: './dist/index.js' } },
      scripts: { dev: 'node app.js', build: opts.build ?? 'node -e "process.exit(0)"' },
    }),
    'src/index.ts': 'export {}\n',
    'dist/index.js': PLUGIN(summary, kind === 'pipe' ? 'pipes' : 'queries', sub),
  });
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(dir, 'src/index.ts'), past, past);
  fs.utimesSync(path.join(dir, 'dist/index.js'), new Date(), new Date());
  return dir;
}

/** Run `fn` with its own PF_HOME and no own plugin left behind. */
const setTty = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean | undefined): void => {
  Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
};

async function isolate(fn: () => Promise<void>): Promise<{ stderr: string }> {
  const prev = process.env.PF_HOME;
  const tty = [process.stdin.isTTY, process.stderr.isTTY];
  const err: string[] = [];
  const se = process.stderr.write.bind(process.stderr);
  process.env.PF_HOME = mkRepo({});
  setTty(process.stdin, false);
  setTty(process.stderr, false);
  process.stderr.write = ((s: string | Uint8Array) => (typeof s === 'string' ? err.push(s) : se(s), true)) as typeof process.stderr.write;
  resetOwnPlugin();
  try {
    await fn();
    return { stderr: err.join('') };
  } finally {
    process.stderr.write = se;
    setTty(process.stdin, tty[0]);
    setTty(process.stderr, tty[1]);
    resetOwnPlugin();
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
}

test('shouldLoadOwn is the menu, the list, actions and the package command', () => {
  const repo = detectPackageRepo(packageRepo())!;
  for (const command of [undefined, 'menu', 'list', 'ask', 'actions', 'demo']) assert.equal(shouldLoadOwn(command, repo), true);
  for (const command of ['update', 'versions', 'repo', 'help']) assert.equal(shouldLoadOwn(command, repo), false);
  assert.equal(shouldLoadOwn('demo', null), false);
});

test('a trusted pipe checkout leads the menu and lists its actions, including the dry run', async () => {
  const dir = packageRepo();
  const repo = detectPackageRepo(dir)!;
  const captured = await isolate(async () => {
    trustCheckout(dir);
    assert.equal(isTrusted(dir), true);
    assert.equal(needsBuild(repo), false);
    const plugin = await loadOwnPackage(repo);
    assert.equal(plugin?.summary, 'Checkout demo');
    const entries = entriesFor(buildContext(dir));
    assert.equal(entries[0]?.name, 'demo migrate');
    assert.equal(entries[1]?.name, 'demo migrate (dry run)');
    assert.equal(entries[0]?.group, 'pipes');
    const actions = listActions(buildContext(dir));
    const byId = Object.fromEntries(actions.map((a) => [a.id, a]));
    assert.equal(byId['demo:migrate']?.featured, false);
    assert.equal(byId['demo:migrate']?.icon, 'play');
    assert.deepEqual(byId['demo:migrate']?.argv, ['demo', 'migrate']);
    assert.equal(byId['demo:migrate:dry-run']?.icon, 'beaker');
    assert.deepEqual(byId['demo:migrate:dry-run']?.argv, ['demo', 'migrate', '--dry-run']);
    assert.equal(findCommand('demo')?.summary, 'Checkout demo');
    const other = mkRepo({ '.git/HEAD': '', 'package.json': json({ name: 'web', scripts: { dev: 'node app.js' } }) });
    assert.ok(!listActions(buildContext(other)).some((a) => a.id === 'demo:migrate'));
  });
  assert.match(captured.stderr, /pipe package @pulpfixer\/pipe-demo: using this checkout/);
});

test('an untrusted checkout loads nothing', async () => {
  const dir = packageRepo();
  const captured = await isolate(async () => {
    assert.equal(await loadOwnPackage(detectPackageRepo(dir)!), null);
    assert.equal(ownPlugin(), null);
    assert.ok(!listActions(buildContext(dir)).some((a) => a.id === 'demo:migrate'));
  });
  assert.match(captured.stderr, /not loaded \(no terminal to confirm\)/);
});

test('the checkout wins over a plugin of the same name installed from the registry', async () => {
  const dir = packageRepo('pipe', { summary: 'Checkout demo' });
  await isolate(async () => {
    const home = process.env.PF_HOME!;
    const installed = path.join(home, 'plugins');
    fs.mkdirSync(path.join(installed, 'node_modules', '@pulpfixer', 'pipe-demo'), { recursive: true });
    fs.writeFileSync(
      path.join(installed, 'package.json'),
      json({ name: 'pf-plugins', private: true, dependencies: { '@pulpfixer/pipe-demo': '1.0.0' } }),
    );
    const pkgDir = path.join(installed, 'node_modules', '@pulpfixer', 'pipe-demo');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), json({ name: '@pulpfixer/pipe-demo', version: '1.0.0', type: 'module', main: 'index.js' }));
    fs.writeFileSync(path.join(pkgDir, 'index.js'), PLUGIN('Installed copy', 'pipes', 'migrate'));
    await loadInstalledPlugins([]);
    trustCheckout(dir);
    await loadOwnPackage(detectPackageRepo(dir)!);
    assert.equal(findCommand('demo')?.summary, 'Checkout demo');
  });
});

test('a stale build is rebuilt, a dry run only shows it, and a failed build loads nothing', async () => {
  const stale = packageRepo();
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(stale, 'src/index.ts'), later, later);
  const repo = detectPackageRepo(stale)!;
  assert.equal(needsBuild(repo), true);
  const shown = await isolate(async () => {
    trustCheckout(stale);
    const plugin = await loadOwnPackage(repo, { dryRun: true });
    assert.equal(plugin?.summary, 'Checkout demo');
  });
  assert.match(shown.stderr, /would run npm run build/);

  const broken = packageRepo('pipe', { build: 'node -e "process.exit(1)"' });
  fs.utimesSync(path.join(broken, 'src/index.ts'), later, later);
  const failed = await isolate(async () => {
    trustCheckout(broken);
    assert.equal(await loadOwnPackage(detectPackageRepo(broken)!), null);
    assert.equal(ownPlugin(), null);
  });
  assert.match(failed.stderr, /could not build @pulpfixer\/pipe-demo/);
});

test('a query checkout is announced as a query package', async () => {
  const dir = packageRepo('query');
  const captured = await isolate(async () => {
    trustCheckout(dir);
    await loadOwnPackage(detectPackageRepo(dir)!);
    const actions = listActions(buildContext(dir));
    assert.ok(actions.some((a) => a.id === 'demo:monthly' && a.group === 'queries'));
    assert.ok(actions.some((a) => a.id === 'demo:monthly:dry-run'));
  });
  assert.match(captured.stderr, /query package @pulpfixer\/query-demo: using this checkout/);
});

test('the repo\'s own commands lead the menu and the built-in repo actions follow, indented', () => {
  const dir = mkRepo({
    '.git/HEAD': '',
    'package.json': JSON.stringify({ scripts: { test: 'x' } }),
    'pnpm-lock.yaml': '',
    'pulpfixer.json': JSON.stringify({ commands: { sample: { run: 'echo hi' } } }),
  });
  const list = entriesFor(buildContext(dir)).filter((e) => e.origin === 'repo');
  const sample = list.findIndex((e) => e.name === 'sample');
  assert.equal(sample, 0);
  assert.equal(list[sample]!.indent, undefined);
  const rest = list.slice(1);
  assert.ok(rest.length > 0);
  assert.ok(rest.every((e) => e.indent === true), 'detected actions are indented');

  const bare = entriesFor(buildContext(mkRepo({ '.git/HEAD': '', 'package.json': JSON.stringify({ scripts: { test: 'x' } }), 'pnpm-lock.yaml': '' }))).filter((e) => e.origin === 'repo');
  assert.ok(bare.length > 0 && bare.every((e) => !e.indent), 'nothing to indent under without definitions');
});
