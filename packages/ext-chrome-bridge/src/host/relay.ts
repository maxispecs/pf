/**
 * The long-lived half of the bridge. Chrome starts the host when the extension opens a native port, and keeps it
 * until the port closes. After the extension's `hello` the host listens on a local Unix socket in the run folder
 * (`~/.pf/chrome/bridge/run/<token>.sock`: a random token per host process, folder 0700, socket 0600) and relays
 * pf's requests to the extension through the port and the extension's answers back, one request per connection:
 * pf writes one JSON line and reads one JSON line.
 *
 * Only the fixed operations pass (`info` is answered here, `list` and `focus` go to the extension), ids must be
 * digits, and the line size, the number of open requests and the wait are bounded. The host never reads or writes
 * anything but its socket and the port.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const HOST_PROTOCOL = 1;
export const MAX_LINE = 4096;
export const MAX_PENDING = 16;
export const DEFAULT_TIMEOUT_MS = 5000;
/** macOS allows 104 bytes in a socket path (including the end); stay under it. */
export const MAX_SOCKET_PATH = 100;

const IDLE_MS = 10_000;
const isId = (v: unknown): v is string => typeof v === 'string' && /^\d{1,15}$/.test(v);

export interface HostOptions {
  /** The run folder the socket goes in. */
  dir: string;
  /** Send a message to the extension (through the native port). */
  send: (message: unknown) => void;
  /** Tests: a fixed token instead of a random one. */
  token?: string;
  timeoutMs?: number;
}

/** What a socket client may ask, checked: or why not. */
export function parseClientRequest(line: string): { op: 'info' } | { op: 'list' } | { op: 'focus'; window: string; tab?: string } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { error: 'not JSON' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'a request is an object' };
  const r = raw as Record<string, unknown>;
  if (r.op === 'info') return { op: 'info' };
  if (r.op === 'list') return { op: 'list' };
  if (r.op === 'focus') {
    if (!isId(r.window)) return { error: 'focus needs a window id (digits)' };
    if (r.tab !== undefined && !isId(r.tab)) return { error: 'a tab id is digits' };
    return r.tab === undefined ? { op: 'focus', window: r.window } : { op: 'focus', window: r.window, tab: r.tab };
  }
  return { error: `unknown request ${String(r.op)}` };
}

interface Pending {
  socket: net.Socket;
  timer: NodeJS.Timeout;
}

export class BridgeHost {
  private server: net.Server | null = null;
  private file: string | null = null;
  private version = '';
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, Pending>();
  private readonly timeoutMs: number;

  constructor(private readonly opts: HostOptions) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The socket path once listening, else null. */
  get socketPath(): string | null {
    return this.file;
  }

  /** A message from the extension: its `hello` (first, once) or the answer to a request (`{ id, ... }`). */
  async onExtensionMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const m = message as Record<string, unknown>;
    if (m.op === 'hello') {
      if (this.server) return; // a second hello changes nothing
      if (m.protocol !== HOST_PROTOCOL) {
        this.opts.send({ op: 'hello', ok: false, error: `protocol ${String(m.protocol)} is not supported (this helper speaks ${HOST_PROTOCOL}): run pf update` });
        return;
      }
      this.version = typeof m.version === 'string' ? m.version.slice(0, 40) : '';
      try {
        await this.listen();
        this.opts.send({ op: 'hello', ok: true, protocol: HOST_PROTOCOL });
      } catch (e) {
        this.opts.send({ op: 'hello', ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (typeof m.id === 'number') {
      const waiting = this.pending.get(m.id);
      if (!waiting) return;
      this.pending.delete(m.id);
      clearTimeout(waiting.timer);
      const { id: _id, ...reply } = m;
      this.reply(waiting.socket, reply);
    }
  }

  private listen(): Promise<void> {
    const { dir } = this.opts;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // not ours to change: the socket itself is 0600
    }
    const file = path.join(dir, `${this.opts.token ?? randomBytes(6).toString('hex')}.sock`);
    if (Buffer.byteLength(file) > MAX_SOCKET_PATH) throw new Error(`the socket path ${file} is longer than a Unix socket allows`);
    fs.rmSync(file, { force: true });
    const server = net.createServer((socket) => this.accept(socket));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', (e) => {
        this.server = null;
        reject(e);
      });
      server.listen(file, () => {
        try {
          fs.chmodSync(file, 0o600);
        } catch (e) {
          server.close();
          this.server = null;
          reject(e);
          return;
        }
        this.file = file;
        resolve();
      });
    });
  }

  private reply(socket: net.Socket, body: unknown): void {
    if (socket.destroyed) return;
    socket.end(JSON.stringify(body) + '\n');
  }

  private accept(socket: net.Socket): void {
    let buffer = '';
    let handled = false;
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      if (handled) return;
      buffer += chunk.toString('utf8');
      const at = buffer.indexOf('\n');
      if (at < 0) {
        if (buffer.length > MAX_LINE) {
          handled = true;
          this.reply(socket, { ok: false, error: 'too-large', message: 'a request is one short line' });
        }
        return;
      }
      handled = true;
      this.handle(socket, buffer.slice(0, at));
    });
  }

  private handle(socket: net.Socket, line: string): void {
    if (line.length > MAX_LINE) return this.reply(socket, { ok: false, error: 'too-large', message: 'a request is one short line' });
    const request = parseClientRequest(line);
    if ('error' in request) return this.reply(socket, { ok: false, error: 'bad-request', message: request.error });
    if (request.op === 'info') return this.reply(socket, { ok: true, protocol: HOST_PROTOCOL, version: this.version, pid: process.pid });
    if (this.pending.size >= MAX_PENDING) return this.reply(socket, { ok: false, error: 'busy', message: 'too many requests in flight' });
    const id = this.nextId++;
    const timer = setTimeout(() => {
      this.pending.delete(id);
      this.reply(socket, { ok: false, error: 'timeout', message: 'Chrome did not answer in time' });
    }, this.timeoutMs);
    socket.once('close', () => {
      // the client went away: nothing to answer
      if (this.pending.delete(id)) clearTimeout(timer);
    });
    this.pending.set(id, { socket, timer });
    try {
      this.opts.send({ id, ...request });
    } catch (e) {
      this.pending.delete(id);
      clearTimeout(timer);
      this.reply(socket, { ok: false, error: 'failed', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Stop listening, remove the socket and fail what is waiting. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.reply(p.socket, { ok: false, error: 'closed', message: 'the bridge is shutting down' });
      this.pending.delete(id);
    }
    this.server?.close();
    if (this.file) fs.rmSync(this.file, { force: true });
    this.file = null;
  }
}
