import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { projectSlug } from '@pulpfixer/kit/chats';
import { parseHotkey } from '@pulpfixer/kit/hotkey';
import { switcherCommand } from '../src/commands/switcher.js';
import { BUILTIN_FEATURES, withBuiltins } from '../src/suitefile.js';
import { featureStatuses, updateSuiteFeatures } from '../src/suite.js';
import { LABEL, helperConfig, helperSource, infoPlist, launchAgentPlist, sourceStamp, switcherPaths, updateSwitcher } from '../src/switcher/install.js';
import {
  NO_AGENTS,
  UNFINISHED_MAX_MS,
  agentsFromChats,
  chatsToLookUp,
  cleanTitle,
  isRunning,
  parseStateRows,
  readAgentChats,
  statusFromTail,
  titleFromHead,
  type AgentChat,
} from '../src/switcher/agents.js';
import {
  MAX_LOGO_BYTES,
  NEUTRAL_COLOR,
  SWITCHER_SCHEMA,
  cursorStoragePath,
  listWindows,
  localPath,
  normalizeColor,
  parseOpenFolders,
  parseRecentPaths,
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

  const got = listWindows(file, undefined, { home: tmp('nohome'), recent: false });
  assert.ok('windows' in got);
  assert.deepEqual(got.windows, [
    { path: b, name: 'beta', color: NEUTRAL_COLOR, logo: null, active: true, agents: NO_AGENTS, open: true },
    { path: a, name: 'alpha-app', color: '#eab308', logo: path.join(a, 'img', 'l.png'), active: false, agents: NO_AGENTS, open: true },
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

// ---- agents ----

const userLine = (text: string): string => JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${text}\n</user_query>` }] } });
const ENDED = JSON.stringify({ type: 'turn_ended', status: 'success' });
const pause = (ms = 25): Promise<void> => new Promise((r) => setTimeout(r, ms));

function transcript(home: string, folder: string, id: string, lines: string[]): string {
  const file = path.join(home, '.cursor', 'projects', projectSlug(folder), 'agent-transcripts', id, `${id}.jsonl`);
  write(file, lines.join('\n') + '\n');
  return file;
}

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

test('cleanTitle, titleFromHead and statusFromTail', () => {
  assert.equal(cleanTitle('  a \n  b\t c '), 'a b c');
  assert.equal(cleanTitle('x'.repeat(100)).length, 80);
  assert.equal(titleFromHead(userLine('fix   the\nbug')), 'fix the bug');
  const now = 1_000_000;
  assert.equal(statusFromTail(`${userLine('q')}\n${ENDED}\n`, now, now), 'success');
  assert.equal(statusFromTail(JSON.stringify({ type: 'turn_ended', status: 'error' }), now, now), 'error');
  assert.equal(statusFromTail(userLine('q'), now - 1000, now), 'running');
  assert.equal(statusFromTail(userLine('q'), now - 10 * 60 * 1000, now), 'stopped');
});

test('the newest added chat is the latest, and a chat still being written is running', async () => {
  const home = tmp('agents');
  const folder = '/work/proj';
  transcript(home, folder, ID1, [userLine('older request'), ENDED]);
  await pause();
  transcript(home, folder, ID2, [userLine('newer request')]);
  const chats = readAgentChats(folder, { home });
  assert.deepEqual(chats.map((c) => c.id), [ID2, ID1]);
  assert.deepEqual(chats.map((c) => c.status), ['running', 'success']);
  const info = agentsFromChats(folder, chats, { home });
  assert.equal(info.running, 1);
  assert.deepEqual(info.latest && { title: info.latest.title, status: info.latest.status }, { title: 'newer request', status: 'running' });
});

test("Cursor's tab title wins over the first request, and a folder with no chats has none", () => {
  const home = tmp('titles');
  const folder = '/work/other';
  transcript(home, folder, ID1, [userLine('first request'), ENDED]);
  const chats = readAgentChats(folder, { home });
  const info = agentsFromChats(folder, chats, { home, states: new Map([[ID1, { name: 'Tab title', unfinishedRunAt: null }]]) });
  assert.equal(info.running, 0);
  assert.equal(info.latest?.title, 'Tab title');
  assert.equal(info.latest?.status, 'success');
  assert.deepEqual(agentsFromChats('/work/none', readAgentChats('/work/none', { home }), { home }), NO_AGENTS);
});

test('an unfinished run in the state database counts until the chat finishes or the run is too old', () => {
  const now = 10 * UNFINISHED_MAX_MS;
  const chat = (over: Partial<AgentChat>): AgentChat => ({ id: ID1, title: '', status: 'success', createdAt: 0, updatedAt: now - 3_600_000, ...over });
  const st = (at: number | null) => ({ name: 'n', unfinishedRunAt: at });
  // began after the last transcript write: running even though the transcript says success (it is the previous turn)
  assert.equal(isRunning(chat({}), st(now - 600_000), now), true);
  // the transcript was written after the run began and ended the turn: finished
  assert.equal(isRunning(chat({ updatedAt: now - 1000 }), st(now - 600_000), now), false);
  // a run that never ended in the database for longer than the limit was killed
  assert.equal(isRunning(chat({}), st(now - UNFINISHED_MAX_MS - 1), now), false);
  assert.equal(isRunning(chat({}), st(null), now), false);
  assert.equal(isRunning(chat({}), undefined, now), false);
  assert.equal(isRunning(chat({ status: 'running' }), undefined, now), true);
});

test('only the newest chat and recently touched ones are looked up in the database', () => {
  const now = 100 * UNFINISHED_MAX_MS;
  const mk = (id: string, ago: number): AgentChat => ({ id, title: '', status: 'success', createdAt: 0, updatedAt: now - ago });
  const ids = chatsToLookUp([mk('aaaaaaaa-1', UNFINISHED_MAX_MS * 5), mk('bbbbbbbb-2', 1000), mk('cccccccc-3', UNFINISHED_MAX_MS * 5)], now);
  assert.deepEqual(ids, ['aaaaaaaa-1', 'bbbbbbbb-2']);
});

test('parseStateRows reads name and unfinished run, and skips junk', () => {
  const rows = parseStateRows(`${ID1}\tSome name\t1796082019576\n${ID2}\tOther\t\nnot-an-id\tx\t1\n\n`);
  assert.deepEqual([...rows.entries()], [
    [ID1, { name: 'Some name', unfinishedRunAt: 1796082019576 }],
    [ID2, { name: 'Other', unfinishedRunAt: null }],
  ]);
});

test('listWindows adds each window\'s agents', () => {
  const root = tmp('agentwin');
  const home = tmp('agenthome');
  const a = path.join(root, 'alpha');
  fs.mkdirSync(a);
  transcript(home, a, ID1, [userLine('do the thing'), ENDED]);
  const file = path.join(root, 'storage.json');
  write(file, storage([a]));
  const got = listWindows(file, undefined, { home });
  assert.ok('windows' in got);
  assert.equal(got.windows[0]!.agents.latest?.title, 'do the thing');
  assert.equal(got.windows[0]!.agents.running, 0);
  const off = listWindows(file, undefined, { home, agents: false });
  assert.ok('windows' in off);
  assert.deepEqual(off.windows[0]!.agents, NO_AGENTS);
});

// ---- updating with pf ----

test('sourceStamp identifies the helper and goes into helper.json', () => {
  const stamp = sourceStamp();
  assert.match(stamp, /^[0-9a-f]{12}$/);
  assert.equal(sourceStamp(), stamp);
  const parsed = parseHotkey('option+space');
  assert.ok('hotkey' in parsed);
  assert.equal(helperConfig(parsed.hotkey, { PATH: '/x' }).build, stamp);
});

async function withSwitcherHome<T>(fn: (dirs: { home: string; agents: string }) => Promise<T>): Promise<T> {
  const home = tmp('upd');
  const agents = tmp('updagents');
  const prev = { h: process.env.PF_HOME, l: process.env.PF_LAUNCH_AGENTS_DIR };
  process.env.PF_HOME = home;
  process.env.PF_LAUNCH_AGENTS_DIR = agents;
  const orig = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as { write: unknown }).write = () => true;
  (process.stderr as { write: unknown }).write = () => true;
  try {
    return await fn({ home, agents });
  } finally {
    (process.stdout as { write: unknown }).write = orig;
    (process.stderr as { write: unknown }).write = origErr;
    if (prev.h === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev.h;
    if (prev.l === undefined) delete process.env.PF_LAUNCH_AGENTS_DIR;
    else process.env.PF_LAUNCH_AGENTS_DIR = prev.l;
  }
}

test('pf update leaves a switcher that is not installed alone', async () => {
  await withSwitcherHome(async ({ home, agents }) => {
    assert.equal(await updateSwitcher(), 0);
    assert.equal(await updateSwitcher({ dryRun: true }), 0);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(agents), []);
  });
});

test('pf update --check and --dry-run on an installed but outdated switcher change nothing', { skip: process.platform !== 'darwin' }, async () => {
  await withSwitcherHome(async () => {
    const p = switcherPaths();
    write(p.binary, 'old binary');
    write(p.launchAgent, launchAgentPlist(p.binary, p.log));
    write(p.helperJson, JSON.stringify({ build: 'old-build' }));
    assert.equal(await updateSwitcher({ check: true }), 0);
    assert.equal(await updateSwitcher({ dryRun: true }), 0);
    assert.equal(await updateSuiteFeatures({ check: true, offline: true }), 0);
    assert.equal(fs.readFileSync(p.binary, 'utf8'), 'old binary');
    assert.equal(JSON.parse(fs.readFileSync(p.helperJson, 'utf8')).build, 'old-build');
  });
});

// ---- folders from Cursor's history ----

test("parseRecentPaths reads Cursor's Open Recent list, local folders and workspaces only", () => {
  const text = JSON.stringify({
    entries: [
      { folderUri: 'file:///w/one' },
      { fileUri: 'file:///w/a-file.txt' },
      { folderUri: 'vscode-remote://ssh-remote+box/home/x' },
      { workspace: { id: '1', configPath: 'file:///w/multi.code-workspace' } },
      { folderUri: 'file:///w/one' },
      { folderUri: 'file:///w/two' },
    ],
  });
  assert.deepEqual(parseRecentPaths(text), ['/w/one', '/w/multi.code-workspace', '/w/two']);
  assert.deepEqual(parseRecentPaths(null), []);
  assert.deepEqual(parseRecentPaths('{nope'), []);
  assert.deepEqual(parseRecentPaths('{}'), []);
});

const hasSqlite = fs.existsSync('/usr/bin/sqlite3');

test('listWindows adds folders from the history that have no window, open ones first', { skip: !hasSqlite }, async () => {
  const { spawnSync } = await import('node:child_process');
  const root = tmp('recent');
  const open = path.join(root, 'open');
  const closed = path.join(root, 'closed');
  const gone = path.join(root, 'gone');
  fs.mkdirSync(open);
  write(path.join(closed, 'pulpfixer.json'), JSON.stringify({ id: 'closed-repo-0123abcd', bgTone: { color: '#112233' } }));
  const history = JSON.stringify({ entries: [{ folderUri: uri(gone) }, { folderUri: uri(open) }, { folderUri: uri(closed) }] });
  const file = path.join(root, 'storage.json');
  write(file, storage([open]));
  const db = path.join(root, 'state.vscdb');
  const made = spawnSync('/usr/bin/sqlite3', [db, `create table ItemTable (key text unique, value blob); insert into ItemTable values ('history.recentlyOpenedPathsList', '${history}');`]);
  assert.equal(made.status, 0, String(made.stderr));

  const got = listWindows(file, undefined, { home: tmp('nohome') });
  assert.ok('windows' in got);
  assert.deepEqual(got.windows.map((w) => [w.name, w.open]), [['open', true], ['closed-repo', false]]);
  assert.equal(got.windows[1]!.color, '#112233');

  const openOnly = listWindows(file, undefined, { home: tmp('nohome'), recent: false });
  assert.ok('windows' in openOnly);
  assert.deepEqual(openOnly.windows.map((w) => w.name), ['open']);
});
