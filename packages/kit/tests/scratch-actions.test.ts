import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadRepoConfig, loadUserConfig, parseShortcuts, setRepoConfigSection, setUserConfigSection, userConfigPath } from '../src/config.js';
import { actionsDir, findScratchAction, findScratchPath, flattenActions, kindOf, listScratchActions, parseActionManifest, parseActionRef, scanScratchActions, writeActionManifest } from '../src/scratch-actions.js';
import { json, mkRepo } from './helpers.js';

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

const script = { summary: 'Say hi', run: './run.sh' };

test('a script manifest parses with its defaults', () => {
  const r = parseActionManifest(script);
  assert.ok(r.ok);
  assert.equal(r.manifest.run, './run.sh');
  assert.deepEqual(r.manifest.shortcuts, []);
  assert.deepEqual(r.manifest.contains, []);
  assert.equal(kindOf(r.manifest), 'script');
});

test('interactive is a boolean for a script only, and is written back', () => {
  const r = parseActionManifest({ ...script, interactive: true });
  assert.ok(r.ok);
  assert.equal(r.manifest.interactive, true);
  const plain = parseActionManifest(script);
  assert.ok(plain.ok);
  assert.equal(plain.manifest.interactive, undefined);
  const bad = parseActionManifest({ ...script, interactive: 'yes' });
  assert.ok(!bad.ok);
  assert.match(bad.error, /interactive/);
  const pkg = parseActionManifest({ summary: 's', package: { entry: 'a.mjs' }, interactive: true });
  assert.ok(!pkg.ok);
  assert.match(pkg.error, /only goes with "run"/);
});

test('a bundle holds pipes and queries unless it says less', () => {
  const both = parseActionManifest({ summary: 's', package: { entry: 'index.mjs' } });
  assert.ok(both.ok);
  assert.equal(kindOf(both.manifest), 'pipes+queries');
  const q = parseActionManifest({ summary: 's', package: { entry: 'index.mjs' }, contains: ['queries'] });
  assert.ok(q.ok);
  assert.equal(kindOf(q.manifest), 'queries');
  const p = parseActionManifest({ summary: 's', package: { entry: 'index.mjs' }, contains: ['pipes', 'pipes'] });
  assert.ok(p.ok);
  assert.equal(kindOf(p.manifest), 'pipes');
});

test('a manifest is strict: unknown keys, both or neither of run / package, bad values', () => {
  const bad = (raw: unknown, re: RegExp) => {
    const r = parseActionManifest(raw);
    assert.ok(!r.ok);
    assert.match(r.error, re);
  };
  bad(null, /not a JSON object/);
  bad({ ...script, extra: 1 }, /unknown key "extra"/);
  bad({ run: 'x' }, /summary/);
  bad({ summary: 's' }, /exactly one/);
  bad({ summary: 's', run: 'x', package: { entry: 'a.mjs' } }, /exactly one/);
  bad({ ...script, schema: 2 }, /schema 2/);
  bad({ ...script, icon: 'Not An Icon' }, /icon/);
  bad({ ...script, shortcuts: ['ok', 'Bad Name'] }, /shortcuts/);
  bad({ ...script, contains: ['pipes'] }, /only goes with "package"/);
  bad({ summary: 's', package: { entry: 'a.mjs' }, contains: ['nope'] }, /contains/);
  bad({ summary: 's', package: { entry: '../a.mjs' } }, /inside the action folder/);
  bad({ summary: 's', package: { entry: '/etc/a.mjs' } }, /relative/);
  bad({ summary: 's', package: { entry: 'a.ts' } }, /\.js or \.mjs/);
  bad({ ...script, when: 'never' }, /when/);
});

test('optional fields are kept', () => {
  const r = parseActionManifest({ ...script, icon: 'rocket', featured: true, when: ['changes', 'changes'], group: 'Mine', shortcuts: ['hi', 'hi'] });
  assert.ok(r.ok);
  assert.deepEqual(
    { icon: r.manifest.icon, featured: r.manifest.featured, when: r.manifest.when, group: r.manifest.group, shortcuts: r.manifest.shortcuts },
    { icon: 'rocket', featured: true, when: ['changes'], group: 'Mine', shortcuts: ['hi'] },
  );
});

test('actions are read from the repo and the global folder; the repo wins a name clash', () => {
  const home = mkRepo({
    'actions/shared/action.json': json({ summary: 'global shared', run: 'echo g' }),
    'actions/only-global/action.json': json({ summary: 'global only', package: { entry: 'index.mjs' }, contains: ['pipes'], shortcuts: ['og'] }),
  });
  const repo = mkRepo({ '.pf/actions/shared/action.json': json({ summary: 'repo shared', run: 'echo r' }) });
  withHome(home, () => {
    const list = listScratchActions(repo);
    assert.deepEqual(
      list.map((a) => [a.name, a.scope, a.kind]),
      [
        ['shared', 'repo', 'script'],
        ['only-global', 'global', 'pipes'],
      ],
    );
    assert.equal(findScratchAction('shared', repo)!.manifest.summary, 'repo shared');
    assert.equal(findScratchAction('og', repo)!.name, 'only-global');
    assert.equal(findScratchAction('nope', repo), undefined);
    // Without a repo only the global folder is read.
    assert.deepEqual(
      listScratchActions().map((a) => a.name),
      ['only-global', 'shared'],
    );
    assert.equal(actionsDir('repo'), null);
    assert.equal(actionsDir('repo', repo), path.join(repo, '.pf', 'actions'));
  });
});

test('a broken folder is reported, not loaded, and does not hide the others', () => {
  const home = mkRepo({
    'actions/good/action.json': json({ summary: 'ok', run: 'echo' }),
    'actions/bad-json/action.json': '{nope',
    'actions/bad-key/action.json': json({ summary: 'x', run: 'y', surprise: true }),
    'actions/Bad_Name/action.json': json({ summary: 'x', run: 'y' }),
    'actions/no-manifest/readme.txt': 'just a folder',
  });
  withHome(home, () => {
    const { actions, problems } = scanScratchActions();
    assert.deepEqual(
      actions.map((a) => a.name),
      ['good'],
    );
    assert.equal(problems.length, 3);
    assert.ok(problems.some((p) => /not valid JSON/.test(p.error)));
    assert.ok(problems.some((p) => /unknown key "surprise"/.test(p.error)));
    assert.ok(problems.some((p) => /not a usable action name/.test(p.error)));
  });
});

test('a symlinked folder is never followed', () => {
  const outside = mkRepo({ 'action.json': json({ summary: 'elsewhere', run: 'echo' }) });
  const home = mkRepo({});
  fs.mkdirSync(path.join(home, 'actions'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, 'actions', 'linked'));
  withHome(home, () => assert.deepEqual(listScratchActions(), []));
});

test('writeActionManifest round-trips and writes atomically', () => {
  const dir = path.join(mkRepo({}), 'a');
  const first = parseActionManifest({ summary: 'bundle', package: { entry: 'index.mjs' }, contains: ['queries'], shortcuts: ['b'] });
  assert.ok(first.ok);
  writeActionManifest(dir, first.manifest);
  assert.deepEqual(fs.readdirSync(dir), ['action.json']);
  const again = parseActionManifest(JSON.parse(fs.readFileSync(path.join(dir, 'action.json'), 'utf8')));
  assert.ok(again.ok);
  assert.deepEqual(again.manifest, first.manifest);
});

test('shortcuts sections keep only well-formed entries', () => {
  assert.deepEqual(
    parseShortcuts({
      ds: { target: ['deploy', 'staging'], summary: ' Ship ' },
      str: { target: 'repo commit' },
      'Bad Name': { target: ['x'] },
      empty: { target: [] },
      junk: { target: [1] },
      nothing: 'x',
    }),
    { ds: { target: ['deploy', 'staging'], summary: 'Ship' }, str: { target: ['repo', 'commit'] } },
  );
  assert.equal(parseShortcuts('x'), undefined);
  assert.equal(parseShortcuts({ a: {} }), undefined);
});

test('repo and user shortcuts load from their files and are written and removed in place', () => {
  const repo = mkRepo({ 'pulpfixer.json': json({ commands: {}, shortcuts: { go: { target: ['dev'] } } }) });
  assert.deepEqual(loadRepoConfig(repo).shortcuts, { go: { target: ['dev'] } });
  assert.equal(setRepoConfigSection(repo, 'shortcuts', { run2: { target: ['dev', '--x'] } }).ok, true);
  assert.deepEqual(Object.keys(loadRepoConfig(repo).shortcuts!), ['go', 'run2']);
  assert.equal(setRepoConfigSection(repo, 'shortcuts', { go: undefined }).ok, true);
  assert.deepEqual(Object.keys(loadRepoConfig(repo).shortcuts!), ['run2']);

  const home = mkRepo({ 'config.json': json({ agent: 'claude', shortcuts: { ds: { target: ['deploy', 'staging'] } } }) });
  withHome(home, () => {
    assert.deepEqual(loadUserConfig().shortcuts, { ds: { target: ['deploy', 'staging'] } });
    assert.deepEqual(setUserConfigSection('shortcuts', { b: { target: ['build'] } }), { ok: true, changed: true });
    assert.deepEqual(setUserConfigSection('shortcuts', { b: { target: ['build'] } }), { ok: true, changed: false });
    assert.deepEqual(setUserConfigSection('shortcuts', { ds: undefined, b: undefined }), { ok: true, changed: true });
    const written = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(written, { agent: 'claude' });
  });
});

test('a config file that is not an object is never overwritten', () => {
  const home = mkRepo({ 'config.json': '[1]' });
  withHome(home, () => {
    const r = setUserConfigSection('shortcuts', { a: { target: ['x'] } });
    assert.equal(r.ok, false);
    assert.equal(fs.readFileSync(userConfigPath(), 'utf8'), '[1]');
    assert.equal(setUserConfigSection('shortcuts', { a: { target: ['x'] } }, { dryRun: true }).ok, false);
  });
});

test('a toolset manifest has no run or package, and is its own kind', () => {
  const r = parseActionManifest({ summary: 'ETL tools', toolset: true });
  assert.ok(r.ok);
  assert.equal(r.manifest.toolset, true);
  assert.equal(kindOf(r.manifest), 'toolset');
  assert.deepEqual(r.manifest.contains, []);
  for (const extra of [{ run: './x.sh' }, { package: { entry: 'a.mjs' } }, { interactive: true }, { contains: ['pipes'] }]) {
    const bad = parseActionManifest({ summary: 's', toolset: true, ...extra });
    assert.ok(!bad.ok, JSON.stringify(extra));
    assert.match(bad.error, /toolset/);
  }
  const notBool = parseActionManifest({ summary: 's', toolset: 'yes', run: 'x' });
  assert.ok(!notBool.ok);
  assert.match(notBool.error, /"toolset" must be true or false/);
});

function makeAction(base: string, rel: string, manifest: unknown, files: Record<string, string> = {}) {
  const dir = path.join(base, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'action.json'), JSON.stringify(manifest));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
}

test('the scan reads a toolset with its tools, nested, and reports a bad tool without failing', () => {
  const home = mkRepo({});
  const base = path.join(home, 'actions');
  makeAction(base, 'etl', { summary: 'ETL', toolset: true });
  makeAction(base, 'etl/fetch', { summary: 'Fetch', run: './f.sh', shortcuts: ['ef'] });
  makeAction(base, 'etl/more', { summary: 'More', toolset: true });
  makeAction(base, 'etl/more/pack', { summary: 'Pack', run: './p.sh' });
  makeAction(base, 'etl/broken', { summary: 'x' });
  fs.mkdirSync(path.join(base, 'etl', '.git'));
  fs.mkdirSync(path.join(base, 'etl', 'node_modules'));
  fs.mkdirSync(path.join(base, 'etl', 'loose'));
  makeAction(base, 'solo', script);
  withHome(home, () => {
    const { actions, problems } = scanScratchActions();
    assert.deepEqual(actions.map((a) => a.name), ['etl', 'solo']);
    const etl = actions[0]!;
    assert.equal(etl.kind, 'toolset');
    assert.deepEqual(etl.path, ['etl']);
    assert.deepEqual(etl.children.map((a) => a.name), ['fetch', 'more']);
    assert.deepEqual(etl.children[0]!.path, ['etl', 'fetch']);
    assert.deepEqual(etl.children[1]!.children[0]!.path, ['etl', 'more', 'pack']);
    assert.equal(actions[1]!.children.length, 0);
    const bad = problems.map((p) => path.relative(fs.realpathSync(base), p.dir)).sort();
    assert.deepEqual(bad, ['etl/broken', 'etl/loose']);

    assert.deepEqual(flattenActions(actions).map((a) => a.path.join('/')), ['etl', 'etl/fetch', 'etl/more', 'etl/more/pack', 'solo']);
    assert.equal(findScratchPath(['etl', 'more', 'pack'])?.manifest.summary, 'Pack');
    assert.equal(findScratchPath(['etl', 'nope']), undefined);
    assert.equal(findScratchPath(['fetch']), undefined);
    // a name is a top-level action; a shortcut may belong to a tool
    assert.equal(findScratchAction('fetch'), undefined);
    assert.deepEqual(findScratchAction('ef')?.path, ['etl', 'fetch']);
  });
});

test('toolsets nest three deep, and a deeper one is a problem', () => {
  const home = mkRepo({});
  const base = path.join(home, 'actions');
  makeAction(base, 'a', { summary: 's', toolset: true });
  makeAction(base, 'a/b', { summary: 's', toolset: true });
  makeAction(base, 'a/b/c', { summary: 's', toolset: true });
  makeAction(base, 'a/b/c/d', { summary: 's', toolset: true });
  makeAction(base, 'a/b/c/leaf', { summary: 's', run: 'x' });
  withHome(home, () => {
    const { actions, problems } = scanScratchActions();
    const c = actions[0]!.children[0]!.children[0]!;
    assert.deepEqual(c.children.map((x) => x.name), ['leaf']);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!.error, /nest at most 3/);
  });
});

test('symlinked tools are skipped, and parseActionRef takes up to four names', () => {
  const home = mkRepo({});
  const base = path.join(home, 'actions');
  makeAction(base, 'set', { summary: 's', toolset: true });
  const outside = mkRepo({});
  makeAction(outside, 'x', { summary: 'x', run: 'x' });
  fs.symlinkSync(path.join(outside, 'x'), path.join(base, 'set', 'sneaky'));
  withHome(home, () => assert.equal(listScratchActions()[0]!.children.length, 0));
  assert.deepEqual(parseActionRef('a/b'), ['a', 'b']);
  assert.equal(parseActionRef('a/b/c/d/e'), null);
  assert.equal(parseActionRef('a//b'), null);
  assert.equal(parseActionRef('A/b'), null);
});

test('a toolset manifest round-trips through writeActionManifest', () => {
  const home = mkRepo({});
  const dir = path.join(home, 'actions', 'set');
  writeActionManifest(dir, { schema: 1, summary: 'Set', shortcuts: [], toolset: true, contains: [] });
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'action.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(doc.toolset, true);
  assert.ok(!('contains' in doc));
  withHome(home, () => assert.equal(listScratchActions()[0]?.kind, 'toolset'));
});
