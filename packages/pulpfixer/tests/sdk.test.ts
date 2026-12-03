import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '@pulpfixer/kit/context';
import { allCommands } from '../src/commands/index.js';
import { NEW_KINDS } from '../src/commands/new.js';
import { commandOf, findKind, kindsOf, SDK_KINDS, sdkCommand } from '../src/commands/sdk.js';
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
    assert.match(k.id, /^[a-z]+$/);
    assert.ok(k.label && k.hint && k.where, k.id);
    assert.equal(commandOf(k), `pf sdk ${k.group} ${k.id}`);
    if (k.via === 'action') assert.match(k.flag, /^--(script|pipes|queries|bundle)$/);
    if (k.via === 'new') assert.ok(NEW_KINDS.some((n) => n.kind === k.kind), `pf new has ${k.kind}`);
    if (k.via === 'template') assert.ok(fs.existsSync(path.join(repoRoot, 'packages', `template-${k.template}`, 'template.json')), `template ${k.template} exists`);
    if (k.skill) assert.ok(fs.existsSync(path.join(repoRoot, 'packages', 'pulpfixer', 'assets', 'skills', k.skill, 'SKILL.md')), `skill ${k.skill} exists`);
  }
  assert.deepEqual(kindsOf('scratch').map((k) => k.id), ['script', 'pipes', 'queries', 'bundle']);
  assert.deepEqual(kindsOf('repo').map((k) => k.id), ['query', 'pipe', 'io', 'plugin', 'skill', 'scratch', 'empty']);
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

test('pf sdk repo query, pipe and empty go through pf new', async () => {
  const repos = mkRepo();
  await withEnv({ PF_REPOS_DIR: repos }, async () => {
    const r = await run(mkRepo(), 'repo', 'empty', 'try-sdk', '--no-git', '--no-repo');
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.statSync(path.join(repos, 'try-sdk')).isDirectory());
    const home = mkRepo();
    await withEnv({ PF_HOME: home }, async () => {
      for (const [kind, template] of [['query', 'query-package'], ['pipe', 'pipe-package']] as const) {
        const t = await run(mkRepo(), 'repo', kind, 'demo', '--offline');
        assert.notEqual(t.code, 0, 'nothing is cached, so an offline run cannot find the template');
        assert.match(t.stderr, new RegExp(template), t.stderr);
      }
    });
  });
});
