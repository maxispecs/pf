import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '@pulpfixer/kit/context';
import { allCommands } from '../src/commands/index.js';
import { applyUsage, bundledVersions, shellPath, takeParams, templateCommand, templateTarget } from '../src/commands/template.js';
import { templatesSection } from '../src/commands/versions.js';
import { isPreset } from '../src/devcycle.js';
import { paramFlag, renderDir, renderTemplate, resolveParams, safeRelPath, substitute, validateTemplate, type Template } from '../src/templates/render.js';
import { cachedTemplate, cachedTemplates, fetchTemplate, pickTemplatePackages, readTemplateDir, templateOfPackage, templatePackage } from '../src/templates/templates.js';
import { json, mkRepo } from './helpers.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const demo = {
  summary: 'A demo',
  dir: 'demo-{{name}}',
  params: {
    name: { prompt: 'Name', pattern: '[a-z]+' },
    label: { prompt: 'Label', default: 'The {{name}} thing' },
    kind: { prompt: 'Kind', choices: ['a', 'b'] },
  },
  rename: { _gitignore: '.gitignore' },
  next: ['use {{name}}'],
};

const asTemplate = (v: unknown): Template => {
  const t = validateTemplate(v);
  assert.equal(typeof t, 'object', String(t));
  return t as Template;
};

/** A template cached in a fresh PF_HOME, the way `fetchTemplate` leaves it. */
function cacheDemo(files: Record<string, string> = {}, manifest: unknown = demo): string {
  const home = mkRepo();
  process.env.PF_HOME = home;
  const pkg = path.join('templates', 'node_modules', '@pulpfixer', 'template-demo');
  const all: Record<string, string> = {
    [path.join(pkg, 'package.json')]: json({ name: '@pulpfixer/template-demo', version: '1.2.0' }),
    [path.join(pkg, 'template.json')]: json(manifest),
    ...Object.fromEntries(Object.entries({ 'README.md': '# {{label}}\n', _gitignore: 'dist/\n', 'src/{{name}}.txt': 'kind {{kind}}\n', ...files }).map(([k, v]) => [path.join(pkg, 'files', k), v])),
  };
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), content);
  }
  return home;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = process.stdout.write.bind(process.stdout);
  const se = process.stderr.write.bind(process.stderr);
  const tty = [process.stdin.isTTY, process.stderr.isTTY];
  const set = (s: NodeJS.ReadStream | NodeJS.WriteStream, v: boolean | undefined) => Object.defineProperty(s, 'isTTY', { value: v, configurable: true, writable: true });
  set(process.stdin, false);
  set(process.stderr, false);
  process.stdout.write = ((s: string | Uint8Array) => (out.push(String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => (err.push(String(s)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = so;
    process.stderr.write = se;
    set(process.stdin, tty[0]);
    set(process.stderr, tty[1]);
  }
}

const apply = (cwd: string, ...args: string[]) => capture(() => templateCommand.run(buildContext(cwd), ['apply', ...args]));

test('pf template is a command, and template packages are not pinned by core', () => {
  assert.ok(allCommands().some((c) => c.name === 'template'));
  assert.ok(isPreset({ name: '@pulpfixer/template-query-package' }));
  assert.equal(templatePackage('query-package'), '@pulpfixer/template-query-package');
  assert.equal(templateOfPackage('@pulpfixer/template-query-package'), 'query-package');
  for (const t of ['pipe-package', 'io-adapter', 'scratch', 'scratch-multi', 'pipe-multi', 'query-multi', 'plugin', 'skill']) {
    assert.ok(isPreset({ name: `@pulpfixer/template-${t}` }));
    assert.equal(templatePackage(t), `@pulpfixer/template-${t}`);
    assert.equal(templateOfPackage(`@pulpfixer/template-${t}`), t);
  }
  assert.equal(templateOfPackage('@pulpfixer/preset-cursor'), null);
  assert.deepEqual(
    pickTemplatePackages([{ name: '@pulpfixer/template-b', version: '1.0.0' }, { name: '@pulpfixer/plugin-db', version: '1.0.0' }, { name: '@pulpfixer/template-a', version: '2.0.0', description: 'A' }]).map((t) => t.name),
    ['a', 'b'],
  );
});

test('validateTemplate: what a template.json must hold', () => {
  const t = asTemplate(demo);
  assert.deepEqual(Object.keys(t.params), ['name', 'label', 'kind']);
  assert.equal(t.rename._gitignore, '.gitignore');
  assert.match(String(validateTemplate([])), /not an object/);
  assert.match(String(validateTemplate({ ...demo, dir: '' })), /needs a "dir"/);
  assert.match(String(validateTemplate({ ...demo, params: { 'bad-name': { prompt: 'x' } } })), /not a param name/);
  assert.match(String(validateTemplate({ ...demo, params: { name: {} } })), /needs a "prompt"/);
  assert.match(String(validateTemplate({ ...demo, params: { name: { prompt: 'x', pattern: '(' } } })), /not a valid regular expression/);
  assert.match(String(validateTemplate({ ...demo, params: { name: { prompt: 'x', choices: [] } } })), /non-empty array/);
  assert.match(String(validateTemplate({ ...demo, rename: { 'a/b': 'c' } })), /plain file names/);
  assert.match(String(validateTemplate({ ...demo, rename: { a: '..' } })), /plain file names/);
  assert.match(String(validateTemplate({ ...demo, next: [1] })), /array of strings/);
});

test('resolveParams: defaults use earlier params, values are checked', () => {
  const { params } = asTemplate(demo);
  assert.deepEqual(resolveParams(params, { name: 'abc', kind: 'a' }), { values: { name: 'abc', label: 'The abc thing', kind: 'a' } });
  assert.deepEqual(resolveParams(params, { name: 'abc', kind: 'b', label: 'Mine' }), { values: { name: 'abc', label: 'Mine', kind: 'b' } });
  const missing = resolveParams(params, { name: 'abc' });
  assert.ok('error' in missing && missing.missing === 'kind');
  assert.match((resolveParams(params, { name: 'ABC', kind: 'a' }) as { error: string }).error, /--name must match/);
  assert.match((resolveParams(params, { name: 'abc', kind: 'c' }) as { error: string }).error, /one of a, b/);
  for (const bad of ['say "hi"', "it's", 'a\\b', 'a`b', 'a{{b}}', 'two\nlines']) {
    assert.match((resolveParams(params, { name: 'abc', kind: 'a', label: bad }) as { error: string }).error, /may not contain/, bad);
  }
  assert.match((resolveParams(params, { name: 'abc', kind: 'a', other: 'x' }) as { error: string }).error, /--other is not a param/);
  assert.equal(paramFlag('productId'), '--product-id');
});

test('substitute: params, bundled versions, and unknown placeholders', () => {
  assert.deepEqual(substitute('{{ name }}@{{version:@pulpfixer/kit}}', { name: 'x' }, { '@pulpfixer/kit': '6.1.0' }), { text: 'x@6.1.0' });
  assert.match((substitute('{{nope}}', {}) as { error: string }).error, /not a param/);
  assert.match((substitute('{{version:@pulpfixer/other}}', {}, {}) as { error: string }).error, /not a package bundled/);
  assert.deepEqual(substitute('${NPM_TOKEN} {x}', {}), { text: '${NPM_TOKEN} {x}' });
  const versions = bundledVersions();
  assert.match(versions['@pulpfixer/kit'] ?? '', /^\d+\.\d+/);
  assert.match(versions['@pulpfixer/plugin-db'] ?? '', /^\d+\.\d+/);
});

test('renderTemplate: fills paths and contents, renames, refuses symlinks and escapes', () => {
  const t = asTemplate(demo);
  const values = { name: 'abc', label: 'L', kind: 'a' };
  const dir = mkRepo({ 'files/README.md': '# {{label}}', 'files/_gitignore': 'dist/', 'files/src/{{name}}.txt': '{{kind}}', 'files/bin.dat': 'a\0{{b}}' });
  const r = renderTemplate(path.join(dir, 'files'), t, values);
  assert.ok('files' in r, JSON.stringify(r));
  const byPath = Object.fromEntries(r.files.map((f) => [f.path, String(f.content)]));
  assert.deepEqual(Object.keys(byPath).sort(), ['.gitignore', 'README.md', 'bin.dat', 'src/abc.txt']);
  assert.equal(byPath['README.md'], '# L');
  assert.equal(byPath['src/abc.txt'], 'a');
  assert.equal(byPath['bin.dat'], 'a\0{{b}}');
  assert.deepEqual(renderDir(t, values), { dir: 'demo-abc' });

  const unknown = mkRepo({ 'files/a.txt': '{{missing}}' });
  assert.match((renderTemplate(path.join(unknown, 'files'), t, values) as { error: string }).error, /a.txt: \{\{missing\}\} is not a param/);

  const linked = mkRepo({ 'files/a.txt': 'x' });
  fs.symlinkSync('/etc/hosts', path.join(linked, 'files', 'hosts'));
  assert.match((renderTemplate(path.join(linked, 'files'), t, values) as { error: string }).error, /symlink/);

  const escape = mkRepo({ 'files/{{name}}/a.txt': 'x' });
  assert.match((renderTemplate(path.join(escape, 'files'), t, { ...values, name: '..' }) as { error: string }).error, /outside the target/);
  assert.equal(safeRelPath('a/b.txt'), true);
  assert.equal(safeRelPath('../a'), false);
  assert.equal(safeRelPath('/etc/a'), false);
  assert.equal(safeRelPath('.git/config'), false);
  assert.match((renderDir({ ...t, dir: '{{name}}/x' }, values) as { error: string }).error, /one folder name/);
});

test('the cache: a fetched template is read back, an unusable one says why', () => {
  cacheDemo();
  const c = cachedTemplate('demo');
  assert.equal(c?.version, '1.2.0');
  assert.ok(c?.template);
  assert.deepEqual(cachedTemplates().map((t) => t.name), ['demo']);
  assert.deepEqual(templatesSection().rows.map((r) => [r.name, r.version, r.state]), [['demo', '1.2.0', 'ok']]);
  const offline = fetchTemplate('demo', { offline: true });
  assert.ok('template' in offline && offline.source === 'cache');
  assert.match((fetchTemplate('other', { offline: true }) as { error: string }).error, /not cached yet/);
  assert.match((fetchTemplate('Bad Name') as { error: string }).error, /not a template name/);

  cacheDemo({}, { summary: 'no dir' });
  assert.match(cachedTemplate('demo')?.problem ?? '', /needs a "dir"/);
  assert.equal(templatesSection().rows[0]!.state, 'bad');
});

test('takeParams and applyUsage follow the params', () => {
  const t = asTemplate(demo);
  const args = ['abc', '--kind', 'b', '--label=Mine'];
  assert.deepEqual(takeParams(t, args), { name: 'abc', kind: 'b', label: 'Mine' });
  assert.deepEqual(args, []);
  assert.equal(applyUsage('demo', t), 'pf template apply demo <name> [--label <label>] --kind <kind>');
});

/** Run `fn` with PF_REPOS_DIR set to `dir` (unset when undefined), then put it back. */
async function withReposDir<T>(dir: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PF_REPOS_DIR;
  if (dir === undefined) delete process.env.PF_REPOS_DIR;
  else process.env.PF_REPOS_DIR = dir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PF_REPOS_DIR;
    else process.env.PF_REPOS_DIR = prev;
  }
}

test('templateTarget: --dir is relative to the current folder, else the repos folder', () => {
  const t = { cwd: path.resolve('/work/here'), dir: 'query-x', reposDir: path.resolve('/home/me/dev') };
  assert.equal(templateTarget(t), path.join(t.reposDir, 'query-x'));
  assert.equal(templateTarget({ ...t, dirOpt: 'other/place' }), path.join(t.cwd, 'other', 'place'));
  assert.equal(templateTarget({ ...t, dirOpt: path.resolve('/abs/x') }), path.resolve('/abs/x'));
});

test('shellPath shortens home and quotes odd paths', () => {
  const home = process.env.HOME ?? '';
  if (home) assert.equal(shellPath(path.join(home, 'dev', 'query-x')), `~${path.sep}dev${path.sep}query-x`);
  assert.equal(shellPath('/srv/repos/x'), '/srv/repos/x');
  assert.equal(shellPath('/srv/my repos/x'), "'/srv/my repos/x'");
  assert.equal(shellPath("/srv/it's/x"), "'/srv/it'\\''s/x'");
});

test('pf template apply puts the repo in the repos folder (created on demand), --dir stays relative to cwd', async () => {
  cacheDemo();
  const cwd = mkRepo();
  const repos = path.join(mkRepo(), 'not', 'yet');
  await withReposDir(repos, async () => {
    const dry = await apply(cwd, 'demo', 'abc', '--kind', 'a', '--offline', '--dry-run', '--no-git', '--no-repo');
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(fs.existsSync(repos), false, 'a dry run creates nothing, not even the repos folder');
    assert.equal(fs.existsSync(path.join(cwd, 'demo-abc')), false);

    const r = await apply(cwd, 'demo', 'abc', '--kind', 'a', '--offline', '--no-git', '--no-repo');
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(repos, 'demo-abc', 'README.md')));
    assert.equal(fs.existsSync(path.join(cwd, 'demo-abc')), false, 'nothing lands in the current folder');
    assert.ok(r.stderr.includes(`cd ${shellPath(path.join(repos, 'demo-abc'))}`), r.stderr);

    const into = await apply(cwd, 'demo', 'abc', '--kind', 'a', '--offline', '--no-git', '--no-repo', '--dir', 'here');
    assert.equal(into.code, 0, into.stderr);
    assert.ok(fs.existsSync(path.join(cwd, 'here', 'README.md')));
    assert.match(into.stderr, /cd here\b/);
  });
});

test('pf template apply refuses a default repos folder that is a file', async () => {
  cacheDemo();
  const cwd = mkRepo();
  const fakeHome = mkRepo();
  fs.writeFileSync(path.join(fakeHome, 'dev'), 'x');
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome; // os.homedir() follows it, so ~/dev is the file
  try {
    await withReposDir(undefined, async () => {
      const r = await apply(cwd, 'demo', 'abc', '--kind', 'a', '--offline', '--no-git', '--no-repo', '--dry-run');
      assert.equal(r.code, 1);
      assert.match(r.stderr, /is not a folder/);
      assert.match(r.stderr, /pf suite config set reposDir/);
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});

test('pf template apply writes the rendered tree, refuses conflicts, and --dry-run writes nothing', async () => {
  cacheDemo();
  const cwd = mkRepo();
  const repos = mkRepo();
  process.env.PF_REPOS_DIR = repos;
  const dry = await apply(cwd, 'demo', 'abc', '--kind', 'a', '--offline', '--dry-run', '--no-git', '--no-repo');
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stderr, /Would create .*demo-abc/);
  assert.match(dry.stderr, /\+ src\/abc.txt/);
  assert.equal(fs.existsSync(path.join(repos, 'demo-abc')), false);

  const missing = await apply(cwd, 'demo', 'abc', '--offline', '--no-git', '--no-repo');
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--kind is required/);
  assert.match(missing.stderr, /pf template apply demo <name>/);

  const r = await apply(cwd, 'demo', 'abc', '--kind', 'b', '--offline', '--no-git', '--no-repo');
  assert.equal(r.code, 0, r.stderr);
  const out = path.join(repos, 'demo-abc');
  assert.equal(fs.readFileSync(path.join(out, 'README.md'), 'utf8'), '# The abc thing\n');
  assert.equal(fs.readFileSync(path.join(out, '.gitignore'), 'utf8'), 'dist/\n');
  assert.equal(fs.readFileSync(path.join(out, 'src', 'abc.txt'), 'utf8'), 'kind b\n');
  assert.match(r.stderr, /use abc/);

  const again = await apply(cwd, 'demo', 'abc', '--kind', 'b', '--offline', '--no-git', '--no-repo');
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already has .*README.md/);

  const elsewhere = await apply(cwd, 'demo', 'abc', '--kind', 'b', '--offline', '--no-git', '--no-repo', '--dir', 'other/place');
  assert.equal(elsewhere.code, 0, elsewhere.stderr);
  assert.ok(fs.existsSync(path.join(cwd, 'other', 'place', 'README.md')));

  assert.equal((await apply(cwd, 'demo', 'abc', '--kind', 'b', 'extra', '--offline')).code, 2);
  assert.equal((await capture(() => templateCommand.run(buildContext(cwd), ['nope']))).code, 2);
  delete process.env.PF_REPOS_DIR;
});

test('the query-package template renders a query package wired to this pf', () => {
  const dir = path.join(repoRoot, 'packages', 'template-query-package');
  const cached = readTemplateDir('query-package', dir);
  assert.ok(cached?.template, cached?.problem ?? 'not found');
  const t = cached.template;
  const resolved = resolveParams(t.params, { name: 'revrec', driver: 'mysql' });
  assert.ok('values' in resolved, JSON.stringify(resolved));
  assert.deepEqual(resolved.values, { name: 'revrec', summary: 'Queries on the revrec database', connection: 'revrec', driver: 'mysql' });
  assert.deepEqual(renderDir(t, resolved.values), { dir: 'query-revrec' });

  const versions = bundledVersions();
  const r = renderTemplate(path.join(dir, 'files'), t, resolved.values, versions);
  assert.ok('files' in r, JSON.stringify(r));
  const byPath = Object.fromEntries(r.files.map((f) => [f.path, String(f.content)]));
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'src/index.ts', 'tests/queries.test.ts', 'tsconfig.json']) assert.ok(p in byPath, p);
  assert.ok(!Object.keys(byPath).some((p) => p.startsWith('_')));

  const pkg = JSON.parse(byPath['package.json']!);
  assert.equal(pkg.name, '@pulpfixer/query-revrec');
  assert.equal(pkg.dependencies['@pulpfixer/plugin-db'], `^${versions['@pulpfixer/plugin-db']}`);
  assert.equal(pkg.dependencies['@pulpfixer/kit'], `^${versions['@pulpfixer/kit']}`);
  assert.ok(pkg.scripts['publish:cellars']);
  assert.match(byPath['.npmrc']!, /_authToken=\$\{NPM_TOKEN\}/);
  assert.match(byPath['src/index.ts']!, /connection: 'revrec'/);
  assert.match(byPath['src/index.ts']!, /driver: 'mysql'/);
  assert.equal(JSON.parse(byPath['pulpfixer.json']!).name, 'query-revrec');
  for (const [p, content] of Object.entries(byPath)) assert.doesNotMatch(content, /\{\{/, p);
});

function renderBundled(name: string, given: Record<string, string>) {
  const dir = path.join(repoRoot, 'packages', `template-${name}`);
  const cached = readTemplateDir(name, dir);
  assert.ok(cached?.template, cached?.problem ?? 'not found');
  const t = cached.template;
  const resolved = resolveParams(t.params, given);
  assert.ok('values' in resolved, JSON.stringify(resolved));
  const versions = bundledVersions();
  const r = renderTemplate(path.join(dir, 'files'), t, resolved.values, versions);
  assert.ok('files' in r, JSON.stringify(r));
  const byPath = Object.fromEntries(r.files.map((f) => [f.path, String(f.content)]));
  assert.ok(!Object.keys(byPath).some((p) => p.startsWith('_')));
  for (const [p, content] of Object.entries(byPath)) assert.doesNotMatch(content, /\{\{/, p);
  return { t, values: resolved.values, byPath, pkg: JSON.parse(byPath['package.json']!), versions, dir };
}

test('the pipe-package template renders a pipe package wired to this pf', () => {
  const r = renderBundled('pipe-package', { name: 'orders', input: 'csv', output: 'db' });
  assert.deepEqual(r.values, { name: 'orders', summary: 'Pipes for orders', input: 'csv', output: 'db', connection: 'orders' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'pipe-orders' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'src/index.ts', 'tests/pipes.test.ts', 'tsconfig.json']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pulpfixer/pipe-orders');
  for (const dep of ['kit', 'plugin-io', 'plugin-db', 'plugin-csv']) assert.equal(r.pkg.dependencies[`@pulpfixer/${dep}`], `^${r.versions[`@pulpfixer/${dep}`]}`, dep);
  assert.ok(r.pkg.scripts['publish:cellars']);
  assert.match(r.byPath['.npmrc']!, /_authToken=\$\{NPM_TOKEN\}/);
  assert.match(r.byPath['src/index.ts']!, /const INPUT = 'csv' as string/);
  assert.match(r.byPath['src/index.ts']!, /const OUTPUT = 'db' as string/);
  assert.match(r.byPath['src/index.ts']!, /CONNECTION = 'orders'/);
  assert.equal(JSON.parse(r.byPath['pulpfixer.json']!).name, 'pipe-orders');
  assert.deepEqual(resolveParams(r.t.params, { name: 'orders', input: 'xml' }), { error: '--input must be one of db, csv (got "xml")' });
});

test('the pipe-multi template renders a pipe package whose sample is a saga of three stages', () => {
  const r = renderBundled('pipe-multi', { name: 'orders', input: 'db', output: 'csv' });
  assert.deepEqual(r.values, { name: 'orders', summary: 'Pipes for orders', input: 'db', output: 'csv', connection: 'orders' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'pipe-orders' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'src/index.ts', 'tests/pipes.test.ts', 'tsconfig.json']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pulpfixer/pipe-orders');
  for (const dep of ['kit', 'plugin-io', 'plugin-db', 'plugin-csv']) assert.equal(r.pkg.dependencies[`@pulpfixer/${dep}`], `^${r.versions[`@pulpfixer/${dep}`]}`, dep);
  assert.match(r.byPath['src/index.ts']!, /sagas: \{\s+deliver:/);
  for (const stage of ['import', 'process', 'output']) assert.match(r.byPath['src/index.ts']!, new RegExp(`id: '${stage}'`), stage);
  assert.match(r.byPath['AGENTS.md']!, /Sagas: stages of steps/);
  assert.equal(JSON.parse(r.byPath['pulpfixer.json']!).name, 'pipe-orders');
});

test('the query-multi template renders a query package whose sample is a saga of three stages', () => {
  const r = renderBundled('query-multi', { name: 'revrec', driver: 'sqlite' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'query-revrec' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'src/index.ts', 'tests/queries.test.ts', 'tsconfig.json']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pulpfixer/query-revrec');
  for (const dep of ['kit', 'plugin-db']) assert.equal(r.pkg.dependencies[`@pulpfixer/${dep}`], `^${r.versions[`@pulpfixer/${dep}`]}`, dep);
  assert.match(r.byPath['src/index.ts']!, /driver: 'sqlite'/);
  for (const stage of ['prepare', 'load', 'report']) assert.match(r.byPath['src/index.ts']!, new RegExp(`id: '${stage}'`), stage);
  assert.match(r.byPath['AGENTS.md']!, /Sagas: stages of steps/);
});

test('the scratch-multi template renders a scratch repo whose commands are a toolset with a nested toolset', () => {
  const r = renderBundled('scratch-multi', { name: 'try-2' });
  assert.deepEqual(r.values, { name: 'try-2', summary: 'Scratch repo try-2' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'try-2' });
  for (const p of ['package.json', '.gitignore', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'tsconfig.json', 'pnpm-workspace.yaml', 'src/index.ts', 'src/cli.ts', 'src/lib.ts', 'tests/sample.test.ts']) assert.ok(p in r.byPath, p);
  assert.ok(!('.npmrc' in r.byPath), 'a scratch repo is never published');
  assert.equal(r.pkg.private, true);
  const pf = JSON.parse(r.byPath['pulpfixer.json']!);
  assert.match(pf.commands.hello.run, /start hello$/, 'pf recognizes a scratch repo by hello');
  assert.equal(pf.commands.data.run, undefined);
  assert.deepEqual(Object.keys(pf.commands.data.commands), ['fetch', 'clean', 'pack']);
  assert.deepEqual(Object.keys(pf.commands.data.commands.fetch.commands), ['list', 'read']);
  assert.match(r.byPath['AGENTS.md']!, /Toolsets nest at most \*\*3 levels\*\*/);
});

test('the io-adapter template renders an adapter add-on that registers itself', () => {
  const r = renderBundled('io-adapter', { name: 'acme-api' });
  assert.deepEqual(r.values, { name: 'acme-api', summary: 'The acme-api IO adapter for pf pipes' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'io-acme-api' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'src/index.ts', 'src/adapter.ts', 'tests/adapter.test.ts']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pulpfixer/io-acme-api');
  assert.match(r.byPath['.npmrc']!, /_authToken=\$\{NPM_TOKEN\}/);
  assert.deepEqual(Object.keys(r.pkg.dependencies), ['@pulpfixer/kit']);
  assert.equal(r.pkg.dependencies['@pulpfixer/kit'], `^${r.versions['@pulpfixer/kit']}`);
  assert.match(r.byPath['src/index.ts']!, /name: 'io-acme-api'/);
  assert.match(r.byPath['src/index.ts']!, /api: 3/);
  assert.match(r.byPath['src/adapter.ts']!, /const ID = 'acme-api'/);
  assert.ok(resolveParams(r.t.params, { name: 'Bad Name' }) && 'error' in resolveParams(r.t.params, { name: 'Bad Name' }));
  assert.ok('error' in resolveParams(r.t.params, { name: '1abc' }));
});

test('the scratch template renders a private sample repo with a pf command', () => {
  const r = renderBundled('scratch', { name: 'try-1' });
  assert.deepEqual(r.values, { name: 'try-1', summary: 'Scratch repo try-1' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'try-1' });
  for (const p of ['package.json', '.gitignore', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'tsconfig.json', 'pnpm-workspace.yaml', 'src/index.ts', 'src/cli.ts', 'src/lib.ts', 'tests/sample.test.ts']) assert.ok(p in r.byPath, p);
  assert.match(r.byPath['pnpm-workspace.yaml']!, /esbuild: true/);
  assert.ok(!('.npmrc' in r.byPath), 'a scratch repo is never published');
  assert.equal(r.pkg.name, 'try-1');
  assert.equal(r.pkg.private, true);
  assert.equal(r.pkg.dependencies, undefined);
  for (const s of ['dev', 'start', 'test', 'typecheck']) assert.ok(r.pkg.scripts[s], s);
  const pf = JSON.parse(r.byPath['pulpfixer.json']!);
  assert.equal(pf.name, 'try-1');
  assert.match(pf.commands.hello.run, /start hello$/);
  assert.equal(pf.commands.list.run, 'pnpm ask');
  assert.deepEqual(Object.keys(pf.commands.sample.commands), ['hello', 'count'], 'a sample toolset');
  assert.equal(pf.commands.sample.run, undefined);
  assert.equal(pf.commands.list.icon, 'list-tree');
  assert.equal(pf.commands.list.featured, true);
  assert.deepEqual(pf.actions, { dev: { featured: true }, test: { featured: true }, repo: { featured: true } });
  assert.match(r.byPath['src/cli.ts']!, /\(try-1\)/);
  assert.ok('error' in resolveParams(r.t.params, { name: 'Bad Name' }));
});

test('the plugin template renders a registry plugin with a sample command', () => {
  const r = renderBundled('plugin', { name: 'acme-api' });
  assert.deepEqual(r.values, { name: 'acme-api', summary: 'The acme-api plugin for pf' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'plugin-acme-api' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'src/index.ts', 'src/hello.ts', 'tests/plugin.test.ts', 'tsconfig.json', 'tsconfig.build.json']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pf-plugins/acme-api');
  assert.deepEqual(Object.keys(r.pkg.dependencies), ['@pulpfixer/kit']);
  assert.equal(r.pkg.dependencies['@pulpfixer/kit'], `^${r.versions['@pulpfixer/kit']}`);
  assert.ok(r.pkg.scripts['publish:cellars']);
  assert.match(r.byPath['.npmrc']!, /_authToken=\$\{NPM_TOKEN\}/);
  assert.match(r.byPath['.npmrc']!, /@pf-plugins:registry=/);
  assert.match(r.byPath['src/index.ts']!, /name: 'acme-api'/);
  assert.match(r.byPath['src/index.ts']!, /usage: 'pf acme-api \[<who>\]'/);
  assert.equal(JSON.parse(r.byPath['pulpfixer.json']!).name, 'plugin-acme-api');
  assert.ok('error' in resolveParams(r.t.params, { name: 'Bad Name' }));
  assert.ok('error' in resolveParams(r.t.params, { name: '1abc' }));
});

test('the skill template renders a skill package whose name is the folder pf installs it into', () => {
  const r = renderBundled('skill', { name: 'release-notes', summary: 'Write release notes. Use when the user asks for them.' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'skill-release-notes' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'SKILL.md', 'reference.md', 'scripts/hello.mjs', 'tests/skill.test.mjs']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pf-skills/release-notes');
  assert.equal(r.pkg.dependencies, undefined);
  assert.deepEqual(r.pkg.files, ['SKILL.md', 'reference.md', 'scripts']);
  assert.match(r.byPath['.npmrc']!, /_authToken=\$\{NPM_TOKEN\}/);
  assert.match(r.byPath['.npmrc']!, /@pf-skills:registry=/);
  assert.match(r.byPath['SKILL.md']!, /^---\nname: release-notes\ndescription: "Write release notes. Use when the user asks for them."\n---/);
  assert.equal(JSON.parse(r.byPath['pulpfixer.json']!).name, 'skill-release-notes');
  assert.ok('error' in resolveParams(r.t.params, { name: 'Bad Name' }));
  assert.equal(resolveParams(r.t.params, { name: 'ab' }) && 'values' in resolveParams(r.t.params, { name: 'ab' }), true);
});

test('the bundled skills for pipes, adapters, plugins and skills exist and name their template', () => {
  for (const [skill, template] of [['pipe-package', 'pf template apply pipe-package'], ['io-adapter', 'pf template apply io-adapter'], ['plugin', 'pf template apply plugin'], ['skill', 'pf template apply skill']] as const) {
    const text = fs.readFileSync(path.join(repoRoot, 'packages', 'pulpfixer', 'assets', 'skills', skill, 'SKILL.md'), 'utf8');
    assert.match(text, new RegExp(`^---\\nname: ${skill}\\n`));
    assert.ok(text.includes(template), skill);
    assert.doesNotMatch(text, /NPM_TOKEN=\S/);
  }
});

test('the anonymization template renders a private project repo whose command pf runs from the checkout', () => {
  const r = renderBundled('anonymization', { name: 'acme-data' });
  assert.deepEqual(r.values, { name: 'acme-data', summary: 'Anonymized copies of the acme-data data' });
  assert.deepEqual(renderDir(r.t, r.values), { dir: 'acme-data' });
  for (const p of ['package.json', '.gitignore', '.npmrc', 'pulpfixer.json', 'AGENTS.md', 'README.md', 'anon.project.json', 'specs/anonymize.mxspec.json', 'specs/import.mxspec.json', 'specs/orders-export.mxspec.json', 'src/index.ts', 'src/commands.ts', 'src/job.ts', 'src/plan.ts', 'src/project.ts', 'src/launch.ts', 'tests/project.test.ts', 'tests/plan.test.ts', 'tests/job.test.ts', 'tsconfig.json', 'tsconfig.build.json', 'pnpm-workspace.yaml']) assert.ok(p in r.byPath, p);
  assert.equal(r.pkg.name, '@pulpfixer/pipe-acme-data', 'pf loads the checkout as a pipe package');
  assert.equal(r.pkg.private, true);
  for (const dep of ['kit', 'plugin-io', 'plugin-db', 'plugin-s3']) assert.equal(r.pkg.dependencies[`@pulpfixer/${dep}`], `^${r.versions[`@pulpfixer/${dep}`]}`, dep);
  assert.match(r.byPath['.npmrc']!, /_authToken=\$\{NPM_TOKEN\}/);
  assert.match(r.byPath['src/commands.ts']!, /export const NAME = 'acme-data'/);
  assert.equal(JSON.parse(r.byPath['pulpfixer.json']!).name, 'acme-data');
  assert.match(r.byPath['.gitignore']!, /^\.pf\/$/m);
  assert.match(r.byPath['.gitignore']!, /^data\/$/m);
  const project = JSON.parse(r.byPath['anon.project.json']!);
  assert.equal(project.kind, 'anonymization-project');
  assert.deepEqual(Object.values(project.connections).map((c) => (c as { type: string }).type), ['db', 'file', 'db', 's3']);
  assert.deepEqual(project.sets.full.stages.map((st: { id: string }) => st.id), ['import', 'anonymize', 'output'], 'the base run is three stages');
  assert.equal(project.connections.source.connection, 'acme-data-source');
  assert.equal(JSON.parse(r.byPath['specs/anonymize.mxspec.json']!).key, 'acme-data');
  // nothing secret in the sample project
  assert.doesNotMatch(r.byPath['anon.project.json']!, /password|secret|token/i);
  assert.ok('error' in resolveParams(r.t.params, { name: 'Bad Name' }));
  assert.ok('error' in resolveParams(r.t.params, { name: '1abc' }));
});
