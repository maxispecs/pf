import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '@pulpfixer/kit/context';
import { allCommands } from '../src/commands/index.js';
import { NEW_KINDS } from '../src/commands/new.js';
import { commandOf, CREATE_DRIVERS, createChoices, findKind, importedKind, kindsOf, SDK_KINDS, sdkCommand } from '../src/commands/sdk.js';
import { entriesFor } from '../src/menu.js';
import { mkRepo } from './helpers.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Run `fn` with stdout / stderr captured and no terminal. */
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

const run = (cwd: string, ...args: string[]) => capture(() => sdkCommand.run(buildContext(cwd), args));

/** The JSON document in captured stdout. A test reporter can write beside it while stdout is redirected. */
function parseJson(stdout: string): unknown {
  const compact = stdout.match(/\{"schema":\d[^\n]*\}/);
  if (compact) return JSON.parse(compact[0]);
  const at = stdout.indexOf('{\n  "schema"');
  assert.ok(at !== -1, stdout.slice(0, 180));
  const text = stdout.slice(at);
  return JSON.parse(text.slice(0, text.lastIndexOf('}') + 1));
}

/** Run `fn` with the environment variables set (undefined removes one), then put them back. */
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Put the real template packages in a PF_HOME cache, the way `fetchTemplate` leaves them. */
function cacheTemplates(...names: string[]): string {
  const home = mkRepo();
  for (const name of names) {
    const dest = path.join(home, 'templates', 'node_modules', '@pulpfixer', `template-${name}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(repoRoot, 'packages', `template-${name}`), dest, { recursive: true, filter: (src) => path.basename(src) !== 'node_modules' });
  }
  return home;
}

test('pf sdk is a command and a menu entry, and takes no short name', () => {
  assert.ok(allCommands().some((c) => c.name === 'sdk'));
  assert.ok(entriesFor(buildContext(mkRepo())).some((e) => e.name === 'sdk'));
  const shortcuts = fs.readFileSync(path.join(repoRoot, 'packages', 'pulpfixer', 'src', 'commands', 'shortcuts.ts'), 'utf8');
  assert.match(shortcuts, /names: \['s'\], target: \['shortcuts'\]/, 'pf s stays the shortcut list');
});

test('SDK_KINDS: unique ids, and every kind has something to hand its work to', () => {
  const keys = SDK_KINDS.map((k) => `${k.group}:${k.id}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const k of SDK_KINDS) {
    assert.match(k.id, /^[a-z]+(-[a-z]+)*$/);
    assert.ok(k.label && k.hint && k.where, k.id);
    assert.equal(commandOf(k), `pf sdk ${k.group} ${k.id}`);
    if (k.via === 'action') assert.match(k.flag, /^--(script|pipes|queries|bundle|toolset-sample|pipes-saga|queries-saga)$/);
    if (k.via === 'new') assert.ok(NEW_KINDS.some((n) => n.kind === k.kind), `pf new has ${k.kind}`);
    if (k.via === 'template') assert.ok(fs.existsSync(path.join(repoRoot, 'packages', `template-${k.template}`, 'template.json')), `template ${k.template} exists`);
    if (k.skill) assert.ok(fs.existsSync(path.join(repoRoot, 'packages', 'pulpfixer', 'assets', 'skills', k.skill, 'SKILL.md')), `skill ${k.skill} exists`);
  }
  assert.deepEqual(kindsOf('scratch').map((k) => k.id), ['script', 'pipes', 'queries', 'bundle', 'toolset', 'pipes-saga', 'queries-saga']);
  assert.deepEqual(kindsOf('repo').map((k) => k.id), ['query', 'pipe', 'anon', 'io', 'plugin', 'skill', 'scratch', 'scratch-multi', 'pipe-multi', 'query-multi', 'empty']);
  assert.equal(findKind('repo', 'anon')?.skill, 'mxspec');
  assert.equal(findKind('repo', 'plugin')?.via, 'template');
  assert.equal(findKind('repo', 'nope'), undefined);
});

test('the kinds cover every kind of pf new', () => {
  for (const n of NEW_KINDS) assert.ok(SDK_KINDS.some((k) => k.via === 'new' && k.kind === n.kind), n.kind);
});

test('without a terminal: usage, and a usage error for an unknown word or kind', async () => {
  const cwd = mkRepo();
  const bare = await run(cwd);
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /pf sdk scratch/);
  assert.match(bare.stderr, /pf sdk repo/);
  assert.equal((await run(cwd, 'help')).code, 0);
  const bad = await run(cwd, 'nope');
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /unknown "nope"/);
  const kind = await run(cwd, 'repo', 'nope');
  assert.equal(kind.code, 2);
  assert.match(kind.stderr, /unknown repo kind "nope"/);
  assert.match(kind.stderr, /plugin, skill/);
  assert.equal((await run(cwd, 'repo')).code, 2);
  assert.equal((await run(cwd, 'list', 'extra')).code, 2);
});

test('pf sdk list: text and json', async () => {
  const text = await run(mkRepo(), 'list');
  assert.equal(text.code, 0);
  for (const k of SDK_KINDS) assert.ok(text.stdout.includes(commandOf(k)), commandOf(k));
  const json = await run(mkRepo(), 'list', '--json');
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.stdout) as { schema: number; kinds: { group: string; id: string; command: string; skill: string | null }[] };
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.kinds.length, SDK_KINDS.length);
  assert.deepEqual(parsed.kinds.find((k) => k.id === 'plugin'), { group: 'repo', id: 'plugin', label: 'Plugin', summary: findKind('repo', 'plugin')!.hint, where: findKind('repo', 'plugin')!.where, command: 'pf sdk repo plugin', skill: 'plugin' });
});

test('pf sdk scratch makes the same action as pf action new', async () => {
  const home = mkRepo();
  await withEnv({ PF_HOME: home }, async () => {
    const cwd = mkRepo();
    const dry = await run(cwd, 'scratch', 'pipes', 'demo-pipes', '--global', '--dry-run');
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stderr, /Would create .*demo-pipes/);
    assert.equal(fs.existsSync(path.join(home, 'actions')), false, 'a dry run writes nothing');

    const pipes = await run(cwd, 'scratch', 'pipes', 'demo-pipes', '--global');
    assert.equal(pipes.code, 0, pipes.stderr);
    const dir = path.join(home, 'actions', 'demo-pipes');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['action.json', 'index.mjs']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'action.json'), 'utf8')).contains, ['pipes']);

    const bundle = await run(cwd, 'scratch', 'bundle', 'demo-bundle', '--global');
    assert.equal(bundle.code, 0, bundle.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'actions', 'demo-bundle', 'action.json'), 'utf8')).contains, ['pipes', 'queries']);

    // No kind: it is the name, and without a terminal pf action new makes a script.
    const script = await run(cwd, 'scratch', 'demo-script', '--global');
    assert.equal(script.code, 0, script.stderr);
    assert.deepEqual(fs.readdirSync(path.join(home, 'actions', 'demo-script')).sort(), ['action.json', 'run.sh']);

    assert.equal((await run(cwd, 'scratch', 'pipes', 'demo-pipes', '--global')).code, 1, 'an existing action is not overwritten');
    assert.equal((await run(cwd, 'scratch', 'queries', 'Bad Name', '--global')).code, 2);
  });
});

test('pf sdk repo hands plugin, skill and io to pf template apply', async () => {
  const home = cacheTemplates('plugin', 'skill', 'io-adapter');
  const repos = mkRepo();
  await withEnv({ PF_HOME: home, PF_REPOS_DIR: repos }, async () => {
    const cwd = mkRepo();
    for (const [kind, name, folder, pkg] of [
      ['plugin', 'acme-api', 'plugin-acme-api', '@pf-plugins/acme-api'],
      ['skill', 'release-notes', 'skill-release-notes', '@pf-skills/release-notes'],
      ['io', 'acme', 'io-acme', '@pulpfixer/io-acme'],
    ] as const) {
      const dry = await run(cwd, 'repo', kind, name, '--offline', '--dry-run', '--no-git', '--no-repo');
      assert.equal(dry.code, 0, dry.stderr);
      assert.match(dry.stderr, new RegExp(`Would create .*${folder}`));
      assert.equal(fs.existsSync(path.join(repos, folder)), false);

      const r = await run(cwd, 'repo', kind, name, '--offline', '--no-git', '--no-repo');
      assert.equal(r.code, 0, r.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(repos, folder, 'package.json'), 'utf8')).name, pkg);
      assert.ok(r.stderr.includes(`it follows AGENTS.md and the ${findKind('repo', kind)!.skill} skill`), r.stderr);
    }
    const again = await run(cwd, 'repo', 'plugin', 'acme-api', '--offline', '--no-git', '--no-repo');
    assert.equal(again.code, 1, 'an existing repo is refused');
    assert.equal((await run(cwd, 'repo', 'plugin', 'Bad Name', '--offline', '--no-git', '--no-repo')).code, 2);
  });
});

test('pf sdk repo query, pipe, anon and empty go through pf new', async () => {
  const repos = mkRepo();
  await withEnv({ PF_REPOS_DIR: repos }, async () => {
    const r = await run(mkRepo(), 'repo', 'empty', 'try-sdk', '--no-git', '--no-repo');
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.statSync(path.join(repos, 'try-sdk')).isDirectory());
    const home = mkRepo();
    await withEnv({ PF_HOME: home }, async () => {
      for (const [kind, template] of [['query', 'query-package'], ['pipe', 'pipe-package'], ['anon', 'anonymization']] as const) {
        const t = await run(mkRepo(), 'repo', kind, 'demo', '--offline');
        assert.notEqual(t.code, 0, 'nothing is cached, so an offline run cannot find the template');
        assert.match(t.stderr, new RegExp(template), t.stderr);
      }
    });
  });
});

// ---- create and library (the desktop app's Create and Library screens) ----

test('pf sdk list --json carries what create takes: simple and multi-level choices that each point at a real kind', async () => {
  const repos = mkRepo();
  await withEnv({ PF_REPOS_DIR: repos, PF_HOME: mkRepo() }, async () => {
    const r = await run(mkRepo(), 'list', '--json');
    const doc = JSON.parse(r.stdout) as { create: { whats: { id: string }[]; layouts: { id: string }[]; wheres: { id: string }[]; drivers: string[]; choices: { what: string; where: string; layout: string; kind: string; lands: string; options: string[] }[] } };
    assert.deepEqual(doc.create.whats.map((w) => w.id), ['scratch', 'pipe', 'query', 'anon']);
    assert.deepEqual(doc.create.layouts.map((l) => l.id), ['simple', 'multi']);
    assert.deepEqual(doc.create.wheres.map((w) => w.id), ['local', 'repo']);
    assert.deepEqual(doc.create.drivers, CREATE_DRIVERS);
    assert.equal(doc.create.choices.length, 13, 'seven simple (anon is a repo only) and six multi-level');
    assert.deepEqual(doc.create.choices.slice(0, 7).map((c) => c.layout), Array(7).fill('simple'), 'simple ones come first');
    for (const c of createChoices()) {
      const [group, id] = c.kind.split(':');
      assert.ok(findKind(group as 'scratch' | 'repo', id!), c.kind);
      assert.match(c.lands, /<name>/);
    }
    const lands = Object.fromEntries(doc.create.choices.filter((c) => c.layout === 'simple').map((c) => [`${c.what}:${c.where}`, c.lands]));
    assert.equal(lands['anon:repo'], `${repos}/<name>`);
    assert.equal(lands['query:repo'], `${repos}/query-<name>`, 'a new repo lands in the repos folder');
    assert.equal(lands['pipe:repo'], `${repos}/pipe-<name>`);
    assert.match(lands['query:local']!, /actions\/<name>$/);
    assert.deepEqual(doc.create.choices.filter((c) => c.options.length).map((c) => `${c.what}:${c.where}:${c.layout}`), ['query:repo:simple', 'query:repo:multi']);
  });
});

test('pf sdk create makes a scratch action locally and says where, in json', async () => {
  const home = mkRepo();
  await withEnv({ PF_HOME: home }, async () => {
    const cwd = mkRepo();
    const dry = await run(cwd, 'create', 'try-it', '--what', 'pipe', '--where', 'local', '--dry-run', '--json');
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).created, false);
    assert.equal(fs.existsSync(path.join(home, 'actions')), false, 'a dry run writes nothing');

    for (const [what, kind, entry] of [['scratch', 'scratch:script', 'run.sh'], ['pipe', 'scratch:pipes', 'index.mjs'], ['query', 'scratch:queries', 'index.mjs']] as const) {
      const r = await run(cwd, 'create', `made-${what}`, '--what', what, '--where', 'local', '--summary', `a ${what}`, '--json');
      assert.equal(r.code, 0, r.stderr);
      const doc = JSON.parse(r.stdout) as { schema: number; kind: string; name: string; dir: string; entry: string; created: boolean };
      assert.equal(doc.schema, 1);
      assert.equal(doc.kind, kind);
      assert.equal(doc.created, true);
      assert.equal(fs.realpathSync(doc.dir), fs.realpathSync(path.join(home, 'actions', `made-${what}`)));
      assert.equal(path.basename(doc.entry), entry);
      assert.equal(JSON.parse(fs.readFileSync(path.join(doc.dir, 'action.json'), 'utf8')).summary, `a ${what}`);
    }
    // stdout is the json and nothing else; without --json there is none
    const plain = await run(cwd, 'create', 'made-plain', '--what', 'scratch', '--where', 'local');
    assert.equal(plain.code, 0);
    assert.equal(plain.stdout, '');
  });
});

test('pf sdk create --layout multi makes a toolset or a saga locally, and says which', async () => {
  const home = mkRepo();
  await withEnv({ PF_HOME: home }, async () => {
    const cwd = mkRepo();
    for (const [what, kind] of [['scratch', 'scratch:toolset'], ['pipe', 'scratch:pipes-saga'], ['query', 'scratch:queries-saga']] as const) {
      const r = await run(cwd, 'create', `multi-${what}`, '--what', what, '--where', 'local', '--layout', 'multi', '--json');
      assert.equal(r.code, 0, r.stderr);
      const doc = JSON.parse(r.stdout) as { layout: string; kind: string; dir: string; entry: string | null };
      assert.equal(doc.layout, 'multi');
      assert.equal(doc.kind, kind);
      assert.ok(doc.entry && fs.existsSync(doc.entry), `${what} has a first file to open`);
    }
    const set = path.join(home, 'actions', 'multi-scratch');
    assert.equal(JSON.parse(fs.readFileSync(path.join(set, 'action.json'), 'utf8')).toolset, true);
    assert.ok(fs.existsSync(path.join(set, 'steps', 'second', 'run.sh')), 'a nested toolset with tools');
    assert.match(fs.readFileSync(path.join(home, 'actions', 'multi-pipe', 'index.mjs'), 'utf8'), /sagas:/);
    assert.match(fs.readFileSync(path.join(home, 'actions', 'multi-query', 'index.mjs'), 'utf8'), /sagas:/);
    // the default layout is simple and says so
    const simple = JSON.parse((await run(cwd, 'create', 'plain-one', '--what', 'scratch', '--where', 'local', '--json')).stdout) as { layout: string };
    assert.equal(simple.layout, 'simple');
    // a layout that is not offered, and one that does not exist
    assert.equal((await run(cwd, 'create', 'x2', '--what', 'anon', '--where', 'local')).code, 2);
    assert.equal((await run(cwd, 'create', 'x2', '--what', 'anon', '--where', 'repo', '--layout', 'multi')).code, 2);
    assert.equal((await run(cwd, 'create', 'x2', '--what', 'pipe', '--where', 'local', '--layout', 'deep')).code, 2);
  });
});

test('pf sdk create --layout multi makes a multi-level repo from its template', async () => {
  const home = cacheTemplates('scratch-multi', 'pipe-multi', 'query-multi', 'anonymization');
  const repos = mkRepo();
  await withEnv({ PF_HOME: home, PF_REPOS_DIR: repos }, async () => {
    const cwd = mkRepo();
    for (const [what, name, folder, layout] of [
      ['scratch', 'deep', 'deep', 'multi'],
      ['pipe', 'flow', 'pipe-flow', 'multi'],
      ['query', 'stages', 'query-stages', 'multi'],
      ['anon', 'masked', 'masked', 'simple'],
    ] as const) {
      const r = await run(cwd, 'create', name, '--what', what, '--where', 'repo', '--layout', layout, '--offline', '--no-git', '--json');
      assert.equal(r.code, 0, r.stderr);
      const doc = parseJson(r.stdout) as { dir: string; layout: string; created: boolean };
      assert.equal(doc.dir, path.join(repos, folder));
      assert.equal(doc.layout, layout);
      assert.ok(fs.existsSync(path.join(repos, folder, 'pulpfixer.json')) || fs.existsSync(path.join(repos, folder, 'package.json')), folder);
    }
    assert.match(fs.readFileSync(path.join(repos, 'pipe-flow', 'src', 'index.ts'), 'utf8'), /deliver/);
    assert.match(fs.readFileSync(path.join(repos, 'query-stages', 'src', 'index.ts'), 'utf8'), /refresh/);
    assert.ok(fs.existsSync(path.join(repos, 'masked', 'anon.project.json')));
  });
});

test('pf sdk create refuses what it cannot make, with exit 2 for usage and 1 for a clash', async () => {
  await withEnv({ PF_HOME: mkRepo(), PF_REPOS_DIR: mkRepo() }, async () => {
    const cwd = mkRepo();
    assert.equal((await run(cwd, 'create', '--what', 'pipe', '--where', 'local')).code, 2, 'a name is needed');
    assert.equal((await run(cwd, 'create', 'x1', '--what', 'nope', '--where', 'local')).code, 2);
    assert.equal((await run(cwd, 'create', 'x1', '--what', 'pipe', '--where', 'there')).code, 2);
    assert.equal((await run(cwd, 'create', 'x1', '--what', 'pipe', '--where', 'local', '--driver', 'postgres')).code, 2, '--driver is for a query repo');
    assert.equal((await run(cwd, 'create', 'x1', '--what', 'query', '--where', 'repo', '--driver', 'oracle')).code, 2);
    assert.equal((await run(cwd, 'create', 'Bad Name', '--what', 'pipe', '--where', 'local')).code, 2);
    assert.equal((await run(cwd, 'create', 'x1', '--what', 'pipe', '--where', 'local', '--summary', ' ')).code, 2);
    assert.equal((await run(cwd, 'create', 'x1', '--what', 'pipe', '--where', 'local')).code, 0);
    const again = await run(cwd, 'create', 'x1', '--what', 'pipe', '--where', 'local', '--json');
    assert.equal(again.code, 1, 'an existing action is not overwritten');
    assert.equal(again.stdout, '');
  });
});

test('pf sdk create makes a repo from the template without a question, and says where', async () => {
  const home = cacheTemplates('scratch', 'query-package', 'pipe-package');
  const repos = mkRepo();
  await withEnv({ PF_HOME: home, PF_REPOS_DIR: repos }, async () => {
    const cwd = mkRepo();
    for (const [what, folder, entry] of [['scratch', 'my-scratch', 'src/cli.ts'], ['pipe', 'pipe-my-pipe', 'src/index.ts'], ['query', 'query-my-query', 'src/index.ts']] as const) {
      const name = what === 'scratch' ? folder : folder.replace(/^(pipe|query)-/, '');
      const dry = await run(cwd, 'create', name, '--what', what, '--where', 'repo', '--offline', '--no-git', '--dry-run', '--json');
      assert.equal(dry.code, 0, dry.stderr);
      assert.equal((parseJson(dry.stdout) as { created: boolean }).created, false);
      assert.equal(fs.existsSync(path.join(repos, folder)), false);

      const r = await run(cwd, 'create', name, '--what', what, '--where', 'repo', '--offline', '--no-git', '--summary', `my ${what}`, '--json');
      assert.equal(r.code, 0, r.stderr);
      const doc = parseJson(r.stdout) as { dir: string; entry: string | null; created: boolean; kind: string };
      assert.equal(doc.dir, path.join(repos, folder));
      assert.equal(doc.entry, path.join(repos, folder, entry));
      assert.match(r.stderr, /Link/, 'pf repo --no-deploy runs with no terminal');
    }
    const scratchCfg = JSON.parse(fs.readFileSync(path.join(repos, 'my-scratch', 'pulpfixer.json'), 'utf8')) as { id: string; commands: { list: { run: string } }; actions: { repo: { featured: boolean } } };
    assert.match(scratchCfg.id, /^[a-z0-9][a-z0-9-]+$/);
    assert.equal(scratchCfg.commands.list.run, 'pnpm ask');
    assert.equal(scratchCfg.actions.repo.featured, true);
    assert.ok(fs.existsSync(path.join(home, 'repos', `${scratchCfg.id}.json`)));
    const linked = parseJson((await run(cwd, 'library', '--json')).stdout) as { repos: { name: string }[]; remembered: { dir: string; id: string }[]; made: { name: string; what: string }[] };
    assert.ok(linked.repos.some((item) => item.name === 'my-scratch'));
    assert.ok(linked.remembered.some((item) => item.dir === path.join(repos, 'my-scratch') && item.id === scratchCfg.id));
    assert.deepEqual(
      linked.made.map((item) => [item.name, item.what]).sort(),
      [['my-scratch', 'scratch'], ['pipe-my-pipe', 'pipe'], ['query-my-query', 'query']].sort(),
    );
    // a query package starts from the database it was given, sqlite when none
    assert.match(fs.readFileSync(path.join(repos, 'query-my-query', 'src', 'index.ts'), 'utf8'), /driver: 'sqlite'/);
    const pg = await run(cwd, 'create', 'pg', '--what', 'query', '--where', 'repo', '--driver', 'postgres', '--offline', '--no-git', '--json');
    assert.equal(pg.code, 0, pg.stderr);
    assert.match(fs.readFileSync(path.join(repos, 'query-pg', 'src', 'index.ts'), 'utf8'), /driver: 'postgres'/);
    const clash = await run(cwd, 'create', 'pg', '--what', 'query', '--where', 'repo', '--offline', '--no-git', '--json');
    assert.equal(clash.code, 1, 'an existing repo is refused');
    assert.equal(clash.stdout, '');
  });
});

test('pf sdk library lists scratch actions and imported packages', async () => {
  const home = mkRepo();
  await withEnv({ PF_HOME: home }, async () => {
    const cwd = mkRepo();
    const empty = JSON.parse((await run(cwd, 'library', '--json')).stdout) as { schema: number; scratches: unknown[]; problems: unknown[]; imported: unknown[] };
    assert.deepEqual([empty.schema, empty.scratches, empty.problems, empty.imported], [1, [], [], []]);
    assert.match((await run(cwd, 'library')).stdout, /none yet/);

    await run(cwd, 'create', 'one-script', '--what', 'scratch', '--where', 'local', '--summary', 'does one thing');
    await run(cwd, 'create', 'two-queries', '--what', 'query', '--where', 'local');
    fs.mkdirSync(path.join(home, 'actions', 'broken'), { recursive: true });
    fs.writeFileSync(path.join(home, 'actions', 'broken', 'action.json'), '{ not json');
    // imported: what `pf plugin install` remembers in ~/.pf/plugins
    for (const [pkg, version] of [['@pulpfixer/pipe-billing', '1.2.0'], ['@pulpfixer/io-s3', '0.4.0'], ['@pf-plugins/jira', '2.0.0']] as const) {
      const dir = path.join(home, 'plugins', 'node_modules', ...pkg.split('/'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version }));
    }
    fs.writeFileSync(path.join(home, 'plugins', 'package.json'), JSON.stringify({ name: 'pf-plugins', private: true, dependencies: { '@pulpfixer/pipe-billing': '1.2.0', '@pulpfixer/io-s3': '0.4.0', '@pf-plugins/jira': '2.0.0' } }));

    const doc = JSON.parse((await run(cwd, 'library', '--json')).stdout) as {
      scratches: { name: string; scope: string; kind: string; summary: string; dir: string; entry: string | null }[];
      problems: { dir: string; error: string }[];
      imported: { name: string; package: string; version: string; kind: string; loaded: boolean; dir: string }[];
    };
    assert.deepEqual(doc.scratches.map((a) => [a.name, a.scope, a.kind]), [['one-script', 'global', 'script'], ['two-queries', 'global', 'queries']]);
    assert.equal(doc.scratches[0]!.summary, 'does one thing');
    assert.equal(path.basename(doc.scratches[0]!.entry!), 'run.sh');
    assert.equal(path.basename(doc.scratches[1]!.entry!), 'index.mjs');
    assert.equal(doc.problems.length, 1);
    assert.match(doc.problems[0]!.error, /not valid JSON/);
    assert.deepEqual(doc.imported.map((p) => [p.name, p.package, p.version, p.kind]), [
      ['jira', '@pf-plugins/jira', '2.0.0', 'plugin'],
      ['io-s3', '@pulpfixer/io-s3', '0.4.0', 'io'],
      ['pipe-billing', '@pulpfixer/pipe-billing', '1.2.0', 'pipes'],
    ]);
    const text = (await run(cwd, 'library')).stdout;
    assert.match(text, /one-script/);
    assert.match(text, /pipe-billing/);
    assert.equal((await run(cwd, 'library', 'extra')).code, 2);
  });
});

test('pf sdk library lists the repos folder: repos with commands of their own and pipe / query packages', async () => {
  const repos = mkRepo({
    'tool/pulpfixer.json': JSON.stringify({ commands: { hello: { run: 'echo hi', description: 'Say hi' }, build: 'make' } }),
    'tool/package.json': JSON.stringify({ name: 'tool' }),
    'pipe-billing/package.json': JSON.stringify({ name: '@pulpfixer/pipe-billing', exports: { '.': './dist/index.js' } }),
    'query-rev/package.json': JSON.stringify({ name: '@pulpfixer/query-rev' }),
    'nothing/package.json': JSON.stringify({ name: 'nothing' }),
    '.hidden/pulpfixer.json': JSON.stringify({ commands: { x: 'y' } }),
    'a-file.txt': 'x',
  });
  await withEnv({ PF_REPOS_DIR: repos, PF_HOME: mkRepo() }, async () => {
    const doc = JSON.parse((await run(mkRepo(), 'library', '--json')).stdout) as {
      repos: { name: string; kind: string; package: string | null; current: boolean; commands: { name: string; summary: string }[] }[];
      remembered: unknown[];
      made: { name: string; what: string }[];
    };
    assert.deepEqual(doc.repos.map((r) => [r.name, r.kind, r.package]), [
      ['pipe-billing', 'pipes', 'billing'],
      ['query-rev', 'queries', 'rev'],
      ['tool', 'commands', null],
    ]);
    assert.deepEqual(doc.repos[2]!.commands, [{ name: 'hello', summary: 'Say hi', argv: ['hello'] }, { name: 'build', summary: 'make', argv: ['build'] }]);
    assert.ok(doc.repos.every((r) => r.current === false));
    assert.deepEqual(doc.remembered, []);
    assert.deepEqual(doc.made.map((r) => [r.name, r.what]), [
      ['pipe-billing', 'pipe'],
      ['query-rev', 'query'],
    ]);
    assert.match((await run(mkRepo(), 'library')).stdout, /Repos[\s\S]*tool/);
    assert.match((await run(mkRepo(), 'library')).stdout, /Remembered[\s\S]*none yet/);
    assert.match((await run(mkRepo(), 'library')).stdout, /Scratch, pipe and query[\s\S]*pipe-billing/);
  });
});

test('pf sdk library add remembers a scratch, pipe or query, and refuses anything else', async () => {
  const home = mkRepo();
  const outside = mkRepo({ 'package.json': JSON.stringify({ name: 'side', version: '0.1.0' }), '.git/HEAD': 'ref: refs/heads/main\n' });
  await withEnv({ PF_HOME: home, PF_REPOS_DIR: mkRepo() }, async () => {
    const cwd = mkRepo();
    const missing = await run(cwd, 'library', 'add', path.join(outside, 'no-such'), '--json');
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout, '');
    assert.equal(fs.existsSync(path.join(home, 'repos')), false, 'a missing folder writes no record');
    const file = await run(cwd, 'library', 'add', path.join(outside, 'package.json'), '--json');
    assert.equal(file.code, 1);
    assert.equal(file.stdout, '');
    assert.equal((await run(cwd, 'library', 'add')).code, 2);
    assert.equal((await run(cwd, 'library', 'add', outside, 'extra')).code, 2);

    const other = await run(cwd, 'library', 'add', outside, '--json');
    assert.equal(other.code, 1);
    assert.match(other.stderr, /not a scratch, pipe or query/);
    assert.equal(fs.existsSync(path.join(home, 'repos')), false, 'a folder that is not a scratch, pipe or query writes no record');
    assert.equal(fs.existsSync(path.join(outside, 'pulpfixer.json')), false);

    fs.writeFileSync(path.join(outside, 'pulpfixer.json'), JSON.stringify({ name: 'side', commands: { hello: { run: 'pnpm --silent start hello', description: 'Run the sample command' } } }));
    const added = await run(cwd, 'library', 'add', outside, '--json');
    assert.equal(added.code, 0, added.stderr);
    const made = parseJson(added.stdout) as { schema: number; dir: string; id: string; name: string; what: string };
    assert.equal(made.schema, 1);
    assert.equal(made.dir, outside);
    assert.equal(made.name, 'side');
    assert.equal(made.what, 'scratch');
    assert.match(made.id, /^[a-z0-9][a-z0-9-]+$/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outside, 'pulpfixer.json'), 'utf8')).id, made.id);
    const doc = parseJson((await run(cwd, 'library', '--json')).stdout) as { repos: { dir: string }[]; remembered: { id: string; dir: string; name: string }[]; made: { what: string; dir: string; name: string }[] };
    assert.deepEqual(doc.repos, []);
    assert.deepEqual(doc.remembered.map((r) => [r.id, r.dir, r.name]), [[made.id, outside, 'side']]);
    assert.deepEqual(doc.made.map((r) => [r.what, r.dir, r.name]), [['scratch', outside, 'side']]);
  });
});

test('importedKind names what a package holds from its name', () => {
  assert.equal(importedKind('@pulpfixer/pipe-x'), 'pipes');
  assert.equal(importedKind('@pulpfixer/query-x'), 'queries');
  assert.equal(importedKind('@pulpfixer/io-x'), 'io');
  assert.equal(importedKind('@pulpfixer/db-x'), 'database');
  assert.equal(importedKind('@pf-plugins/x'), 'plugin');
});
