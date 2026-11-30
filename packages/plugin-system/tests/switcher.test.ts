import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseHotkey } from '@pulpfixer/kit/hotkey';
import { switcherCommand } from '../src/commands/switcher.js';
import { BUILTIN_FEATURES, withBuiltins } from '../src/suitefile.js';
import { featureStatuses } from '../src/suite.js';
import { LABEL, helperConfig, helperSource, infoPlist, launchAgentPlist, switcherPaths } from '../src/switcher/install.js';
import {
  MAX_LOGO_BYTES,
  NEUTRAL_COLOR,
  SWITCHER_SCHEMA,
  cursorStoragePath,
  listWindows,
  localPath,
  normalizeColor,
  parseOpenFolders,
  projectName,
  resolveLogo,
  switcherJson,
} from '../src/switcher/windows.js';

const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pf-${name}-`)));
const write = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const uri = (p: string): string => pathToFileURL(p).toString();

const storage = (folders: string[], last?: string): string =>
  JSON.stringify({
    windowsState: {
      ...(last ? { lastActiveWindow: { folder: uri(last) } } : {}),
      openedWindows: folders.map((f) => ({ folder: uri(f) })),
    },
  });

// ---- storage.json ----

test('localPath takes file URIs only', () => {
  assert.equal(localPath('file:///Users/w/dev/x'), '/Users/w/dev/x');
  assert.equal(localPath('file:///Users/w/My%20Repo/'), '/Users/w/My Repo');
  assert.equal(localPath('vscode-remote://ssh-remote+box/home/w/x'), null);
  assert.equal(localPath('/Users/w/dev/x'), null);
  assert.equal(localPath(42), null);
});

test('parseOpenFolders puts the last active window first and skips empty and remote windows', () => {
  const text = JSON.stringify({
    windowsState: {
      lastActiveWindow: { folder: 'file:///b' },
      openedWindows: [
        { folder: 'file:///a' },
        { folder: 'file:///b' },
        { folder: 'vscode-remote://x/c' },
        { backupPath: '/empty window' },
        { workspaceIdentifier: { id: '1', configURIPath: 'file:///w/multi.code-workspace' } },
        { folder: 'file:///a' },
      ],
    },
  });
  assert.deepEqual(parseOpenFolders(text), [
    { path: '/b', active: true },
    { path: '/a', active: false },
    { path: '/w/multi.code-workspace', active: false },
  ]);
});

test('parseOpenFolders refuses text that is not a storage file', () => {
  assert.equal(parseOpenFolders(null), null);
  assert.equal(parseOpenFolders('{not json'), null);
  assert.equal(parseOpenFolders('{}'), null);
  assert.equal(parseOpenFolders('[]'), null);
  assert.deepEqual(parseOpenFolders('{"windowsState":{}}'), []);
});

test('cursorStoragePath honors PF_CURSOR_DIR', () => {
  assert.equal(cursorStoragePath('/h', { PF_CURSOR_DIR: '/c' }), path.join('/c', 'globalStorage', 'storage.json'));
});

// ---- name, color, logo ----

test('normalizeColor and projectName', () => {
  assert.equal(normalizeColor('#EAB308'), '#eab308');
  assert.equal(normalizeColor('#abc'), '#aabbcc');
  assert.equal(normalizeColor('red'), null);
  assert.equal(normalizeColor('#12'), null);
  assert.equal(normalizeColor(5), null);
  assert.equal(projectName('pulpfixer-monorepo-a8faa389', '/x/pulpfixer'), 'pulpfixer-monorepo');
  assert.equal(projectName('plain', '/x/dir'), 'plain');
  assert.equal(projectName(undefined, '/x/dir'), 'dir');
  assert.equal(projectName(undefined, '/x/multi.code-workspace'), 'multi');
});

test('resolveLogo accepts an image inside the repo and refuses everything else', () => {
  const repo = tmp('logo');
  const outside = tmp('outside');
  write(path.join(repo, 'assets', 'logo.png'), Buffer.from([1, 2, 3]));
  write(path.join(repo, 'big.png'), Buffer.alloc(MAX_LOGO_BYTES + 1));
  write(path.join(repo, 'empty.png'), '');
  write(path.join(repo, 'notes.txt'), 'x');
  write(path.join(repo, 'favicon.ico'), Buffer.from([1]));
  write(path.join(outside, 'secret.png'), Buffer.from([9]));
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(repo, 'link.png'));
  fs.symlinkSync(outside, path.join(repo, 'dir'));

  assert.equal(resolveLogo(repo, 'assets/logo.png'), path.join(repo, 'assets', 'logo.png'));
  assert.equal(resolveLogo(repo, './assets/logo.png'), path.join(repo, 'assets', 'logo.png'));
  for (const bad of ['../outside/secret.png', '/etc/hosts', 'big.png', 'empty.png', 'notes.txt', 'favicon.ico', 'missing.png', 'link.png', 'dir/secret.png', '', 3, null]) {
    assert.equal(resolveLogo(repo, bad), null, `${String(bad)} must not be a logo`);
  }
});

// ---- listing ----

test('listWindows gives name, tone color and logo per open folder', () => {
  const root = tmp('list');
  const a = path.join(root, 'alpha');
  const b = path.join(root, 'beta');
  const gone = path.join(root, 'gone');
  write(path.join(a, 'pulpfixer.json'), JSON.stringify({ id: 'alpha-app-0123abcd', bgTone: { color: '#EAB308', logo: 'img/l.png' } }));
  write(path.join(a, 'img', 'l.png'), Buffer.from([1]));
  fs.mkdirSync(b);
  const file = path.join(root, 'storage.json');
  write(file, storage([a, b, gone], b));

  const got = listWindows(file);
  assert.ok('windows' in got);
  assert.deepEqual(got.windows, [
    { path: b, name: 'beta', color: NEUTRAL_COLOR, logo: null, active: true },
    { path: a, name: 'alpha-app', color: '#eab308', logo: path.join(a, 'img', 'l.png'), active: false },
  ]);
  assert.deepEqual(switcherJson(got.windows).schema, SWITCHER_SCHEMA);
});

test('listWindows ignores a bad color and a logo that escapes the repo', () => {
  const root = tmp('bad');
  const a = path.join(root, 'a');
  write(path.join(a, 'pulpfixer.json'), JSON.stringify({ bgTone: { color: 'javascript:1', logo: '../x.png' } }));
  write(path.join(root, 'x.png'), Buffer.from([1]));
  const file = path.join(root, 'storage.json');
  write(file, storage([a]));
  const got = listWindows(file);
  assert.ok('windows' in got);
  assert.equal(got.windows[0]!.color, NEUTRAL_COLOR);
  assert.equal(got.windows[0]!.logo, null);
});

test('listWindows reports a missing or unusable storage file', () => {
  const root = tmp('missing');
  const none = listWindows(path.join(root, 'storage.json'));
  assert.ok('error' in none && /not found/.test(none.error));
  const bad = path.join(root, 'bad.json');
  write(bad, '{}');
  const got = listWindows(bad);
  assert.ok('error' in got && /no windows state/.test(got.error));
});

test('pf switcher list --json prints the schema and the windows', async () => {
  const root = tmp('cmd');
  const a = path.join(root, 'proj');
  fs.mkdirSync(a);
  write(path.join(root, 'globalStorage', 'storage.json'), storage([a]));
  const prev = process.env.PF_CURSOR_DIR;
  process.env.PF_CURSOR_DIR = root;
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as { write: unknown }).write = (s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  };
  let code: number;
  try {
    code = await switcherCommand.run({} as never, ['list', '--json']);
  } finally {
    (process.stdout as { write: unknown }).write = orig;
    if (prev === undefined) delete process.env.PF_CURSOR_DIR;
    else process.env.PF_CURSOR_DIR = prev;
  }
  assert.equal(code, 0);
  const json = JSON.parse(chunks.join('')) as { schema: number; windows: { path: string; name: string }[] };
  assert.equal(json.schema, SWITCHER_SCHEMA);
  assert.deepEqual(json.windows.map((w) => w.path), [a]);
  assert.equal(json.windows[0]!.name, 'proj');
});

test('pf switcher refuses unknown input with exit 2', async () => {
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = () => true;
  try {
    assert.equal(await switcherCommand.run({} as never, ['nope']), 2);
    assert.equal(await switcherCommand.run({} as never, ['list', 'extra']), 2);
    assert.equal(await switcherCommand.run({} as never, ['config', 'set']), 2);
    assert.equal(await switcherCommand.run({} as never, ['config', 'set', 'space']), 2);
  } finally {
    (process.stderr as { write: unknown }).write = orig;
  }
});

// ---- install pieces ----

test('the helper source ships with the package', () => {
  assert.ok(fs.existsSync(helperSource()), helperSource());
  const text = fs.readFileSync(helperSource(), 'utf8');
  assert.match(text, /RegisterEventHotKey/);
  // it never uses a shell
  assert.doesNotMatch(text, /\/bin\/(ba|z)?sh/);
});

test('the plists are well formed and escape their values', () => {
  const agent = launchAgentPlist('/Users/a&b/<x>/PfSwitcher', '/tmp/h.log');
  assert.match(agent, new RegExp(`<string>${LABEL}</string>`));
  assert.match(agent, /a&amp;b\/&lt;x&gt;/);
  assert.match(agent, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(infoPlist('1.2'), /<key>LSUIElement<\/key><true\/>/);
});

test('helperConfig carries the hotkey as modifier names and a key code', () => {
  const parsed = parseHotkey('ctrl+option+k');
  assert.ok('hotkey' in parsed);
  const cfg = helperConfig(parsed.hotkey, { PATH: '/x:/y' });
  assert.deepEqual(cfg.hotkey, { modifiers: ['ctrl', 'option'], keyCode: 40, text: 'ctrl+option+k' });
  assert.equal(cfg.path, '/x:/y');
  assert.ok(cfg.pf.length >= 1);
});

test('switcherPaths follow PF_HOME and PF_LAUNCH_AGENTS_DIR', () => {
  const prev = { h: process.env.PF_HOME, l: process.env.PF_LAUNCH_AGENTS_DIR };
  process.env.PF_HOME = '/pfhome';
  process.env.PF_LAUNCH_AGENTS_DIR = '/agents';
  try {
    const p = switcherPaths();
    assert.equal(p.app, '/pfhome/switcher/PfSwitcher.app');
    assert.equal(p.helperJson, '/pfhome/switcher/helper.json');
    assert.equal(p.launchAgent, `/agents/${LABEL}.plist`);
  } finally {
    if (prev.h === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev.h;
    if (prev.l === undefined) delete process.env.PF_LAUNCH_AGENTS_DIR;
    else process.env.PF_LAUNCH_AGENTS_DIR = prev.l;
  }
});

test('install and uninstall --dry-run change nothing', async () => {
  const home = tmp('dry');
  const agents = tmp('agents');
  const prev = { h: process.env.PF_HOME, l: process.env.PF_LAUNCH_AGENTS_DIR };
  process.env.PF_HOME = home;
  process.env.PF_LAUNCH_AGENTS_DIR = agents;
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as { write: unknown }).write = () => true;
  try {
    const expected = process.platform === 'darwin' ? 0 : 1;
    assert.equal(await switcherCommand.run({} as never, ['install', '--dry-run']), expected);
    assert.equal(await switcherCommand.run({} as never, ['uninstall', '--dry-run']), 0);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(agents), []);
  } finally {
    (process.stdout as { write: unknown }).write = orig;
    if (prev.h === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev.h;
    if (prev.l === undefined) delete process.env.PF_LAUNCH_AGENTS_DIR;
    else process.env.PF_LAUNCH_AGENTS_DIR = prev.l;
  }
});

// ---- suite feature ----

test('the switcher is an optional built-in feature added to any suite', () => {
  const suite = withBuiltins({ summary: '', features: [{ id: 'cursor', summary: 'c', preset: 'cursor', packages: [], optional: false }] });
  assert.deepEqual(suite.features.map((f) => f.id), ['cursor', 'switcher']);
  const sw = suite.features[1]!;
  assert.equal(sw.optional, true);
  assert.equal(sw.builtin, 'switcher');
  // a suite.json that lists the id itself wins, and nothing is added twice
  assert.equal(withBuiltins(suite).features.length, 2);
  assert.equal(BUILTIN_FEATURES.length, 1);
});

test('featureStatuses reports the switcher without a preset', () => {
  const home = tmp('status');
  const prev = { h: process.env.PF_HOME, l: process.env.PF_LAUNCH_AGENTS_DIR };
  process.env.PF_HOME = home;
  process.env.PF_LAUNCH_AGENTS_DIR = tmp('agents');
  try {
    const [row] = featureStatuses({ summary: '', features: BUILTIN_FEATURES });
    assert.ok(row);
    assert.equal(row.state, process.platform === 'darwin' ? 'off' : 'unavailable');
  } finally {
    if (prev.h === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev.h;
    if (prev.l === undefined) delete process.env.PF_LAUNCH_AGENTS_DIR;
    else process.env.PF_LAUNCH_AGENTS_DIR = prev.l;
  }
});
