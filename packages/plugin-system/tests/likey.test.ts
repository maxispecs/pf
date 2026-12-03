import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cachedExtensions } from '../src/extensions.js';
import { browserDataDirs, checkBuild, enableLikey, likeyFeatureStatus, likeyPaths, listsUnpacked, loadedInBrowsers, stageBuild, stagedVersion, updateLikey } from '../src/likeyfeature.js';
import { featureStatuses } from '../src/suite.js';
import { BUILTIN_FEATURES, withBuiltins } from '../src/suitefile.js';
import { featureRecorded } from '../src/suitestate.js';

const likey = BUILTIN_FEATURES.find((f) => f.id === 'likey')!;

const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pf-${name}-`)));
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** A build folder like `dist/extension`: a Manifest V3 manifest, its service worker and one more file. */
function makeBuild(version: string, extra: Record<string, string> = {}): string {
  const dir = tmp('likey-build');
  write(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Likey', version, background: { service_worker: 'background.js' } }));
  write(path.join(dir, 'background.js'), `// ${version}`);
  write(path.join(dir, 'icons', 'icon-16.png'), 'png');
  for (const [name, text] of Object.entries(extra)) write(path.join(dir, name), text);
  return dir;
}

/** Run with PF_HOME, PF_LIKEY_SOURCE and PF_CHROME_DIR in temp folders and stdout / stderr silenced. */
async function withLikey<T>(opts: { source?: string; profiles?: string[] }, fn: (ctx: { home: string; chromeDir: string }) => Promise<T> | T): Promise<T> {
  const home = tmp('likeyhome');
  const chromeDir = tmp('chromedir');
  for (const p of opts.profiles ?? ['Default']) fs.mkdirSync(path.join(chromeDir, p), { recursive: true });
  const prev = { h: process.env.PF_HOME, s: process.env.PF_LIKEY_SOURCE, c: process.env.PF_CHROME_DIR };
  process.env.PF_HOME = home;
  process.env.PF_CHROME_DIR = chromeDir;
  if (opts.source) process.env.PF_LIKEY_SOURCE = opts.source;
  else delete process.env.PF_LIKEY_SOURCE;
  const out = process.stdout.write.bind(process.stdout);
  const errw = process.stderr.write.bind(process.stderr);
  (process.stdout as { write: unknown }).write = () => true;
  (process.stderr as { write: unknown }).write = () => true;
  try {
    return await fn({ home, chromeDir });
  } finally {
    (process.stdout as { write: unknown }).write = out;
    (process.stderr as { write: unknown }).write = errw;
    for (const [key, value] of [['PF_HOME', prev.h], ['PF_LIKEY_SOURCE', prev.s], ['PF_CHROME_DIR', prev.c]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const prefsWith = (extensionPath: string, location = 4) => JSON.stringify({ extensions: { settings: { abcdefghijklmnopabcdefghijklmnop: { location, path: extensionPath }, other: { location: 1, path: '/x' } } } });

test('likey is an optional built-in feature added to any suite', () => {
  assert.equal(likey.builtin, 'likey');
  assert.equal(likey.optional, true);
  const suite = withBuiltins({ summary: '', features: [] });
  assert.ok(suite.features.some((f) => f.id === 'likey'));
  assert.ok(!suite.features.filter((f) => !f.optional).some((f) => f.id === 'likey'), 'a bare pf suite enable never includes it');
});

test('checkBuild accepts a Manifest V3 build and says what is wrong with others', () => {
  assert.deepEqual(checkBuild(makeBuild('1.2.0')), { name: 'Likey', version: '1.2.0' });
  assert.match(checkBuild(tmp('empty')) as string, /manifest\.json is missing/);
  const v2 = tmp('v2');
  write(path.join(v2, 'manifest.json'), JSON.stringify({ manifest_version: 2, name: 'x', version: '1' }));
  assert.match(checkBuild(v2) as string, /not a Manifest V3/);
  const noWorker = tmp('noworker');
  write(path.join(noWorker, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'x', version: '1', background: { service_worker: 'sw.js' } }));
  assert.match(checkBuild(noWorker) as string, /service worker sw\.js is missing/);
  const escape = tmp('escape');
  write(path.join(escape, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'x', version: '1', background: { service_worker: '../outside.js' } }));
  assert.match(checkBuild(escape) as string, /service worker/);
});

test('stageBuild copies the build, replaces an older one, and leaves no scratch folders', async () => {
  await withLikey({}, () => {
    assert.equal(stagedVersion(), null);
    assert.equal(stageBuild(makeBuild('1.0.0', { 'old-only.txt': 'x' })), null);
    assert.equal(stagedVersion(), '1.0.0');
    const { root, extension } = likeyPaths();
    assert.ok(fs.existsSync(path.join(extension, 'old-only.txt')));
    assert.equal(stageBuild(makeBuild('1.1.0')), null);
    assert.equal(stagedVersion(), '1.1.0');
    assert.ok(!fs.existsSync(path.join(extension, 'old-only.txt')), 'files of the old build are gone');
    assert.ok(fs.existsSync(path.join(extension, 'icons', 'icon-16.png')));
    assert.deepEqual(fs.readdirSync(root).sort(), ['extension']);
  });
});

test('stageBuild refuses a build holding a symlink and keeps the staged one', async () => {
  await withLikey({}, () => {
    assert.equal(stageBuild(makeBuild('1.0.0')), null);
    const bad = makeBuild('2.0.0');
    fs.symlinkSync('/etc/hosts', path.join(bad, 'link.txt'));
    assert.match(stageBuild(bad) as string, /not a plain file/);
    assert.equal(stagedVersion(), '1.0.0');
  });
});

test('listsUnpacked matches an unpacked extension (location 4) by its folder', () => {
  const dir = tmp('stagedext');
  assert.ok(listsUnpacked(JSON.parse(prefsWith(dir)), dir));
  assert.ok(!listsUnpacked(JSON.parse(prefsWith(dir, 1)), dir), 'a store-installed extension at that path is not an unpacked one');
  assert.ok(!listsUnpacked(JSON.parse(prefsWith('/somewhere/else')), dir));
  assert.ok(!listsUnpacked(null, dir));
  assert.ok(!listsUnpacked({ extensions: { settings: 'x' } }, dir));
});

test('loadedInBrowsers reads Secure Preferences and Preferences of each profile', async () => {
  await withLikey({ profiles: ['Default', 'Profile 2', 'Profile 3', 'Crashpad'] }, ({ chromeDir }) => {
    const ext = likeyPaths().extension;
    fs.mkdirSync(ext, { recursive: true });
    assert.deepEqual(loadedInBrowsers([chromeDir], ext), { checked: true, loadedIn: [] });
    write(path.join(chromeDir, 'Profile 2', 'Secure Preferences'), prefsWith(ext));
    write(path.join(chromeDir, 'Profile 3', 'Preferences'), prefsWith(ext));
    write(path.join(chromeDir, 'Default', 'Secure Preferences'), '{ not json');
    const base = path.basename(chromeDir);
    assert.deepEqual(loadedInBrowsers([chromeDir], ext).loadedIn, [`${base}: Profile 2`, `${base}: Profile 3`]);
    assert.deepEqual(loadedInBrowsers([path.join(chromeDir, 'missing')], ext), { checked: false, loadedIn: [] });
  });
});

test('browserDataDirs: PF_CHROME_DIR replaces the list', async () => {
  await withLikey({}, ({ chromeDir }) => {
    assert.deepEqual(browserDataDirs(), [chromeDir]);
    assert.deepEqual(browserDataDirs({ PF_CHROME_DIR: '' }), []);
    assert.ok(browserDataDirs({}, 'darwin').some((d) => d.endsWith(path.join('Google', 'Chrome'))));
    assert.deepEqual(browserDataDirs({}, 'win32'), []);
  });
});

test('enableLikey: a dry run changes nothing; --yes stages, records, and the status follows', async () => {
  await withLikey({ source: makeBuild('1.1.0') }, async ({ chromeDir }) => {
    const status = () => likeyFeatureStatus(likey);
    assert.equal(status().state, 'off');

    assert.equal(await enableLikey(likey, { dryRun: true }), 0);
    assert.equal(featureRecorded('likey'), false);
    assert.equal(stagedVersion(), null);

    assert.equal(await enableLikey(likey, { yes: true }), 0);
    assert.equal(featureRecorded('likey'), true);
    assert.equal(stagedVersion(), '1.1.0');
    const waiting = status();
    assert.equal(waiting.state, 'partial');
    assert.match(waiting.detail, /v1\.1\.0 ready .* not loaded in a browser yet/);

    write(path.join(chromeDir, 'Default', 'Secure Preferences'), prefsWith(likeyPaths().extension));
    const loaded = status();
    assert.equal(loaded.state, 'on');
    assert.match(loaded.detail, /v1\.1\.0 loaded in .*: Default/);
    assert.equal(featureStatuses({ summary: '', features: [likey] })[0]!.state, 'on');
  });
});

test('enableLikey fails clearly: a bad source, and no terminal without --yes', async () => {
  await withLikey({ source: tmp('badsource') }, async () => {
    assert.equal(await enableLikey(likey, { yes: true }), 1);
    assert.equal(featureRecorded('likey'), false);
  });
  await withLikey({ source: makeBuild('1.0.0') }, async () => {
    if (process.stdin.isTTY && process.stdout.isTTY) return; // would prompt
    assert.equal(await enableLikey(likey, {}), 1);
    assert.equal(featureRecorded('likey'), false);
  });
});

test('updateLikey does nothing until the feature is on, then stages only a newer build', async () => {
  await withLikey({ source: makeBuild('1.0.0') }, async () => {
    assert.equal(await updateLikey(), 0);
    assert.equal(stagedVersion(), null, 'never sets it up');
    assert.equal(await enableLikey(likey, { yes: true }), 0);
    assert.equal(stagedVersion(), '1.0.0');

    process.env.PF_LIKEY_SOURCE = makeBuild('1.2.0');
    assert.equal(await updateLikey({ check: true }), 0);
    assert.equal(stagedVersion(), '1.0.0', '--check only reports');
    assert.equal(await updateLikey({ dryRun: true }), 0);
    assert.equal(stagedVersion(), '1.0.0', '--dry-run only reports');
    assert.equal(await updateLikey(), 0);
    assert.equal(stagedVersion(), '1.2.0');

    process.env.PF_LIKEY_SOURCE = makeBuild('1.1.0');
    assert.equal(await updateLikey(), 0);
    assert.equal(stagedVersion(), '1.2.0', 'an older build never replaces a newer one');
  });
});

test('a Chrome build package is not listed with the editor extension packages', async () => {
  const home = tmp('presetshome');
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    const scope = path.join(home, 'sys', 'presets', 'node_modules', '@pulpfixer');
    write(path.join(scope, 'ext-chrome-likey', 'package.json'), JSON.stringify({ name: '@pulpfixer/ext-chrome-likey', version: '1.0.0', pf: { chromeExtension: { dir: 'dist/extension' } } }));
    write(path.join(scope, 'ext-other', 'package.json'), JSON.stringify({ name: '@pulpfixer/ext-other', version: '1.0.0' }));
    assert.deepEqual(cachedExtensions().map((e) => e.pkg), ['@pulpfixer/ext-other']);
  } finally {
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
});
