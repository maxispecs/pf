import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { capture } from '@pulpfixer/kit/exec';

/**
 * The client side of the Chrome bridge: the extension `@pulpfixer/ext-chrome-bridge` answers pf's questions about
 * Chrome windows and tabs through a native messaging host, which listens on a Unix socket per Chrome profile that has
 * the extension (`~/.pf/chrome/bridge/run/<12 hex>.sock`, folder 0700, sockets 0600). With a bridge connected pf reads
 * and focuses Chrome through it and macOS is never asked about Automation.
 *
 * Protocol (one request per connection, one JSON line each way, `BRIDGE_PROTOCOL` 1): `{ op: 'info' }`,
 * `{ op: 'list' }`, `{ op: 'focus', window, tab? }` (ids are digit strings). This package never imports the
 * extension: this comment, `docs/content/plugins/chrome.mdx` and the extension's `host/relay.ts` are the contract.
 *
 * The rest of this plugin is synchronous (AppleScript through `capture`), so the sockets are asked from one short
 * `node -e` child with a fixed script: the request, a timeout and the socket paths go in as arguments, nothing is
 * interpolated into the script, and the answers come back as one JSON array on stdout.
 */
export const BRIDGE_PROTOCOL = 1;
const SOCKET_NAME = /^[0-9a-f]{12}\.sock$/;
const TIMEOUT_MS = 4000;

/** Where the hosts listen. plugin-system's `bridgePaths().run` is the same folder. */
export const bridgeRunDir = (): string => path.join(pfHome(), 'chrome', 'bridge', 'run');

/** The socket files of running hosts (ours, in the run folder). A stale file is found out, and removed, when it is asked. */
export function bridgeSockets(dir: string = bridgeRunDir()): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names.sort()) {
    if (!SOCKET_NAME.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isSocket() && (typeof process.getuid !== 'function' || st.uid === process.getuid())) found.push(file);
    } catch {
      // gone meanwhile
    }
  }
  return found;
}

/**
 * Runs in the child: asks every socket at once and prints `[{ path, reply } | { path, error }]`. A socket that refuses
 * the connection (a host that died) is removed. Fixed text; arguments are the request line, the timeout in ms and the paths.
 */
export const CLIENT_SCRIPT = `
const net = require('net');
const fs = require('fs');
const [request, ms, ...paths] = process.argv.slice(1);
const results = [];
let left = paths.length;
const finish = () => {
  if (--left > 0) return;
  process.stdout.write(JSON.stringify(results), () => process.exit(0));
};
if (!left) process.stdout.write('[]', () => process.exit(0));
for (const p of paths) {
  let buffer = '';
  let settled = false;
  let timer;
  const socket = net.createConnection(p);
  const end = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    results.push(Object.assign({ path: p }, result));
    finish();
  };
  timer = setTimeout(() => end({ error: 'timeout' }), Number(ms));
  socket.on('connect', () => socket.write(request + '\\n'));
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 8e6) return end({ error: 'too large' });
    const at = buffer.indexOf('\\n');
    if (at < 0) return;
    try {
      end({ reply: JSON.parse(buffer.slice(0, at)) });
    } catch (e) {
      end({ error: 'unreadable answer' });
    }
  });
  socket.on('error', (e) => {
    if (e.code === 'ECONNREFUSED' || e.code === 'ENOENT') {
      try { fs.unlinkSync(p); } catch (x) {}
    }
    end({ error: String(e.code || e.message) });
  });
  socket.on('close', () => end({ error: 'closed' }));
}
`;

export const clientArgv = (request: object, paths: string[], timeoutMs: number = TIMEOUT_MS): string[] => [
  process.execPath,
  '-e',
  CLIENT_SCRIPT,
  JSON.stringify(request),
  String(timeoutMs),
  ...paths,
];

export interface BridgeOptions {
  /** Tests: another run folder. */
  bridgeDir?: string;
  /** Tests: another way to run the child. */
  ask?: (argv: string[], timeoutMs: number) => { ok: boolean; stdout: string };
  timeoutMs?: number;
}

export interface Answer {
  path: string;
  reply?: Record<string, unknown>;
  error?: string;
}

const defaultRun = (argv: string[], timeoutMs: number) => {
  const r = capture(argv, { timeout: timeoutMs });
  return { ok: r.ok, stdout: r.stdout };
};

/** Ask every connected host one thing. `sockets` is how many files were asked; an answer is a reply or an error. */
export function askBridge(request: object, opts: BridgeOptions = {}): { sockets: number; answers: Answer[] } {
  const paths = bridgeSockets(opts.bridgeDir);
  if (!paths.length) return { sockets: 0, answers: [] };
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const r = (opts.ask ?? defaultRun)(clientArgv(request, paths, timeoutMs), timeoutMs + 5000);
  if (!r.ok) return { sockets: paths.length, answers: paths.map((p) => ({ path: p, error: 'could not ask' })) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { sockets: paths.length, answers: paths.map((p) => ({ path: p, error: 'unreadable answer' })) };
  }
  if (!Array.isArray(parsed)) return { sockets: paths.length, answers: paths.map((p) => ({ path: p, error: 'unreadable answer' })) };
  const answers: Answer[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const x = item as Record<string, unknown>;
    if (typeof x.path !== 'string' || !paths.includes(x.path)) continue;
    if (x.reply && typeof x.reply === 'object' && !Array.isArray(x.reply)) answers.push({ path: x.path, reply: x.reply as Record<string, unknown> });
    else answers.push({ path: x.path, error: typeof x.error === 'string' ? x.error.slice(0, 80) : 'no answer' });
  }
  return { sockets: paths.length, answers };
}

/**
 * Chrome's windows through the bridge, as the JSON text `parseRawList` reads (so one parser checks every source), front
 * to back across profiles by when each window last had the focus. Null when no bridge answered (none connected, or
 * every one failed): the caller then falls back or reports.
 */
export function bridgeListJson(opts: BridgeOptions = {}): string | null {
  const { answers } = askBridge({ op: 'list' }, opts);
  const windows: Array<{ focusedAt: number; at: number; window: unknown }> = [];
  let answered = 0;
  for (const a of answers) {
    if (!a.reply || a.reply.ok !== true || !Array.isArray(a.reply.windows)) continue;
    answered++;
    for (const w of a.reply.windows as unknown[]) {
      const focusedAt = w && typeof w === 'object' && typeof (w as { focusedAt?: unknown }).focusedAt === 'number' ? (w as { focusedAt: number }).focusedAt : 0;
      windows.push({ focusedAt, at: windows.length, window: w });
    }
  }
  if (!answered) return null;
  windows.sort((x, y) => y.focusedAt - x.focusedAt || x.at - y.at);
  return JSON.stringify({ running: true, windows: windows.map((w) => w.window) });
}

export type BridgeFocus = { done: true } | { failure: 'no-window' | 'no-tab' } | null;

/**
 * Focus a window (and tab) through the bridge: the host whose profile owns the window answers ok, the others say they
 * do not have it. `done` on any ok; `no-tab` / `no-window` when the hosts answered and none had it; null when no
 * bridge could be asked (so the caller may fall back).
 */
export function bridgeFocus(windowId: string, tabId: string | undefined, opts: BridgeOptions = {}): BridgeFocus {
  const { answers } = askBridge(tabId === undefined ? { op: 'focus', window: windowId } : { op: 'focus', window: windowId, tab: tabId }, opts);
  let noTab = false;
  let noWindow = false;
  for (const a of answers) {
    if (!a.reply) continue;
    if (a.reply.ok === true) return { done: true };
    if (a.reply.error === 'no-tab') noTab = true;
    else if (a.reply.error === 'no-window') noWindow = true;
  }
  if (noTab) return { failure: 'no-tab' };
  if (noWindow) return { failure: 'no-window' };
  return null;
}

export interface BridgeInfo {
  path: string;
  version: string;
  pid: number;
}

/** The running hosts and the version of the extension behind each (for `pf chrome status`). */
export function bridgeInfo(opts: BridgeOptions = {}): { sockets: number; hosts: BridgeInfo[] } {
  const { sockets, answers } = askBridge({ op: 'info' }, opts);
  const hosts: BridgeInfo[] = [];
  for (const a of answers) {
    if (!a.reply || a.reply.ok !== true) continue;
    hosts.push({ path: a.path, version: typeof a.reply.version === 'string' ? a.reply.version : '', pid: typeof a.reply.pid === 'number' ? a.reply.pid : 0 });
  }
  return { sockets, hosts };
}
