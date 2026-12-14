import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hasHost } from '../src/chromeext.js';
import { suiteCommand } from '../src/commands/suite.js';
import {
  addCustom,
  buildDigest,
  customExtensionPath,
  customFile,
  customStatus,
  customStatuses,
  nameProblem,
  packageProblem,
  readCustom,
  readDirBuild,
  removeCustom,
  replacesLikey,
  specOf,
  updateCustom,
  writeCustom,
  type CustomExtension,
} from '../src/customext.js';
import { enableLikey, likeyFeatureStatus, likeyPaths, stageBuild, stagedVersion, updateLikey } from '../src/likeyfeature.js';
import { BUILTIN_FEATURES } from '../src/suitefile.js';
import { featureRecorded, recordEnabled } from '../src/suitestate.js';

const likey = BUILTIN_FEATURES.find((f) => f.id === 'likey')!;

const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pf-${name}-`)));
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** A build folder like `dist/extension`. */
function makeBuild(version: string, extra: Record<string, string> = {}): string {
  const dir = tmp('custom-build');
  write(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Mine', version, background: { service_worker: 'background.js' } }));
  write(path.join(dir, 'background.js'), `// ${version}`);
  for (const [name, text] of Object.entries(extra)) write(path.join(dir, name), text);
  return dir;
}

/** A checkout: `package.json` with `pf.chromeExtension.dir`, `src/`, and `dist/extension` as a build. */
function makeRepo(version: string, opts: { declared?: boolean; build?: boolean } = {}): string {
  const repo = tmp('custom-repo');
  write(path.join(repo, 'package.json'), JSON.stringify({ name: '@pf-ext/mine', version, ...(opts.declared === false ? {} : { pf: { chromeExtension: { dir: 'dist/extension' } } }) }));
  write(path.join(repo, 'src', 'a.ts'), '// source');
  if (opts.build !== false) {
    const dist = path.join(repo, 'dist', 'extension');
    fs.mkdirSync(path.dirname(dist), { recursive: true });
    fs.cpSync(makeBuild(version), dist, { recursive: true });
    const old = new Date(Date.now() + 60_000); // built after the sources, whatever the clock says
    fs.utimesSync(path.join(dist, 'manifest.json'), old, old);
  }
  return repo;
}

/** Run with PF_HOME and PF_CHROME_DIR in temp folders, stdout and stderr silenced; the source variables are cleared. */
async function withHome<T>(fn: (ctx: { home: string; chromeDir: string }) => Promise<T> | T, profiles: string[] = ['Default']): Promise<T> {
  const home = tmp('customhome');
  const chromeDir = tmp('customchrome');
  for (const p of profiles) fs.mkdirSync(path.join(chromeDir, p), { recursive: true });
  const keys = ['PF_HOME', 'PF_CHROME_DIR', 'PF_LIKEY_SOURCE', 'PF_EXT_MINE_SOURCE', 'PF_EXT_LIKEY_SOURCE'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.PF_HOME = home;
  process.env.PF_CHROME_DIR = chromeDir;
  for (const k of keys.slice(2)) delete process.env[k];
  const out = process.stdout.write.bind(process.stdout);
  const errw = process.stderr.write.bind(process.stderr);
  (process.stdout as { write: unknown }).write = () => true;
  (process.stderr as { write: unknown }).write = () => true;
  try {
    return await fn({ home, chromeDir });
  } finally {
    (process.stdout as { write: unknown }).write = out;
    (process.stderr as { write: unknown }).write = errw;
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

const prefsWith = (extensionPath: string) => JSON.stringify({ extensions: { settings: { abcdefghijklmnopabcdefghijklmnop: { location: 4, path: extensionPath } } } });
const dirEntry = (name: string, dir: string): CustomExtension => ({ name, source: { dir } });

test('names and packages are checked', () => {
  assert.equal(nameProblem('likey'), null);
  assert.equal(nameProblem('my-ext2'), null);
  for (const bad of ['', 'Likey', '-x', 'a.b', 'a/b', '..', 'x'.repeat(41), 'my ext']) assert.ok(nameProblem(bad), `"${bad}" is refused`);
  assert.match(nameProblem('bridge') as string, /used by pf itself/);
  assert.match(nameProblem('custom') as string, /used by pf itself/);
  assert.equal(packageProblem('@pf-ext/ext-chrome-likey'), null);
  for (const bad of ['@pulpfixer/ext-x', 'ext-x', '@pf-ext/', '@pf-ext/../x', '@pf-ext/A']) assert.ok(packageProblem(bad), `"${bad}" is refused`);
});

test('a custom extension has no pf host', () => {
  const spec = specOf(dirEntry('mine', '/x'));
  assert.equal(hasHost(spec), false);
  assert.equal(spec.folder, 'mine');
  assert.equal(spec.sourceEnv, 'PF_EXT_MINE_SOURCE');
});

test('the list: missing is empty, written atomically with mode 0600, read back, and a bad file is an error that is never replaced', async () => {
  await withHome(async () => {
    assert.deepEqual(readCustom(), { extensions: [] });
    const entries: CustomExtension[] = [dirEntry('mine', '/some/where'), { name: 'other', source: { package: '@pf-ext/other' } }];
    assert.equal(writeCustom(entries), null);
    assert.deepEqual(readCustom(), { extensions: entries });
    assert.equal(fs.statSync(customFile()).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(customFile())), ['custom.json']);

    for (const bad of ['{ not json', '[]', JSON.stringify({ schema: 2, extensions: [] }), JSON.stringify({ schema: 1, extensions: [{ name: 'x', source: { dir: 'relative' } }] }), JSON.stringify({ schema: 1, extensions: [{ name: 'x', source: { dir: '/a', package: '@pf-ext/a' } }] }), JSON.stringify({ schema: 1, extensions: [{ name: 'x', source: { package: '@pulpfixer/ext-x' } }] }), JSON.stringify({ schema: 1, extensions: [dirEntry('x', '/a'), dirEntry('x', '/b')] })]) {
      write(customFile(), bad);
      assert.ok('error' in readCustom(), bad);
    }
    write(customFile(), '{ not json');
    assert.equal(await addCustom(dirEntry('mine', makeRepo('1.0.0')), { yes: true }), 1);
    assert.equal(fs.readFileSync(customFile(), 'utf8'), '{ not json', 'a malformed file is never replaced');
  });
});

test('readDirBuild wants a package.json that declares the build, a build, and says when src is newer', async () => {
  assert.match((readDirBuild('/no/such/folder') as { error: string }).error, /does not exist/);
  assert.match((readDirBuild(makeRepo('1.0.0', { declared: false })) as { error: string }).error, /does not say where its build is/);
  assert.match((readDirBuild(makeRepo('1.0.0', { build: false })) as { error: string }).error, /build it first/);
  assert.match((readDirBuild(tmp('norepo')) as { error: string }).error, /no package\.json/);
  const repo = makeRepo('1.3.0');
  const got = readDirBuild(repo);
  assert.ok(!('error' in got));
  assert.equal(got.version, '1.3.0');
  assert.equal(got.dir, path.join(repo, 'dist', 'extension'));
  assert.equal(got.note, undefined);
  const future = new Date(Date.now() + 3_600_000);
  fs.utimesSync(path.join(repo, 'src', 'a.ts'), future, future);
  assert.match((readDirBuild(repo) as { note: string }).note, /newer than dist\/extension: rebuild/);
});

test('readDirBuild follows a monorepo root to the build it names, and refuses a path that leaves the folder', () => {
  const repo = tmp('custom-mono');
  write(path.join(repo, 'package.json'), JSON.stringify({ name: 'mono', private: true, pf: { chromeExtension: { dir: 'apps/ext/dist/extension' } } }));
  write(path.join(repo, 'apps', 'ext', 'package.json'), JSON.stringify({ name: '@pf-ext/mine', version: '2.0.0' }));
  write(path.join(repo, 'apps', 'ext', 'src', 'a.ts'), '// source');
  const dist = path.join(repo, 'apps', 'ext', 'dist', 'extension');
  fs.mkdirSync(path.dirname(dist), { recursive: true });
  fs.cpSync(makeBuild('2.0.0'), dist, { recursive: true });
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(dist, 'manifest.json'), later, later);

  const got = readDirBuild(repo);
  assert.ok(!('error' in got), JSON.stringify(got));
  assert.equal(got.dir, dist);
  assert.equal(got.version, '2.0.0');
  assert.equal(got.note, undefined);
  const future = new Date(Date.now() + 3_600_000);
  fs.utimesSync(path.join(repo, 'apps', 'ext', 'src', 'a.ts'), future, future);
  assert.match((readDirBuild(repo) as { note: string }).note, /newer than apps\/ext\/dist\/extension/);

  for (const bad of ['../elsewhere', '/abs/dist', 'a/../b', './dist', 'a\\b', '']) {
    write(path.join(repo, 'package.json'), JSON.stringify({ pf: { chromeExtension: { dir: bad } } }));
    assert.ok('error' in readDirBuild(repo), bad);
  }
  const outside = makeBuild('3.0.0');
  fs.symlinkSync(outside, path.join(repo, 'linked'));
  write(path.join(repo, 'package.json'), JSON.stringify({ pf: { chromeExtension: { dir: 'linked' } } }));
  assert.match((readDirBuild(repo) as { error: string }).error, /leads outside/);
});

test('buildDigest changes with content, not just with the version', () => {
  const a = makeBuild('1.0.0');
  const b = makeBuild('1.0.0');
  assert.equal(buildDigest(a), buildDigest(b));
  write(path.join(b, 'background.js'), '// changed');
  assert.notEqual(buildDigest(a), buildDigest(b));
});

test('addCustom: a dry run changes nothing; --yes stages, saves, and the status follows', async () => {
  await withHome(async ({ chromeDir }) => {
    const repo = makeRepo('1.0.0');
    const entry = dirEntry('mine', repo);
    assert.equal(await addCustom(entry, { dryRun: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [] });
    assert.ok(!fs.existsSync(customExtensionPath('mine')));

    assert.equal(await addCustom(entry, { yes: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [entry] });
    assert.ok(fs.existsSync(path.join(customExtensionPath('mine'), 'manifest.json')));
    assert.deepEqual(fs.readdirSync(path.dirname(customExtensionPath('mine'))), ['extension'], 'no host folder, no scratch folders');

    const waiting = customStatus(entry);
    assert.equal(waiting.state, 'partial');
    assert.match(waiting.detail, /v1\.0\.0 from .* not loaded in a browser yet/);

    write(path.join(chromeDir, 'Default', 'Secure Preferences'), prefsWith(customExtensionPath('mine')));
    const loaded = customStatus(entry);
    assert.equal(loaded.state, 'on');
    assert.deepEqual(loaded.loadedIn.map((x) => x.split(': ')[1]), ['Default']);
    const all = customStatuses();
    assert.ok(Array.isArray(all) && all.length === 1 && all[0]!.state === 'on');
  });
});

test('addCustom replaces an entry of the same name and fails clearly on a bad name, source or missing terminal', async () => {
  await withHome(async () => {
    assert.equal(await addCustom(dirEntry('Bad Name', makeRepo('1.0.0')), { yes: true }), 1);
    assert.equal(await addCustom({ name: 'x', source: { package: '@pulpfixer/ext-x' } }, { yes: true }), 1);
    assert.equal(await addCustom(dirEntry('mine', makeRepo('1.0.0', { build: false })), { yes: true }), 1);
    assert.deepEqual(readCustom(), { extensions: [] });
    if (!(process.stdin.isTTY && process.stdout.isTTY)) assert.equal(await addCustom(dirEntry('mine', makeRepo('1.0.0')), {}), 1, 'no terminal and no --yes');
    assert.deepEqual(readCustom(), { extensions: [] });

    assert.equal(await addCustom(dirEntry('mine', makeRepo('1.0.0')), { yes: true }), 0);
    const second = dirEntry('mine', makeRepo('1.1.0'));
    assert.equal(await addCustom(second, { yes: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [second] });
  });
});

test('a package source stages the build the registry would give (the source variable stands in for it in tests)', async () => {
  await withHome(async () => {
    process.env.PF_EXT_MINE_SOURCE = makeBuild('2.0.0');
    const entry: CustomExtension = { name: 'mine', source: { package: '@pf-ext/mine' } };
    assert.equal(await addCustom(entry, { yes: true }), 0);
    assert.equal(customStatus(entry).version, '2.0.0');
    process.env.PF_EXT_MINE_SOURCE = tmp('badpackage');
    assert.equal(await updateCustom(), 0, 'an unusable package is a warning, not a failed update');
    assert.equal(customStatus(entry).version, '2.0.0');
  });
});

test('updateCustom stages a newer or rebuilt build, only reports under --check and --dry-run, and never registers anything', async () => {
  await withHome(async () => {
    assert.equal(await updateCustom(), 0);
    assert.ok(!fs.existsSync(customFile()), 'nothing registered, nothing written');

    const repo = makeRepo('1.0.0');
    const entry = dirEntry('mine', repo);
    assert.equal(await addCustom(entry, { yes: true }), 0);
    const staged = () => customStatus(entry).version;
    const background = () => fs.readFileSync(path.join(customExtensionPath('mine'), 'background.js'), 'utf8');

    // rebuilt in place with the same version: the content differs
    write(path.join(repo, 'dist', 'extension', 'background.js'), '// rebuilt');
    assert.equal(await updateCustom({ check: true }), 0);
    assert.equal(background(), '// 1.0.0', '--check only reports');
    assert.equal(await updateCustom({ dryRun: true }), 0);
    assert.equal(background(), '// 1.0.0', '--dry-run only reports');
    assert.equal(await updateCustom(), 0);
    assert.equal(background(), '// rebuilt');

    // a new version
    write(path.join(repo, 'dist', 'extension', 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Mine', version: '1.1.0', background: { service_worker: 'background.js' } }));
    assert.equal(await updateCustom(), 0);
    assert.equal(staged(), '1.1.0');

    // the checkout loses its build: a warning, the staged copy stays
    fs.rmSync(path.join(repo, 'dist'), { recursive: true });
    assert.equal(await updateCustom(), 0);
    assert.equal(staged(), '1.1.0');
  });
});

test('removeCustom forgets the entry and keeps the staged copy', async () => {
  await withHome(async () => {
    const entry = dirEntry('mine', makeRepo('1.0.0'));
    assert.equal(await removeCustom('mine', { yes: true }), 1, 'nothing to remove');
    assert.equal(await addCustom(entry, { yes: true }), 0);
    assert.equal(await removeCustom('mine', { yes: true, dryRun: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [entry] });
    assert.equal(await removeCustom('mine', { yes: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [] });
    assert.ok(fs.existsSync(path.join(customExtensionPath('mine'), 'manifest.json')));
  });
});

test('a custom extension named likey takes over the built-in likey folder, and the built-in steps aside', async () => {
  await withHome(async ({ chromeDir }) => {
    // the built-in feature is on, with an older build staged and loaded in Chrome
    process.env.PF_LIKEY_SOURCE = makeBuild('1.6.0');
    assert.equal(await enableLikey(likey, { yes: true }), 0);
    delete process.env.PF_LIKEY_SOURCE;
    assert.equal(stagedVersion(), '1.6.0');
    write(path.join(chromeDir, 'Default', 'Secure Preferences'), prefsWith(likeyPaths().extension));
    assert.equal(replacesLikey(), false);

    const entry = dirEntry('likey', makeRepo('1.7.0'));
    assert.equal(customExtensionPath('likey'), likeyPaths().extension, 'the same folder Chrome already loads');
    assert.equal(await addCustom(entry, { yes: true }), 0);
    assert.equal(replacesLikey(), true);
    assert.equal(stagedVersion(), '1.7.0');
    const status = likeyFeatureStatus(likey);
    assert.equal(status.state, 'on', 'still loaded: only a reload is needed');
    assert.match(status.detail, /replaced by the custom extension likey/);

    // the built-in update would fetch the registry copy: it does nothing now
    process.env.PF_LIKEY_SOURCE = makeBuild('1.9.0');
    assert.equal(await updateLikey(), 0);
    assert.equal(stagedVersion(), '1.7.0');
    assert.equal(await enableLikey(likey, { yes: true }), 1, 'enabling the built-in is refused while the custom one owns the folder');
    delete process.env.PF_LIKEY_SOURCE;
    assert.equal(featureRecorded('likey'), true, 'its record is kept for when the custom entry goes');

    assert.equal(await removeCustom('likey', { yes: true }), 0);
    assert.equal(replacesLikey(), false);
    process.env.PF_LIKEY_SOURCE = makeBuild('1.9.0');
    assert.equal(await updateLikey(), 0);
    assert.equal(stagedVersion(), '1.9.0', 'the built-in takes the folder back');
  });
});

test('pf suite ext: list, add, update and remove through the command, with usage errors as exit 2', async () => {
  await withHome(async () => {
    const run = (...args: string[]): Promise<number> => suiteCommand.run({} as never, ['ext', ...args]) as Promise<number>;
    const repo = makeRepo('1.0.0');
    assert.equal(await run('list'), 0);
    assert.equal(await run('add'), 2);
    assert.equal(await run('add', 'mine'), 2, 'needs a source');
    assert.equal(await run('add', 'mine', '--dir', repo, '--package', '@pf-ext/mine'), 2, 'exactly one source');
    assert.equal(await run('add', 'mine', '--dir'), 2);
    assert.equal(await run('add', 'mine', '--bogus'), 2);
    assert.equal(await run('nope'), 2);
    assert.equal(await run('add', 'mine', '--dir', repo, '--yes'), 0);
    assert.deepEqual(readCustom(), { extensions: [dirEntry('mine', repo)] });
    assert.equal(await run('list', '--json'), 0);
    assert.equal(await run('update', '--dry-run'), 0);
    assert.equal(await run('remove', 'mine', '--yes'), 0);
    assert.deepEqual(readCustom(), { extensions: [] });
    assert.equal(recordEnabled('likey', null, '1.0.0'), null);
  });
});

// ---- the hand-over from @pulpfixer/ext-chrome-likey to @pf-ext/ext-chrome-likey ---------------------------------

const OLD_PKG = '@pulpfixer/ext-chrome-likey';
const NEW_PKG = '@pf-ext/ext-chrome-likey';

/** A package as `npm install` leaves it in the presets prefix (`<home>/sys/presets/node_modules/<name>`), with a valid build. */
function cachePackage(home: string, name: string, version: string, pf: Record<string, unknown> = {}): void {
  const root = path.join(home, 'sys', 'presets', 'node_modules', ...name.split('/'));
  write(path.join(root, 'package.json'), JSON.stringify({ name, version, pf: { chromeExtension: { dir: 'dist/extension', ...pf } } }));
  fs.cpSync(makeBuild(version), path.join(root, 'dist', 'extension'), { recursive: true });
}

const stagedBackground = (): string => fs.readFileSync(path.join(likeyPaths().extension, 'background.js'), 'utf8');

/** The built-in feature is on with v1.6.0 staged; the registry's copy of the old package says it moved to the new one. */
async function withMovedLikey(fn: (ctx: { home: string; chromeDir: string }) => Promise<void> | void, opts: { replacedBy?: string | null; cacheNew?: boolean } = {}): Promise<void> {
  await withHome(async ({ home, chromeDir }) => {
    assert.equal(stageBuildOf('1.6.0'), null);
    assert.equal(recordEnabled('likey', null, '1.6.0'), null);
    const replacedBy = opts.replacedBy === undefined ? NEW_PKG : opts.replacedBy;
    cachePackage(home, OLD_PKG, '1.7.0', replacedBy ? { replacedBy } : {});
    if (opts.cacheNew !== false) cachePackage(home, NEW_PKG, '2.0.0');
    await fn({ home, chromeDir });
  });
}
const stageBuildOf = (version: string): string | null => stageBuild(makeBuild(version));

test('hand-over: updateLikey registers the custom extension from the package the old one names, in the same folder', async () => {
  await withMovedLikey(async () => {
    assert.equal(await updateLikey({ offline: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [{ name: 'likey', source: { package: NEW_PKG } }] });
    assert.equal(stagedVersion(), '2.0.0');
    assert.equal(customExtensionPath('likey'), likeyPaths().extension);
    assert.equal(replacesLikey(), true);
    assert.equal(featureRecorded('likey'), true, 'the built-in record is kept, so remove can hand the folder back');
    // from now on the custom step keeps it current; the built-in one stays out of the way
    assert.equal(await updateLikey({ offline: true }), 0);
    assert.equal(await updateCustom({ offline: true }), 0);
    assert.equal(stagedVersion(), '2.0.0');
  });
});

test('hand-over: --check and --dry-run only report', async () => {
  await withMovedLikey(async () => {
    assert.equal(await updateLikey({ offline: true, check: true }), 0);
    assert.equal(await updateLikey({ offline: true, dryRun: true }), 0);
    assert.ok(!fs.existsSync(customFile()), 'no entry written');
    assert.equal(stagedVersion(), '1.6.0');
  });
});

test('hand-over: a target that cannot be fetched keeps the registry copy and registers nothing', async () => {
  await withMovedLikey(
    async () => {
      assert.equal(await updateLikey({ offline: true }), 0);
      assert.ok(!fs.existsSync(customFile()));
      assert.equal(stagedVersion(), '1.7.0', 'the normal update went on');
    },
    { cacheNew: false },
  );
});

test('hand-over: a marker that is not a @pf-ext package, or none, changes nothing', async () => {
  for (const replacedBy of ['@pulpfixer/ext-chrome-bridge', 'evil-package', null]) {
    await withMovedLikey(
      async () => {
        assert.equal(await updateLikey({ offline: true }), 0);
        assert.ok(!fs.existsSync(customFile()), String(replacedBy));
        assert.equal(stagedVersion(), '1.7.0');
      },
      { replacedBy },
    );
  }
});

test('hand-over: an existing likey entry is left to updateCustom, a local source build never hands over, and a malformed list is not replaced', async () => {
  await withMovedLikey(async () => {
    const entry = dirEntry('likey', makeRepo('1.9.0'));
    assert.equal(writeCustom([entry]), null);
    assert.equal(await updateLikey({ offline: true }), 0);
    assert.deepEqual(readCustom(), { extensions: [entry] });
    assert.equal(stagedVersion(), '1.6.0', 'the built-in step stays out of the way; updateCustom is the one that stages');
  });
  await withMovedLikey(async () => {
    process.env.PF_LIKEY_SOURCE = makeBuild('1.8.0');
    assert.equal(await updateLikey({ offline: true }), 0);
    assert.ok(!fs.existsSync(customFile()));
    assert.equal(stagedVersion(), '1.8.0');
  });
  await withMovedLikey(async () => {
    write(customFile(), '{ not json');
    assert.equal(await updateLikey({ offline: true }), 0);
    assert.equal(fs.readFileSync(customFile(), 'utf8'), '{ not json');
    assert.equal(stagedVersion(), '1.7.0');
  });
});

test('hand-over: the staged folder is replaced, so Chrome keeps the folder it loaded', async () => {
  await withMovedLikey(async ({ chromeDir }) => {
    write(path.join(chromeDir, 'Default', 'Secure Preferences'), prefsWith(likeyPaths().extension));
    assert.equal(await updateLikey({ offline: true }), 0);
    assert.equal(stagedBackground(), '// 2.0.0');
    const status = customStatus({ name: 'likey', source: { package: NEW_PKG } });
    assert.equal(status.state, 'on');
    assert.equal(status.loadedIn.length, 1);
  });
});
