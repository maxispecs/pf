import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { projectSlug } from '@pulpfixer/kit/chats';
import { switcherCommand, usedAgo } from '../src/commands/switcher.js';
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
  displayName,
  projectName,
  resolveLogo,
  switcherJson,
} from '../src/switcher/windows.js';
import {
  MAX_ACTIVITY_BYTES,
  activityFile,
  activityLine,
  byLastUse,
  parseActivity,
  readActivity,
  recordActivity,
} from '../src/switcher/activity.js';
import { codiconGlyph, codiconTable, normalizeIconName } from '../src/switcher/codicons.js';
import { MAX_CACHED_LOGOS, cacheLogos, logoConfig, logoKey } from '../src/switcher/logos.js';
import { CLOSE_MAX_AGE_MS, closeDir, closeFileName, closeRequestText, requestClose } from '../src/switcher/close.js';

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
  assert.equal(displayName('Alpha', 'alpha-app-0123abcd', '/x/alpha'), 'Alpha');
  assert.equal(displayName('  Alpha  ', 'alpha-app-0123abcd', '/x/alpha'), 'Alpha');
  assert.equal(displayName(undefined, 'alpha-app-0123abcd', '/x/alpha'), 'alpha-app');
  assert.equal(displayName('   ', 'alpha-app-0123abcd', '/x/alpha'), 'alpha-app');
  assert.equal(displayName('a'.repeat(81), 'alpha-app-0123abcd', '/x/alpha'), 'alpha-app');
  assert.equal(displayName('bad\nname', 'alpha-app-0123abcd', '/x/alpha'), 'alpha-app');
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
  write(path.join(a, 'pulpfixer.json'), JSON.stringify({ id: 'alpha-app-0123abcd', bgTone: { color: '#EAB308', logo: 'img/l.png', logoFit: 'height', logoAlign: 'right' } }));
  write(path.join(a, 'img', 'l.png'), Buffer.from([1]));
  fs.mkdirSync(b);
  const file = path.join(root, 'storage.json');
  write(file, storage([a, b, gone], b));

  const got = listWindows(file, undefined, { home: tmp('nohome'), recent: false, activity: new Map() });
  assert.ok('windows' in got);
  assert.deepEqual(got.windows, [
    { path: b, name: 'beta', color: NEUTRAL_COLOR, logo: null, logoFit: 'contain', logoAlign: 'center', icon: null, iconGlyph: null, active: true, lastUsed: null, agents: NO_AGENTS, open: true },
    { path: a, name: 'alpha-app', color: '#eab308', logo: path.join(a, 'img', 'l.png'), logoFit: 'height', logoAlign: 'right', icon: null, iconGlyph: null, active: false, lastUsed: null, agents: NO_AGENTS, open: true },
  ]);
  assert.deepEqual(switcherJson(got.windows).schema, SWITCHER_SCHEMA);
});

test('listWindows prefers pulpfixer.json name and still uses the id when it is absent', () => {
  const root = tmp('named');
  const named = path.join(root, 'alpha');
  const plain = path.join(root, 'beta');
  write(path.join(named, 'pulpfixer.json'), JSON.stringify({ id: 'alpha-app-0123abcd', name: 'Alpha' }));
  write(path.join(plain, 'pulpfixer.json'), JSON.stringify({ id: 'beta-app-0123abcd' }));
  const file = path.join(root, 'storage.json');
  write(file, storage([named, plain]));
  const got = listWindows(file, undefined, { home: tmp('nohome'), recent: false, activity: new Map() });
  assert.ok('windows' in got);
  assert.deepEqual(got.windows.map(w => w.name), ['Alpha', 'beta-app']);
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
    // the lifecycle moved to pf service: no install, uninstall or status here
    assert.equal(await switcherCommand.run({} as never, ['install']), 2);
    assert.equal(await switcherCommand.run({} as never, ['uninstall']), 2);
    assert.equal(await switcherCommand.run({} as never, ['status']), 2);
    assert.equal(await switcherCommand.run({} as never, ['list', 'extra']), 2);
    assert.equal(await switcherCommand.run({} as never, ['config', 'set']), 2);
    assert.equal(await switcherCommand.run({} as never, ['config', 'set', 'space']), 2);
  } finally {
    (process.stderr as { write: unknown }).write = orig;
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

// ---- order of last use ----

test('parseActivity keeps the latest entry per folder and skips junk', () => {
  const text = [
    activityLine('/w/a', 'focus', 1000),
    activityLine('/w/b/', 'switcher', 3000),
    activityLine('/w/a', 'switcher', 2000),
    activityLine('/w/a', 'focus', 1500),
    'not json',
    JSON.stringify({ at: 'yesterday', path: '/w/c' }),
    JSON.stringify({ at: new Date(5000).toISOString(), path: 'relative' }),
    '',
  ].join('\n');
  const got = parseActivity(text);
  assert.deepEqual([...got.values()], [
    { at: 2000, path: '/w/a', via: 'switcher' },
    { at: 3000, path: '/w/b', via: 'switcher' },
  ]);
  assert.equal(parseActivity(null).size, 0);
});

test('byLastUse puts the most recent first and keeps the order of unknown ones', () => {
  const latest = parseActivity(activityLine('/c', 'focus', 1) + activityLine('/b', 'focus', 2));
  const items = ['/a', '/b', '/c', '/d'].map((p) => ({ path: p }));
  assert.deepEqual(byLastUse(items, latest).map((i) => i.path), ['/b', '/c', '/a', '/d']);
});

test('listWindows orders open windows and history folders by last use and marks the latest active', { skip: !hasSqlite }, async () => {
  const { spawnSync } = await import('node:child_process');
  const root = tmp('order');
  const [a, b, c, r1, r2] = ['a', 'b', 'c', 'r1', 'r2'].map((n) => path.join(root, n));
  for (const d of [a, b, c, r1, r2]) fs.mkdirSync(d!);
  const file = path.join(root, 'storage.json');
  write(file, storage([a!, b!, c!], a));
  const history = JSON.stringify({ entries: [{ folderUri: uri(r1!) }, { folderUri: uri(r2!) }] });
  spawnSync('/usr/bin/sqlite3', [path.join(root, 'state.vscdb'), `create table ItemTable (key text unique, value blob); insert into ItemTable values ('history.recentlyOpenedPathsList', '${history}');`]);

  const activity = parseActivity(activityLine(b!, 'focus', 1000) + activityLine(c!, 'focus', 3000) + activityLine(r2!, 'switcher', 2000));
  const got = listWindows(file, undefined, { home: tmp('nohome'), activity });
  assert.ok('windows' in got);
  assert.deepEqual(got.windows.map((w) => [path.basename(w.path), w.open, w.active]), [
    ['c', true, true],
    ['b', true, false],
    ['a', true, false],
    ['r2', false, false],
    ['r1', false, false],
  ]);
  assert.equal(got.windows[0]!.lastUsed, new Date(3000).toISOString());
  assert.equal(got.windows[2]!.lastUsed, null);

  // without log entries Cursor's last active window stays first
  const none = listWindows(file, undefined, { home: tmp('nohome'), activity: new Map(), recent: false });
  assert.ok('windows' in none);
  assert.deepEqual(none.windows.map((w) => [path.basename(w.path), w.active]), [['a', true], ['b', false], ['c', false]]);
});

test('readActivity compacts a log past its size limit to one line per folder', () => {
  const file = path.join(tmp('compact'), 'switcher', 'history.jsonl');
  recordActivity('/w/a', 'focus', file, 1000);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const filler = activityLine('/w/b', 'focus', 2000).repeat(Math.ceil(MAX_ACTIVITY_BYTES / 60) + 10);
  fs.appendFileSync(file, filler);
  const got = readActivity(file);
  assert.deepEqual([...got.keys()].sort(), ['/w/a', '/w/b']);
  assert.equal(fs.readFileSync(file, 'utf8'), activityLine('/w/a', 'focus', 1000) + activityLine('/w/b', 'focus', 2000));
  assert.deepEqual(readActivity(path.join(tmp('none'), 'x.jsonl')), new Map());
});

test('pf switcher record logs a folder and refuses anything else with exit 2', async () => {
  const home = tmp('rechome');
  const folder = tmp('recfolder');
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = () => true;
  try {
    assert.equal(await switcherCommand.run({} as never, ['record', folder]), 0);
    for (const bad of [[], ['relative'], ['--json'], [path.join(folder, 'missing')], [folder, 'extra']]) {
      assert.equal(await switcherCommand.run({} as never, ['record', ...bad]), 2, bad.join(' '));
    }
    const got = readActivity(activityFile());
    assert.deepEqual([...got.values()].map((e) => [e.path, e.via]), [[folder, 'switcher']]);
  } finally {
    (process.stderr as { write: unknown }).write = orig;
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
});

test('pf switcher close leaves one private request per folder and refuses anything else with exit 2', async () => {
  const home = tmp('clhome');
  const folder = tmp('clfolder');
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  const origErr = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);
  (process.stderr as { write: unknown }).write = () => true;
  (process.stdout as { write: unknown }).write = () => true;
  try {
    for (const bad of [[], ['relative'], [path.join(folder, 'missing')], [folder, 'extra']]) {
      assert.equal(await switcherCommand.run({} as never, ['close', ...bad]), 2, bad.join(' '));
    }
    assert.equal(await switcherCommand.run({} as never, ['close', folder, '--dry-run']), 0);
    assert.equal(fs.existsSync(closeDir()), false, 'a dry run writes nothing');
    assert.equal(await switcherCommand.run({} as never, ['close', folder]), 0);
    assert.equal(await switcherCommand.run({} as never, ['close', folder]), 0);
    assert.deepEqual(fs.readdirSync(closeDir()), [closeFileName(folder)]);
    const file = path.join(closeDir(), closeFileName(folder));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).path, folder);
  } finally {
    (process.stderr as { write: unknown }).write = origErr;
    (process.stdout as { write: unknown }).write = origOut;
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
});

test('a close request names its folder by hash and old unclaimed ones are swept', () => {
  // pinned: the extension computes the same name (ext-pulpfixer-vscode/tests/closeRequests.test.ts)
  assert.equal(closeFileName('/w/a'), '2d00e6ed0f99628437238afccb181601.json');
  assert.notEqual(closeFileName('/w/a'), closeFileName('/w/b'));
  assert.equal(closeFileName('/w/a'), closeFileName('/w/a'));
  assert.equal(closeRequestText('/w/a', Date.UTC(2026, 11, 1, 12)), '{"at":"2026-12-01T12:00:00.000Z","path":"/w/a"}\n');

  const dir = path.join(tmp('clsweep'), 'close');
  const now = Date.now();
  requestClose('/w/old', dir, now - 2 * CLOSE_MAX_AGE_MS);
  const old = path.join(dir, closeFileName('/w/old'));
  fs.utimesSync(old, (now - 2 * CLOSE_MAX_AGE_MS) / 1000, (now - 2 * CLOSE_MAX_AGE_MS) / 1000);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not ours');
  const made = requestClose('/w/new', dir, now);
  assert.equal(made.swept, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), [closeFileName('/w/new'), 'notes.txt'].sort());
});

test('usedAgo', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(usedAgo(null, now), '');
  assert.equal(usedAgo('2026-12-01T11:59:30Z', now), 'just now');
  assert.equal(usedAgo('2026-12-01T11:55:00Z', now), '5m ago');
  assert.equal(usedAgo('2026-12-01T09:00:00Z', now), '3h ago');
  assert.equal(usedAgo('2026-11-29T12:00:00Z', now), '2d ago');
});

// ---- logo cache ----

const win = (folder: string, logo: string | null): Parameters<typeof cacheLogos>[0][number] => ({
  path: folder,
  name: path.basename(folder),
  color: NEUTRAL_COLOR,
  logo,
  logoFit: 'contain',
  logoAlign: 'center',
  icon: null,
  iconGlyph: null,
  active: false,
  lastUsed: null,
  agents: NO_AGENTS,
  open: true,
});

test('cacheLogos copies a logo, refreshes it when it changes and survives the repo losing it', () => {
  const root = tmp('logocache');
  const dir = path.join(root, 'cache');
  const repo = path.join(root, 'repo');
  write(path.join(repo, 'pulpfixer.json'), JSON.stringify({ bgTone: { logo: 'l.png' } }));
  const src = path.join(repo, 'l.png');
  write(src, Buffer.from([1, 2, 3]));

  const first = [win(repo, src)];
  cacheLogos(first, dir);
  const cached = first[0]!.logo!;
  assert.equal(cached, path.join(dir, logoKey(repo) + '.png'));
  assert.deepEqual([...fs.readFileSync(cached)], [1, 2, 3]);
  assert.equal(fs.statSync(cached).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  // changed logo: the copy follows
  write(src, Buffer.from([9, 9, 9, 9]));
  const second = [win(repo, src)];
  cacheLogos(second, dir);
  assert.deepEqual([...fs.readFileSync(second[0]!.logo!)], [9, 9, 9, 9]);

  // the repo no longer has it (branch switch): the last copy is used
  fs.rmSync(src);
  const third = [win(repo, null)];
  cacheLogos(third, dir);
  assert.equal(third[0]!.logo, cached);
  assert.deepEqual([...fs.readFileSync(cached)], [9, 9, 9, 9]);

  // an unreadable config keeps it too
  write(path.join(repo, 'pulpfixer.json'), '{ "bgTone": ');
  const fourth = [win(repo, null)];
  cacheLogos(fourth, dir);
  assert.equal(fourth[0]!.logo, cached);

  // a readable config with no logo drops the copy
  write(path.join(repo, 'pulpfixer.json'), JSON.stringify({ bgTone: { color: '#fff' } }));
  const fifth = [win(repo, null)];
  cacheLogos(fifth, dir);
  assert.equal(fifth[0]!.logo, null);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('cacheLogos leaves a folder with no logo and no copy alone, and replaces a copy of another type', () => {
  const root = tmp('logocache2');
  const dir = path.join(root, 'cache');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const none = [win(repo, null)];
  cacheLogos(none, dir);
  assert.equal(none[0]!.logo, null);
  assert.equal(fs.existsSync(dir), false);

  write(path.join(repo, 'a.png'), Buffer.from([1]));
  write(path.join(repo, 'b.svg'), '<svg/>');
  cacheLogos([win(repo, path.join(repo, 'a.png'))], dir);
  const swapped = [win(repo, path.join(repo, 'b.svg'))];
  cacheLogos(swapped, dir);
  assert.equal(swapped[0]!.logo, path.join(dir, logoKey(repo) + '.svg'));
  assert.deepEqual(fs.readdirSync(dir), [logoKey(repo) + '.svg']);
});

test('logoConfig tells a logo, none and an unreadable config apart; the cache is pruned past its limit', () => {
  const root = tmp('logocfg');
  const set = path.join(root, 'set');
  const none = path.join(root, 'none');
  const bad = path.join(root, 'bad');
  write(path.join(set, 'pulpfixer.json'), JSON.stringify({ bgTone: { logo: 'x.png' } }));
  write(path.join(none, 'pulpfixer.json'), JSON.stringify({ id: 'a' }));
  write(path.join(bad, 'pulpfixer.json'), '{');
  assert.equal(logoConfig(set), 'set');
  assert.equal(logoConfig(none), 'none');
  assert.equal(logoConfig(bad), 'unknown');
  assert.equal(logoConfig(path.join(root, 'missing')), 'unknown');

  const dir = path.join(root, 'cache');
  for (let i = 0; i < MAX_CACHED_LOGOS + 1; i++) write(path.join(dir, `${String(i).padStart(32, '0')}.png`), 'x');
  const png = path.join(set, 'x.png');
  write(png, Buffer.from([1]));
  cacheLogos([win(set, png)], dir);
  assert.deepEqual(fs.readdirSync(dir), [logoKey(set) + '.png']);
});

// ---- codicon icon ----

test('normalizeIconName accepts only a codicon class suffix', () => {
  assert.equal(normalizeIconName(' git-branch '), 'git-branch');
  assert.equal(normalizeIconName('rocket'), 'rocket');
  for (const bad of ['', 'Rocket', 'a b', 'a--b', '-a', 'a-', '../x', 'a'.repeat(41), 5, null, undefined]) {
    assert.equal(normalizeIconName(bad), null, `${String(bad)} is not an icon name`);
  }
});

test('the codicon table gives code points and the font ships with the service', () => {
  const glyphs = codiconTable();
  assert.ok(glyphs.size > 500);
  assert.equal(codiconGlyph('rocket', glyphs), 0xeb44);
  assert.equal(codiconGlyph('not-a-codicon', glyphs), null);
  assert.equal(codiconGlyph(null, glyphs), null);
  const bad = tmp('codicons');
  write(path.join(bad, 'c.json'), JSON.stringify({ ok: 60000, neg: -1, big: 70000, str: 'x' }));
  assert.deepEqual([...codiconTable(path.join(bad, 'c.json')).keys()], ['ok']);
  assert.equal(codiconTable(path.join(bad, 'missing.json')).size, 0);
});

test('listWindows gives a repo its bgTone.icon, with its code point', () => {
  const root = tmp('icon');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const c = path.join(root, 'c');
  write(path.join(a, 'pulpfixer.json'), JSON.stringify({ bgTone: { icon: 'rocket' } }));
  write(path.join(b, 'pulpfixer.json'), JSON.stringify({ bgTone: { icon: 'Not A Name' } }));
  write(path.join(c, 'pulpfixer.json'), JSON.stringify({ bgTone: { icon: 'no-such-icon' } }));
  const file = path.join(root, 'storage.json');
  write(file, storage([a, b, c]));
  const got = listWindows(file, undefined, { home: tmp('nohome'), recent: false, activity: new Map(), agents: false });
  assert.ok('windows' in got);
  const by = Object.fromEntries(got.windows.map((w) => [path.basename(w.path), w]));
  assert.deepEqual([by.a!.icon, by.a!.iconGlyph], ['rocket', 0xeb44]);
  assert.deepEqual([by.b!.icon, by.b!.iconGlyph], [null, null]);
  assert.deepEqual([by.c!.icon, by.c!.iconGlyph], ['no-such-icon', null]);
});
