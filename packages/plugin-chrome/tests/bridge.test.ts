import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { askBridge, bridgeFocus, bridgeInfo, bridgeListJson, bridgeRunDir, bridgeSockets, clientArgv } from '../src/bridge.js';
import { chromeDriver, focusChrome, listChrome, listChromeRaw } from '../src/chrome.js';
import { chromeCommand } from '../src/commands/chrome.js';

// A socket path must stay under ~100 bytes, so the temp folders are /tmp/pf-*, not os.tmpdir()
const made: string[] = [];
const children: ChildProcess[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync('/tmp/pf-br-');
  made.push(dir);
  return dir;
}
after(() => {
  for (const c of children) c.kill('SIGKILL');
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

type Behavior =
  | { reply: unknown }
  | { raw: string }
  | { hang: true }
  | { windows: string[]; tabs?: Record<string, string[]>; info?: { version: string; pid: number }; list?: unknown };

/** Sockets must be answered while the client child is spawned synchronously, so the fake hosts live in a process of their own. */
const SERVER = `
const net = require('net');
const args = process.argv.slice(1);
let up = 0;
for (let i = 0; i < args.length; i += 2) {
  const behavior = JSON.parse(args[i + 1]);
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const at = buf.indexOf('\\n');
      if (at < 0) return;
      const req = JSON.parse(buf.slice(0, at));
      if (behavior.hang) return;
      if (behavior.raw !== undefined) return c.end(behavior.raw + '\\n');
      if (behavior.reply !== undefined) return c.end(JSON.stringify(behavior.reply) + '\\n');
      let reply;
      if (req.op === 'info') reply = Object.assign({ ok: true }, behavior.info || { version: '1.0.0', pid: 1 });
      else if (req.op === 'list') reply = { ok: true, protocol: 1, windows: behavior.list || [] };
      else if (req.op === 'focus') {
        if (!behavior.windows.includes(req.window)) reply = { ok: false, error: 'no-window' };
        else if (req.tab !== undefined && !((behavior.tabs || {})[req.window] || []).includes(req.tab)) reply = { ok: false, error: 'no-tab' };
        else reply = { ok: true };
      }
      c.end(JSON.stringify(reply) + '\\n');
    });
  });
  server.listen(args[i], () => { if (++up === args.length / 2) console.log('ready'); });
}
`;

async function hosts(dir: string, specs: Record<string, Behavior>): Promise<void> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const argv: string[] = [];
  for (const [name, behavior] of Object.entries(specs)) argv.push(path.join(dir, name), JSON.stringify(behavior));
  const child = spawn(process.execPath, ['-e', SERVER, ...argv], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (d) => String(d).includes('ready') && resolve());
    child.on('error', reject);
    child.on('exit', () => reject(new Error('fake hosts exited')));
  });
}

const win = (id: string, focusedAt: number, tabs: Array<[string, string, string]>, mode = 'normal') => ({
  id,
  mode,
  active: true,
  focusedAt,
  tabs: tabs.map(([tid, title, url]) => ({ id: tid, title, url })),
});

const A = 'aaaaaaaaaaaa.sock';
const B = 'bbbbbbbbbbbb.sock';

test('bridgeSockets lists only our sockets with a host name; a missing folder is none', async () => {
  const dir = tmp();
  assert.deepEqual(bridgeSockets(path.join(dir, 'nope')), []);
  await hosts(path.join(dir, 'run'), { [A]: { reply: { ok: true } } });
  fs.writeFileSync(path.join(dir, 'run', 'cccccccccccc.sock'), 'not a socket');
  fs.writeFileSync(path.join(dir, 'run', 'other.txt'), '');
  const found = bridgeSockets(path.join(dir, 'run'));
  assert.deepEqual(found.map((f) => path.basename(f)), [A]);
});

test('the run folder is under the pf home, where plugin-system stages the host', () => {
  const was = process.env.PF_HOME;
  process.env.PF_HOME = '/tmp/pf-home-x';
  try {
    assert.equal(bridgeRunDir(), '/tmp/pf-home-x/chrome/bridge/run');
  } finally {
    if (was === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = was;
  }
});

test('the client script is fixed text: the request and paths are arguments only', () => {
  const argv = clientArgv({ op: 'focus', window: '1; process.exit()' }, ['/tmp/x.sock']);
  assert.equal(argv[1], '-e');
  assert.ok(!argv[2]!.includes('process.exit()'));
  assert.ok(argv[3]!.includes('process.exit()'));
});

test('list merges the profiles, front to back by when each window had the focus', async () => {
  const dir = tmp();
  await hosts(dir, {
    [A]: { windows: [], list: [win('1', 100, [['11', 'Inbox', 'https://mail.example.com/?token=SECRET#x']]), win('2', 300, [['21', 'Docs', 'https://docs.example.com/']])] },
    [B]: { windows: [], list: [win('7', 200, [['71', 'Work', 'https://work.example.com/']])] },
  });
  const raw = listChromeRaw({ driver: 'bridge', bridgeDir: dir });
  assert.ok(!('error' in raw));
  assert.deepEqual(raw.windows.map((w) => w.id), ['2', '7', '1']);
  assert.equal(raw.running, true);
  assert.equal(raw.windows[0]!.tabs[0]!.host, 'docs.example.com');
});

test('the shaped list and its JSON carry no full URL', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { windows: [], list: [win('1', 1, [['11', 'Inbox', 'https://mail.example.com/u/0/?token=SECRET123#inbox']]), win('2', 2, [['21', '', '']], 'incognito')] } });
  const got = listChrome({ driver: 'bridge', bridgeDir: dir, pinsFile: path.join(dir, 'pins.json') });
  assert.ok(!('error' in got));
  const text = JSON.stringify(got);
  assert.ok(!text.includes('SECRET123'));
  assert.ok(text.includes('mail.example.com'));
  assert.equal(got.windows.length, 2);
});

test('a host that died is pruned; with no live host the list is null', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { windows: [], list: [] } });
  children.pop()!.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(path.join(dir, A)), 'a killed host leaves its socket file');
  assert.equal(bridgeListJson({ bridgeDir: dir }), null);
  assert.ok(!fs.existsSync(path.join(dir, A)), 'the stale socket is removed when it refuses');
});

test('a malformed or silent host does not break the others', async () => {
  const dir = tmp();
  await hosts(dir, {
    [A]: { raw: 'this is not json' },
    [B]: { windows: [], list: [win('9', 1, [['91', 'Ok', 'https://ok.example.com/']])] },
    'cccccccccccc.sock': { hang: true },
  });
  const json = bridgeListJson({ bridgeDir: dir, timeoutMs: 400 });
  assert.ok(json);
  assert.deepEqual(JSON.parse(json).windows.map((w: { id: string }) => w.id), ['9']);
  const { answers } = askBridge({ op: 'list' }, { bridgeDir: dir, timeoutMs: 400 });
  assert.deepEqual(answers.map((a) => a.error ?? 'reply').sort(), ['reply', 'timeout', 'unreadable answer']);
});

test('only malformed answers: null; a reply that says not ok is not a list', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { raw: '{broken' }, [B]: { reply: { ok: false, error: 'not-connected' } } });
  assert.equal(bridgeListJson({ bridgeDir: dir, timeoutMs: 400 }), null);
});

test('a list that is not valid is an error, not a crash', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { reply: { ok: true, windows: [{ id: 'x; rm', mode: 'normal', tabs: [] }] } } });
  const raw = listChromeRaw({ driver: 'bridge', bridgeDir: dir });
  // an entry with a bad id is dropped by the same parser every source goes through
  assert.ok(!('error' in raw));
  assert.equal(raw.windows.length, 0);
});

test('focus: the profile that owns the window answers ok, then Chrome is brought forward', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { windows: ['1'], tabs: { '1': ['11'] } }, [B]: { windows: ['7'], tabs: { '7': ['71', '72'] } } });
  let activated = 0;
  const opts = { driver: 'bridge' as const, bridgeDir: dir, activate: () => void activated++ };
  assert.equal(focusChrome('7', '72', opts), null);
  assert.equal(activated, 1);
  assert.deepEqual(bridgeFocus('1', undefined, { bridgeDir: dir }), { done: true });
});

test('focus: no host has the window or the tab: the same words AppleScript uses, and no activation', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { windows: ['1'], tabs: { '1': ['11'] } } });
  let activated = 0;
  const opts = { driver: 'auto' as const, bridgeDir: dir, activate: () => void activated++ };
  const noWindow = focusChrome('5', undefined, opts);
  assert.match(noWindow!.error, /no Chrome window 5/);
  const noTab = focusChrome('1', '99', opts);
  assert.match(noTab!.error, /window 1 has no tab 99/);
  assert.equal(activated, 0);
});

test('focus checks ids before anything is asked', () => {
  const dir = tmp();
  assert.equal(focusChrome('1; x', undefined, { bridgeDir: dir, driver: 'bridge' })!.code, 2);
  assert.equal(focusChrome('1', 'a b', { bridgeDir: dir, driver: 'bridge' })!.code, 2);
});

test('driver bridge with no host says so (and Chrome closed is just not running)', () => {
  const dir = tmp();
  const none = listChromeRaw({ driver: 'bridge', bridgeDir: dir, running: () => true });
  assert.ok('error' in none);
  assert.match(none.error, /bridge is not connected/);
  assert.match(none.hint ?? '', /pf suite enable chrome/);
  assert.deepEqual(listChromeRaw({ driver: 'bridge', bridgeDir: dir, running: () => false }), { running: false, windows: [] });
  const f = focusChrome('1', undefined, { driver: 'bridge', bridgeDir: dir, running: () => true });
  assert.match(f!.error, /bridge is not connected/);
  assert.match(focusChrome('1', undefined, { driver: 'bridge', bridgeDir: dir, running: () => false })!.error, /not running/);
});

test('driver applescript never asks the bridge', async () => {
  if (process.platform === 'darwin') return; // there it would run osascript
  const dir = tmp();
  await hosts(dir, { [A]: { windows: ['1'] } });
  const f = focusChrome('1', undefined, { driver: 'applescript', bridgeDir: dir });
  assert.match(f!.error, /macOS only/);
});

test('bridgeInfo reports the hosts that answered', async () => {
  const dir = tmp();
  await hosts(dir, { [A]: { windows: [], info: { version: '1.2.0', pid: 4242 } }, [B]: { raw: 'x' } });
  const info = bridgeInfo({ bridgeDir: dir, timeoutMs: 400 });
  assert.equal(info.sockets, 2);
  assert.deepEqual(info.hosts.map((h) => [h.version, h.pid]), [['1.2.0', 4242]]);
});

test('chromeDriver: the environment, then the saved setting, then auto', () => {
  const home = tmp();
  const was = { home: process.env.PF_HOME, driver: process.env.PF_CHROME_DRIVER };
  process.env.PF_HOME = home;
  delete process.env.PF_CHROME_DRIVER;
  try {
    assert.equal(chromeDriver(), 'auto');
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ plugins: { chrome: { driver: 'applescript' } } }));
    assert.equal(chromeDriver(), 'applescript');
    assert.equal(chromeDriver({ PF_CHROME_DRIVER: 'bridge' }), 'bridge');
    assert.equal(chromeDriver({ PF_CHROME_DRIVER: 'nonsense' }), 'applescript');
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ plugins: { chrome: { driver: 'nonsense' } } }));
    assert.equal(chromeDriver(), 'auto');
  } finally {
    if (was.home === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = was.home;
    if (was.driver !== undefined) process.env.PF_CHROME_DRIVER = was.driver;
  }
});

async function runCommand(args: string[], env: Record<string, string | undefined>): Promise<{ code: number; out: string; err: string }> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  const out: string[] = [];
  const err: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (err.push(String(s)), true)) as typeof process.stderr.write;
  try {
    const code = await chromeCommand.run({} as never, args);
    return { code, out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
    for (const k of Object.keys(env)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('pf chrome driver and status', async () => {
  const home = tmp();
  const env = { PF_HOME: home, PF_CHROME_DRIVER: undefined, NO_COLOR: '1' };
  assert.equal((await runCommand(['driver'], env)).out.trim(), 'auto (default)');
  assert.equal((await runCommand(['driver', 'bridge'], env)).code, 0);
  assert.equal((await runCommand(['driver'], env)).out.trim(), 'bridge');
  const bad = await runCommand(['driver', 'nope'], env);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /not a driver/);
  assert.equal((await runCommand(['driver', 'auto'], env)).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).plugins.chrome.driver, undefined);

  const none = JSON.parse((await runCommand(['status', '--json'], env)).out);
  assert.deepEqual(none.bridge, { connected: 0, sockets: 0, hosts: [] });
  assert.equal(none.setting, 'auto');

  await hosts(path.join(home, 'chrome', 'bridge', 'run'), { [A]: { windows: [], info: { version: '1.0.0', pid: 77 } } });
  const on = JSON.parse((await runCommand(['status', '--json'], env)).out);
  assert.equal(on.using, 'bridge');
  assert.deepEqual(on.bridge, { connected: 1, sockets: 1, hosts: [{ version: '1.0.0', pid: 77 }] });
  assert.match((await runCommand(['status'], env)).out, /1 connected/);
});
