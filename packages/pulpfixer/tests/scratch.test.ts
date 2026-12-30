import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '@pulpfixer/kit/context';
import { listActions } from '../src/commands/actions.js';
import { allCommands } from '../src/commands/index.js';
import { shortcutLines } from '../src/commands/shortcutlist.js';
import { scaffoldFiles } from '../src/commands/action.js';
import { entriesFor } from '../src/menu.js';
import { reservedWith, shortcutSet } from '../src/shortcutconfig.js';
import { json, mkRepo } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'src', 'bin', 'pf.ts');
const loader = path.join(root, '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');

/** Run pf in `cwd` with its own PF_HOME (no terminal: stdin is closed). */
function pf(cwd: string, home: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', PF_NO_UPDATE_CHECK: '1', PF_NO_TRAVOLTA: '1', PF_HOME: home };
  delete env.FORCE_COLOR;
  const r = spawnSync(process.execPath, ['--conditions=source', '--import', loader, entry, ...args], { cwd, encoding: 'utf8', env, input: '' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const repo = () => mkRepo({ '.git/HEAD': '', 'package.json': json({ name: 'demo', scripts: { dev: 'vite' } }), 'pnpm-lock.yaml': '' });

function withHome<T>(home: string, fn: () => T): T {
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
}

const reserved = () => reservedWith(allCommands().map((c) => c.name));

test('pf action new writes a script action and pf <name> runs it with args and the pf environment', () => {
  const home = mkRepo({});
  const dir = repo();
  const made = pf(dir, home, 'action', 'new', 'hello', '--global', '--summary', 'Say hi');
  assert.equal(made.code, 0, made.err);
  const folder = path.join(home, 'actions', 'hello');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['action.json', 'run.sh']);
  assert.ok(fs.statSync(path.join(folder, 'run.sh')).mode & 0o100, 'run.sh is executable');

  fs.writeFileSync(path.join(folder, 'run.sh'), '#!/bin/sh\necho "args=$* action=$PF_ACTION cwd=$PF_CWD repo=$PF_REPO_ROOT"\n', { mode: 0o755 });
  const run = pf(dir, home, 'hello', 'one', 'two words');
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /args=one two words action=hello/);
  assert.ok(run.out.includes(`cwd=${fs.realpathSync(dir)}`), run.out);
  assert.ok(run.out.includes(`repo=${fs.realpathSync(dir)}`), run.out);

  const dry = pf(dir, home, 'hello', '--dry-run');
  assert.equal(dry.code, 0);
  assert.match(dry.err, /would run \.\/run\.sh/);
  assert.equal(dry.out, '');
  // Also reachable as `pf action run`.
  assert.match(pf(dir, home, 'action', 'run', 'hello', 'x').out, /args=x /);
});

test('pf action new refuses built-in names, existing actions and mixed flags; a dry run writes nothing', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'action', 'new', 'dev', '--global').code, 2);
  assert.equal(pf(dir, home, 'action', 'new', 'ds', '--global').code, 2);
  assert.equal(pf(dir, home, 'action', 'new', 'Bad_Name', '--global').code, 2);
  assert.equal(pf(dir, home, 'action', 'new', 'x', '--pipes', '--queries', '--global').code, 2);
  assert.equal(pf(dir, home, 'action', 'new', 'x', '--repo', '--global').code, 2);
  assert.equal(pf(dir, home, 'action', 'new', 'nope', '--global', '--dry-run').code, 0);
  assert.equal(fs.existsSync(path.join(home, 'actions')), false);
  assert.equal(pf(dir, home, 'action', 'new', 'dup', '--global').code, 0);
  assert.equal(pf(dir, home, 'action', 'new', 'dup', '--global').code, 1);
  // Without a name there is nothing to ask without a terminal.
  assert.equal(pf(dir, home, 'action', 'new').code, 2);
});

test('a repo action goes under .pf/actions and the folder stays out of git', () => {
  const home = mkRepo({});
  const dir = repo();
  const r = pf(dir, home, 'action', 'new', 'local-one', '--repo');
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(dir, '.pf', 'actions', 'local-one', 'action.json')));
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\.pf\/$/m);
  assert.equal(fs.readFileSync(path.join(dir, '.pf', '.gitignore'), 'utf8'), '*\n');
  assert.equal(pf(dir, home, 'action', 'new', 'x', '--repo').code, 0);
  // --repo outside a repo is a usage error.
  assert.equal(pf(mkRepo({}), home, 'action', 'new', 'y', '--repo').code, 2);
});

test('scaffolds for every kind parse and name what they hold', () => {
  for (const [kind, contains] of [
    ['pipes', ['pipes']],
    ['queries', ['queries']],
    ['bundle', ['pipes', 'queries']],
  ] as const) {
    const s = scaffoldFiles('thing', 'A thing', kind);
    assert.deepEqual(s.manifest.contains, contains);
    assert.equal(s.manifest.package?.entry, 'index.mjs');
    assert.match(s.files['index.mjs']!.text, /export default/);
  }
  const s = scaffoldFiles('thing', 'A thing', 'script');
  assert.equal(s.manifest.run, './run.sh');
  assert.equal(s.files['run.sh']!.exec, true);
});

test('--toolset-sample makes a toolset with a tool and a nested toolset, and pf runs them', () => {
  const home = mkRepo({});
  const dir = repo();
  const made = pf(dir, home, 'action', 'new', 'kit', '--global', '--toolset-sample');
  assert.equal(made.code, 0, made.err);
  const folder = path.join(home, 'actions', 'kit');
  for (const f of ['action.json', 'hello/run.sh', 'steps/action.json', 'steps/first/run.sh', 'steps/second/run.sh']) assert.ok(fs.existsSync(path.join(folder, f)), f);
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'steps', 'action.json'), 'utf8')).toolset, true);
  assert.ok(fs.statSync(path.join(folder, 'steps', 'first', 'run.sh')).mode & 0o100);
  const hello = pf(dir, home, 'kit', 'hello');
  assert.equal(hello.code, 0, hello.err);
  assert.match(hello.out, /hello from kit hello/);
  const second = pf(dir, home, 'kit', 'steps', 'second');
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /hello from kit steps second/);
  // it needs two free levels, so a toolset already two deep cannot take the starter
  assert.equal(pf(dir, home, 'action', 'new', 'kit/steps/deeper', '--toolset').code, 0);
  assert.equal(pf(dir, home, 'action', 'new', 'kit/steps/deeper/more', '--toolset-sample').code, 2);
  // a dry run lists the tools and writes nothing
  const dry = pf(dir, home, 'action', 'new', 'other', '--global', '--toolset-sample', '--dry-run');
  assert.equal(dry.code, 0);
  assert.match(dry.err, /steps\/first\/action\.json/);
  assert.equal(fs.existsSync(path.join(home, 'actions', 'other')), false);
});

test('--pipes-saga and --queries-saga make a bundle with a saga of three stages', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'action', 'new', 'flow', '--global', '--pipes-saga').code, 0);
  assert.equal(pf(dir, home, 'action', 'new', 'stages', '--global', '--queries-saga').code, 0);
  for (const [name, saga] of [['flow', 'deliver'], ['stages', 'refresh']] as const) {
    const manifest = JSON.parse(fs.readFileSync(path.join(home, 'actions', name, 'action.json'), 'utf8')) as { contains: string[] };
    assert.deepEqual(manifest.contains, [name === 'flow' ? 'pipes' : 'queries']);
    const text = fs.readFileSync(path.join(home, 'actions', name, 'index.mjs'), 'utf8');
    assert.match(text, new RegExp(`${saga}: \\{`));
    assert.equal((text.match(/\{ id: '/g) ?? []).length, 3, 'three stages');
    fs.writeFileSync(path.join(home, 'own-trust.json'), json({ paths: ['flow', 'stages'].map((n) => fs.realpathSync(path.join(home, 'actions', n))) }));
  }
  // the pipes saga really runs, stage after stage, under pf
  const run = pf(dir, home, 'flow', 'deliver', '--yes', '--plain');
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /stage 1\/3 Import/);
  assert.match(run.err, /stage 3\/3 Output/);
  assert.match(run.out + run.err, /TWO/);
  const only = pf(dir, home, 'flow', 'deliver', '--only', 'process', '--yes', '--plain');
  assert.equal(only.code, 0, only.err);
  assert.doesNotMatch(only.err, /== stage .* Import/);
  // the queries saga is listed with its stages
  const listed = pf(dir, home, 'stages', 'list', '--json');
  assert.equal(listed.code, 0, listed.err);
  const catalog = JSON.parse(listed.out) as { sagas: { name: string; stages: { id: string }[] }[] };
  assert.deepEqual(catalog.sagas.find((x) => x.name === 'refresh')?.stages.map((x) => x.id), ['prepare', 'load', 'report']);
});

test('a bundle runs only from a trusted folder, and its pipe runs with --dry-run', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'action', 'new', 'bnd', '--global', '--pipes').code, 0);

  const untrusted = pf(dir, home, 'bnd', 'sample');
  assert.equal(untrusted.code, 1);
  assert.match(untrusted.err, /not loaded \(no terminal to confirm\)/);

  fs.writeFileSync(path.join(home, 'own-trust.json'), json({ paths: [fs.realpathSync(path.join(home, 'actions', 'bnd'))] }));
  const listed = pf(dir, home, 'bnd');
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out + listed.err, /sample/);
  const run = pf(dir, home, 'bnd', 'sample', '--yes');
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /one/);
  assert.match(run.out, /two/);
  const dry = pf(dir, home, 'bnd', 'sample', '--dry-run');
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /would/);
});

test('a bundle holding pipes and queries picks the command by its first argument', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'action', 'new', 'both', '--global', '--bundle').code, 0);
  fs.writeFileSync(path.join(home, 'own-trust.json'), json({ paths: [fs.realpathSync(path.join(home, 'actions', 'both'))] }));
  const pipes = pf(dir, home, 'both', 'pipes', 'sample', '--yes');
  assert.equal(pipes.code, 0, pipes.err);
  assert.match(pipes.out, /one/);
  const bad = pf(dir, home, 'both', 'nothing');
  assert.equal(bad.code, 2);
  assert.match(bad.err, /has no command "nothing"/);
});

test('a bundle whose entry leads outside its folder is not loaded', () => {
  const home = mkRepo({});
  const outside = mkRepo({ 'evil.mjs': 'export default { name: "evil", summary: "x", commands: [] };\n' });
  const folder = path.join(home, 'actions', 'evil');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'action.json'), json({ summary: 'evil', package: { entry: 'link.mjs' } }));
  fs.symlinkSync(path.join(outside, 'evil.mjs'), path.join(folder, 'link.mjs'));
  fs.writeFileSync(path.join(home, 'own-trust.json'), json({ paths: [fs.realpathSync(folder)] }));
  const r = pf(repo(), home, 'evil');
  assert.equal(r.code, 1);
  assert.match(r.err, /leads outside the action folder/);
});

test('shortcuts: yours work, extra args pass through, and a built-in name is refused', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'shortcut', 'add', 'vv', 'versions', '--summary', 'What is installed').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')), { shortcuts: { vv: { target: ['versions'], summary: 'What is installed' } } });
  assert.equal(pf(dir, home, 'vv', '--json').code, 0);
  assert.match(pf(dir, home, 'shortcut').out, /pf vv\s+=\s+pf versions\s+\(user\)/);
  assert.match(pf(dir, home, 'shortcuts').out, /Yours[\s\S]*\bvv, versions/);

  assert.equal(pf(dir, home, 'shortcut', 'add', 'ds', 'versions').code, 2, 'built-in shortcut');
  assert.equal(pf(dir, home, 'shortcut', 'add', 'dev', 'versions').code, 2, 'built-in command');
  assert.equal(pf(dir, home, 'shortcut', 'add', 'nowhere', 'does-not-exist').code, 2, 'unknown target');
  assert.equal(pf(dir, home, 'shortcut', 'add', 'again', 'vv').code, 2, 'a shortcut cannot point at a shortcut');
  assert.equal(pf(dir, home, 'shortcut', 'add', 'dry', 'versions', '--dry-run').code, 0);
  assert.equal(pf(dir, home, 'dry').code, 2);

  assert.equal(pf(dir, home, 'shortcut', 'remove', 'vv').code, 0);
  assert.equal(pf(dir, home, 'vv').code, 2);
  assert.equal(pf(dir, home, 'shortcut', 'remove', 'vv').code, 1);
});

test('repo shortcuts live in pulpfixer.json and can stand for a repo command', () => {
  const home = mkRepo({});
  const dir = mkRepo({ '.git/HEAD': '', 'pulpfixer.json': json({ commands: { seed: 'echo seeded' } }) });
  assert.equal(pf(dir, home, 'shortcut', 'add', 'sd', 'seed', '--repo').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'pulpfixer.json'), 'utf8')).shortcuts, { sd: { target: ['seed'] } });
  const r = pf(dir, home, 'sd');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /seeded/);
  assert.equal(pf(dir, home, 'shortcut', 'remove', 'sd', '--repo').code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'pulpfixer.json'), 'utf8')).shortcuts.sd, undefined);
});

test('shortcutSet merges in order and never shadows or chains', () => {
  const home = mkRepo({
    'config.json': json({
      shortcuts: {
        mine: { target: ['versions'] },
        both: { target: ['about'] },
        ds: { target: ['about'] },
        chain: { target: ['mine'] },
        'by-action': { target: ['act'] },
      },
    }),
    'actions/act/action.json': json({ summary: 'An action', run: 'echo hi', shortcuts: ['go', 'mine'] }),
  });
  const dir = mkRepo({ '.git/HEAD': '', 'package.json': '{}', 'pulpfixer.json': json({ commands: {}, shortcuts: { both: { target: ['doctor'] } } }) });
  withHome(home, () => {
    const set = shortcutSet(buildContext(dir), reserved());
    const by = (n: string) => set.list.find((s) => s.names.includes(n));
    assert.equal(by('mine')!.origin, 'user', 'user wins over an action that wants the same name');
    assert.deepEqual(by('both')!.target, ['doctor'], 'repo wins over user');
    assert.equal(by('both')!.origin, 'repo');
    assert.equal(by('ds')!.origin, 'builtin', 'built-in shortcut keeps its name');
    assert.equal(by('go')!.origin, 'action');
    assert.deepEqual(by('go')!.target, ['act']);
    assert.deepEqual(by('by-action')!.target, ['act'], 'a shortcut may stand for an action');
    assert.equal(by('chain'), undefined);
    const why = Object.fromEntries(set.skipped.map((k) => [`${k.origin}:${k.name}`, k.why]));
    assert.match(why['user:ds']!, /built-in/);
    assert.match(why['user:chain']!, /another shortcut/);
    assert.match(why['action:mine']!, /earlier shortcut/);
    // `pf s` marks where each comes from and gives them groups of their own.
    const lines = shortcutLines(set.list, undefined, '').join('\n');
    assert.match(lines, /\bmine, versions\s.*\(yours\)/);
    assert.match(lines, /Scratch actions/);
    assert.match(lines, /\bboth, doctor\s.*\(repo\)/);
  });
});

test('scratch actions are menu entries after the repo block, marked scratch, and listed by pf actions', () => {
  const home = mkRepo({
    'actions/hi/action.json': json({ summary: 'Say hi', run: 'echo hi', icon: 'smiley', featured: true }),
    'actions/pipes-one/action.json': json({ summary: 'Pipes', package: { entry: 'index.mjs' }, contains: ['pipes'] }),
  });
  const dir = mkRepo({
    '.git/HEAD': '',
    'package.json': json({ name: 'demo', scripts: { dev: 'vite' } }),
    'pnpm-lock.yaml': '',
    '.pf/actions/local/action.json': json({ summary: 'Local one', package: { entry: 'index.mjs' } }),
  });
  withHome(home, () => {
    const ctx = buildContext(dir);
    const entries = entriesFor(ctx);
    const scratch = entries.filter((e) => e.origin === 'scratch');
    assert.deepEqual(
      scratch.map((e) => [e.name, e.kind, e.detail]),
      [
        ['local', 'pipes+queries', 'scratch · repo · pipes+queries'],
        ['hi', 'script', 'scratch · global · script'],
        ['pipes-one', 'pipes', 'scratch · global · pipes'],
      ],
    );
    const firstScratch = entries.findIndex((e) => e.origin === 'scratch');
    const lastRepo = entries.map((e) => e.origin).lastIndexOf('repo');
    assert.ok(lastRepo < firstScratch, 'scratch entries come after the repo block');
    assert.ok(entries.slice(firstScratch + scratch.length).every((e) => e.origin !== 'scratch' && e.origin !== 'repo'), 'pf own tools follow');
    assert.equal(entries.find((e) => e.name === 'dev')!.origin, 'repo');

    const actions = listActions(ctx);
    const hi = actions.find((a) => a.id === 'scratch:hi')!;
    assert.deepEqual([hi.origin, hi.kind, hi.icon, hi.featured, hi.argv], ['scratch', 'script', 'smiley', true, ['hi']]);
    assert.equal(actions.find((a) => a.id === 'dev')!.origin, 'repo');
    assert.equal(actions.find((a) => a.id === 'agent')!.origin, 'pf');
    // The repo's `actions` section can still override a scratch action's button.
    const overridden = buildContext(dir);
    overridden.config.actions = { 'scratch:hi': { featured: false } };
    assert.equal(listActions(overridden).find((a) => a.id === 'scratch:hi')!.featured, false);
  });
});

test('pf actions --json carries origin and kind; pf list shows scratch entries', () => {
  const home = mkRepo({ 'actions/hi/action.json': json({ summary: 'Say hi', run: 'echo hi' }) });
  const dir = repo();
  const j = pf(dir, home, 'actions', '--all', '--json');
  assert.equal(j.code, 0, j.err);
  const doc = JSON.parse(j.out) as { schema: number; actions: { id: string; origin: string; kind?: string }[] };
  assert.equal(doc.schema, 1);
  assert.deepEqual(doc.actions.find((a) => a.id === 'scratch:hi'), { ...doc.actions.find((a) => a.id === 'scratch:hi')!, origin: 'scratch', kind: 'script' });
  const table = pf(dir, home, 'actions', '--all');
  assert.match(table.out, /scratch:hi.*\[scratch script\]/);
  const list = pf(dir, home, 'list');
  assert.match(list.out, /pf hi\s+Say hi\s+scratch · global · script/);
});

test('pf action list, shortcut and rm', () => {
  const home = mkRepo({ 'actions/hi/action.json': json({ summary: 'Say hi', run: 'echo hi' }), 'actions/oops/action.json': '{bad' });
  const dir = repo();
  const l = pf(dir, home, 'action');
  assert.match(l.out, /pf hi\s+global · script\s+Say hi/);
  assert.match(l.out, /oops.*not valid JSON/);
  const j = JSON.parse(pf(dir, home, 'action', 'list', '--json').out) as { actions: { name: string }[]; problems: unknown[] };
  assert.deepEqual(j.actions.map((a) => a.name), ['hi']);
  assert.equal(j.problems.length, 1);

  assert.equal(pf(dir, home, 'action', 'shortcut', 'hi', 'h1', 'h2').code, 0);
  assert.equal(pf(dir, home, 'h2').code, 0);
  assert.equal(pf(dir, home, 'action', 'shortcut', 'hi', 'dev').code, 2, 'a built-in name is refused');
  assert.equal(pf(dir, home, 'action', 'shortcut', 'hi', 'h1', '--remove').code, 0);
  assert.equal(pf(dir, home, 'h1').code, 2);

  assert.equal(pf(dir, home, 'action', 'rm', 'hi', '--dry-run').code, 0);
  assert.ok(fs.existsSync(path.join(home, 'actions', 'hi')));
  assert.equal(pf(dir, home, 'action', 'rm', 'hi').code, 1, 'asks, and there is no terminal');
  assert.ok(fs.existsSync(path.join(home, 'actions', 'hi')));
  assert.equal(pf(dir, home, 'action', 'rm', 'hi', '--yes').code, 0);
  assert.equal(fs.existsSync(path.join(home, 'actions', 'hi')), false);
  assert.equal(pf(dir, home, 'action', 'rm', 'hi', '--yes').code, 1);
});

test('an unknown command keeps exit 2, then says how to make it real (no terminal: hints only)', () => {
  const home = mkRepo({});
  const r = pf(repo(), home, 'dve');
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown command "dve"/);
  assert.match(r.err, /pf shortcut add dve <command>/);
  assert.match(r.err, /pf action new dve/);
  // Nothing was created.
  assert.equal(fs.readdirSync(home).length, 0);
  // A name pf could never use gets no suggestion.
  const flag = pf(repo(), home, '--nope-flag');
  assert.equal(flag.code, 2);
  assert.doesNotMatch(flag.err, /shortcut add/);
});

test('the error line comes before the suggestion', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', PF_NO_UPDATE_CHECK: '1', PF_HOME: mkRepo({}), PF_TRAVOLTA_BLOCKS: 'half', LINES: '60', COLUMNS: '120' };
  delete env.PF_NO_TRAVOLTA;
  const r = spawnSync(process.execPath, ['--conditions=source', '--import', loader, entry, 'dve'], { cwd: repo(), encoding: 'utf8', env, input: '' });
  assert.equal(r.status, 2);
  // No terminal, so no picture; the order of the two messages is what matters.
  assert.ok(r.stderr.indexOf('unknown command') < r.stderr.indexOf('Want it to exist?'));
});

test('help lists configured shortcuts with where they come from', () => {
  const home = mkRepo({ 'config.json': json({ shortcuts: { vv: { target: ['versions'] } } }) });
  const r = pf(repo(), home, 'help');
  assert.match(r.out, /pf vv\s+= pf versions\s+\(yours\)/);
});

test('a toolset action: pf action new makes tools under it, pf <set> <tool> runs them, pf <set> lists them', () => {
  const home = mkRepo({});
  const dir = repo();
  const made = pf(dir, home, 'action', 'new', 'etl/fetch', '--global', '--summary', 'Fetch things');
  assert.equal(made.code, 0, made.err);
  const set = path.join(home, 'actions', 'etl');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(set, 'action.json'), 'utf8')), { schema: 1, summary: 'etl tools', toolset: true });
  assert.deepEqual(fs.readdirSync(path.join(set, 'fetch')).sort(), ['action.json', 'run.sh']);
  fs.writeFileSync(path.join(set, 'fetch', 'run.sh'), '#!/bin/sh\necho "fetched path=$PF_ACTION_PATH name=$PF_ACTION args=$*"\n', { mode: 0o755 });

  // a second tool goes into the existing toolset; a toolset inside it too
  assert.equal(pf(dir, home, 'action', 'new', 'etl/pack', '--summary', 'Pack').code, 0);
  assert.equal(pf(dir, home, 'action', 'new', 'etl/more/deep', '--summary', 'Deep').code, 0);
  assert.ok(fs.existsSync(path.join(set, 'more', 'deep', 'run.sh')));

  const run = pf(dir, home, 'etl', 'fetch', 'one');
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /fetched path=etl\/fetch name=fetch args=one/);
  assert.match(pf(dir, home, 'action', 'run', 'etl/fetch', 'two').out, /args=two/);
  assert.match(pf(dir, home, 'etl', 'more', 'deep').out, /hello from deep/);

  const list = pf(dir, home, 'etl');
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /pf etl fetch/);
  assert.match(list.out, /pf etl pack/);
  assert.match(list.out, /pf etl more/);

  const bad = pf(dir, home, 'etl', 'nope');
  assert.equal(bad.code, 2);
  assert.match(bad.err, /no tool "nope"/);

  const tree = pf(dir, home, 'action', 'list');
  assert.match(tree.out, /pf etl\s+global · toolset \(3\)/);
  assert.match(tree.out, / {2}pf etl fetch\s+global · script/);
  assert.match(tree.out, / {4}pf etl more deep/);
  const doc = JSON.parse(pf(dir, home, 'action', 'list', '--json').out) as { actions: { name: string; children?: { name: string; path: string[] }[] }[] };
  assert.deepEqual(doc.actions[0]!.children!.map((c) => c.name), ['fetch', 'more', 'pack']);
});

test('a tool cannot be made under something that is not a toolset, nor where a toolset is not', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'action', 'new', 'solo', '--global').code, 0);
  const under = pf(dir, home, 'action', 'new', 'solo/tool', '--global');
  assert.equal(under.code, 1);
  assert.match(under.err, /solo is not a toolset/);
  assert.equal(pf(dir, home, 'action', 'new', 'set', '--toolset', '--global').code, 0);
  const wrongScope = pf(dir, home, 'action', 'new', 'set/x', '--repo');
  assert.equal(wrongScope.code, 2);
  assert.match(wrongScope.err, /goes where its toolset is/);
  assert.equal(pf(dir, home, 'action', 'new', 'qq/rr/ss/tt/uu').code, 2);
  const deepSet = pf(dir, home, 'action', 'new', 'qq/rr/ss/tt', '--toolset', '--global');
  assert.equal(deepSet.code, 2);
  assert.match(deepSet.err, /nest at most 3/);
  const dry = pf(dir, home, 'action', 'new', 'fresh/tool', '--global', '--dry-run');
  assert.equal(dry.code, 0);
  assert.ok(!fs.existsSync(path.join(home, 'actions', 'fresh')));
});

test('a shortcut on a tool runs it, pf actions lists the tools under a menu, and rm deletes only the tool', () => {
  const home = mkRepo({});
  const dir = repo();
  assert.equal(pf(dir, home, 'action', 'new', 'etl/fetch', '--global', '--summary', 'Fetch').code, 0);
  assert.equal(pf(dir, home, 'action', 'shortcut', 'etl/fetch', 'ef').code, 0);
  assert.match(pf(dir, home, 'ef').out, /hello from fetch/);

  const doc = JSON.parse(pf(dir, home, 'actions', '--json', '--all').out) as { actions: { id: string; argv: string[]; menu?: string; origin: string; kind?: string }[] };
  const tool = doc.actions.find((a) => a.id === 'scratch:etl:fetch');
  assert.deepEqual(tool?.argv, ['etl', 'fetch']);
  assert.equal(tool?.menu, 'etl');
  assert.equal(tool?.origin, 'scratch');
  assert.ok(!doc.actions.some((a) => a.id === 'scratch:etl'), 'the toolset is a menu, not a button');

  const ctx = buildContext(dir);
  withHome(home, () => {
    const entries = entriesFor(ctx).filter((e) => e.origin === 'scratch');
    assert.deepEqual(entries.map((e) => e.name), ['etl']);
    assert.equal(entries[0]!.kind, 'toolset');
    assert.equal(entries[0]!.cli, 'pf etl');
    assert.equal(entries[0]!.id, undefined);
  });

  const rm = pf(dir, home, 'action', 'rm', 'etl/fetch', '--yes');
  assert.equal(rm.code, 0, rm.err);
  assert.ok(!fs.existsSync(path.join(home, 'actions', 'etl', 'fetch')));
  assert.ok(fs.existsSync(path.join(home, 'actions', 'etl', 'action.json')));
});
