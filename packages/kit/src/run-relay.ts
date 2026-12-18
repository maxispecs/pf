import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import { formatCmd } from './exec.js';
import { CommandFailed, LineSplitter } from './run-command.js';
import {
  RunCancelled,
  type LogLevel,
  type RunEvent,
  type RunMonitor,
  type RunPhase,
  type SagaStageInfo,
  type SessionOptions,
  type SessionResult,
  type StepKind,
  type StepStatus,
} from './run-monitor.js';
import { cleanLogLine } from './ui/logline.js';

/**
 * Progress across a process boundary. A saga can have a `pf` command as a step; that command is a child
 * process, so what its run view would have shown has to travel up to the parent's view.
 *
 *  - The parent starts the child with `PF_RUN_EVENTS=fd:3` and a pipe on file descriptor 3 (`runPfMonitored`).
 *  - The child's `runSession` sees the variable and uses `relayMonitor` instead of the view or the plain output:
 *    each `RunEvent` is one JSON line `{"v":1,"e":<event>}` on fd 3. Nothing else is written there.
 *  - The parent checks every line (`parseRelayLine`: size, known shapes, a cleaned text) before the monitor
 *    sees it, so a child cannot draw over the terminal or grow the parent's memory.
 *
 * The child never asks a question (the parent passes `--yes`) and stops on SIGTERM (so a pipe rolls back),
 * which is what a cancel sends. Plain stdout and stderr of the child go to the step's log.
 */

export const RELAY_ENV = 'PF_RUN_EVENTS';
export const RELAY_VERSION = 1;
/** The longest fd 3 line the parent reads; a longer one is dropped whole. */
export const MAX_RELAY_LINE = 64 * 1024;
const MAX_TEXT = 2000;
const MAX_STAGES = 100;
const MAX_STEPS = 200;

/** The descriptor named by `PF_RUN_EVENTS` (`fd:3`), or null when the variable is absent or not one. */
export function relayFd(env: NodeJS.ProcessEnv = process.env): number | null {
  const m = /^fd:(\d{1,2})$/.exec(env[RELAY_ENV] ?? '');
  const fd = m ? Number(m[1]) : NaN;
  return Number.isInteger(fd) && fd >= 3 ? fd : null;
}

/** A monitor that writes each event as a JSON line through `write`. It asks nothing, cannot pause, and stops through `signal`. */
export function relayMonitor(o: { write(line: string): void; signal: AbortSignal }): RunMonitor {
  let broken = false;
  const emit = (e: RunEvent): void => {
    if (broken) return;
    try {
      o.write(`${JSON.stringify({ v: RELAY_VERSION, e })}\n`);
    } catch {
      // the parent went away (or fd 3 is not what it should be): stop talking, keep running
      broken = true;
    }
  };
  return {
    screen: false,
    signal: o.signal,
    emit,
    log: (line, level) => emit({ type: 'log', line, ...(level ? { level } : {}) }),
    gate: () => Promise.resolve(),
    ask: () => Promise.resolve(false),
    stdout: (text) => void process.stdout.write(text),
  };
}

/** What `runSession` does when `PF_RUN_EVENTS` is set: run the body under a relay monitor that stops on SIGTERM. Never throws. */
export async function runRelayed<R>(opts: SessionOptions<R>, fd: number): Promise<SessionResult<R>> {
  const controller = new AbortController();
  const onTerm = (): void => controller.abort();
  process.once('SIGTERM', onTerm);
  const monitor = relayMonitor({ write: (line) => void fs.writeSync(fd, line), signal: controller.signal });
  const dryRun = opts.dryRun === true;
  try {
    const value = await opts.start({ monitor, dryRun });
    return { ok: true, value, cancelled: false, dryRun, view: false };
  } catch (error) {
    return { ok: false, error, cancelled: error instanceof RunCancelled || controller.signal.aborted, dryRun, view: false };
  } finally {
    process.removeListener('SIGTERM', onTerm);
  }
}

// ---- reading what a child sent ----

const PHASES: readonly RunPhase[] = ['checking', 'confirming', 'opening', 'running', 'committing', 'done', 'failed', 'cancelled'];
const LEVELS: readonly LogLevel[] = ['info', 'dim', 'warn', 'error'];
const STATUSES: readonly StepStatus[] = ['waiting', 'running', 'done', 'failed', 'skipped', 'cancelled'];
const KINDS: readonly StepKind[] = ['pipe', 'query', 'pf', 'shell'];
const ROLES = ['input', 'output', 'work'] as const;

const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown, max = MAX_TEXT): string | null => (typeof x === 'string' ? cleanLogLine(x).slice(0, max) : null);
const count = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
const oneOf = <T extends string>(list: readonly T[], x: unknown): T | null => (typeof x === 'string' && (list as readonly string[]).includes(x) ? (x as T) : null);

function checkStages(x: unknown): SagaStageInfo[] | null {
  if (!Array.isArray(x) || x.length > MAX_STAGES) return null;
  const stages: SagaStageInfo[] = [];
  for (const s of x) {
    if (!isObj(s) || !Array.isArray(s.steps) || s.steps.length > MAX_STEPS) return null;
    const id = text(s.id, 100);
    const label = text(s.label, 200);
    if (!id || !label) return null;
    const steps: SagaStageInfo['steps'] = [];
    for (const t of s.steps) {
      if (!isObj(t)) return null;
      const sid = text(t.id, 100);
      const slabel = text(t.label, 200);
      const kind = oneOf(KINDS, t.kind);
      if (!sid || !slabel || !kind) return null;
      steps.push({ id: sid, label: slabel, kind });
    }
    stages.push({ id, label, steps });
  }
  return stages;
}

/**
 * One fd 3 line as an event, or null when it is not a well-formed one (unknown version or type, a wrong
 * field, too long). The text fields are cleaned like any log line; a `step` tag from the child is dropped,
 * because only the parent's `stepMonitor` says where an event belongs.
 */
export function parseRelayLine(line: string): RunEvent | null {
  if (line.length > MAX_RELAY_LINE) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(doc) || doc.v !== RELAY_VERSION || !isObj(doc.e)) return null;
  const e = doc.e;
  switch (e.type) {
    case 'phase': {
      const phase = oneOf(PHASES, e.phase);
      if (!phase) return null;
      const detail = e.detail === undefined ? null : text(e.detail);
      return { type: 'phase', phase, ...(detail ? { detail } : {}) };
    }
    case 'counter': {
      const name = text(e.name, 200);
      const role = oneOf(ROLES, e.role);
      const rows = count(e.rows);
      if (!name || !role || rows === null) return null;
      const total = e.total === null ? null : e.total === undefined ? undefined : count(e.total);
      const bytesTotal = e.bytesTotal === null ? null : e.bytesTotal === undefined ? undefined : count(e.bytesTotal);
      const bytes = e.bytes === undefined ? undefined : count(e.bytes);
      if (total === null && e.total !== null) return null;
      if (bytesTotal === null && e.bytesTotal !== null) return null;
      if (bytes === null) return null;
      return { type: 'counter', name, role, rows, ...(total !== undefined ? { total } : {}), ...(bytes !== undefined ? { bytes } : {}), ...(bytesTotal !== undefined ? { bytesTotal } : {}) };
    }
    case 'log': {
      const line = text(e.line);
      if (line === null) return null;
      const level = e.level === undefined ? null : oneOf(LEVELS, e.level);
      if (e.level !== undefined && !level) return null;
      return { type: 'log', line, ...(level ? { level } : {}) };
    }
    case 'note': {
      const t = text(e.text);
      return t === null ? null : { type: 'note', text: t };
    }
    case 'saga': {
      const title = text(e.title, 200);
      const stages = checkStages(e.stages);
      return title && stages ? { type: 'saga', title, stages } : null;
    }
    case 'step': {
      const stage = text(e.stage, 100);
      const step = text(e.step, 100);
      const status = oneOf(STATUSES, e.status);
      const detail = e.detail === undefined ? null : text(e.detail);
      return stage && step && status ? { type: 'step', stage, step, status, ...(detail ? { detail } : {}) } : null;
    }
  }
  return null;
}

/** Reads fd 3 as lines of at most `MAX_RELAY_LINE`: a longer line is dropped whole, never held in memory. */
export class RelayReader {
  private rest = '';
  private skipping = false;
  private decoder = new TextDecoder('utf-8');
  /** Lines that were dropped (too long) or did not parse. */
  dropped = 0;

  constructor(private readonly onEvent: (e: RunEvent) => void) {}

  push(chunk: Uint8Array | string): void {
    const textChunk = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    const parts = textChunk.split('\n');
    for (let n = 0; n < parts.length; n++) {
      const part = parts[n]!;
      const last = n === parts.length - 1;
      if (this.skipping) {
        if (!last) this.skipping = false;
        continue;
      }
      this.rest += part;
      if (this.rest.length > MAX_RELAY_LINE) {
        this.rest = '';
        this.dropped++;
        this.skipping = last; // the rest of this line is still to come
        continue;
      }
      if (!last) this.line();
    }
  }

  end(): void {
    this.rest += this.decoder.decode();
    if (this.rest && !this.skipping) this.line();
    this.rest = '';
  }

  private line(): void {
    const raw = this.rest;
    this.rest = '';
    if (!raw.trim()) return;
    const e = parseRelayLine(raw);
    if (e) this.onEvent(e);
    else this.dropped++;
  }
}

// ---- starting a child pf ----

/** The `pf` that is running, as an argv prefix: the same node, flags and entry file. */
export function selfPfArgv(): string[] {
  return [process.execPath, ...process.execArgv, process.argv[1] ?? ''];
}

export interface PfMonitoredOptions {
  monitor: RunMonitor;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Also append the child's stdout and stderr lines here (created 0600). */
  logFile?: string;
  /** The argv that starts pf (default: this pf). Tests use a script. */
  pf?: readonly string[];
  /** How long the child gets after SIGTERM before SIGKILL. Default 3 s. */
  killAfterMs?: number;
}

/**
 * Run `pf <argv...>` as a child and report it to `monitor`: its run events (phase, counters, log) as the
 * monitor's own, its plain output as log lines, no shell, standard input closed, a process group of its own.
 * A cancel sends SIGTERM to the group and SIGKILL after `killAfterMs`, then fails with `RunCancelled`; a
 * non-zero exit fails with `CommandFailed`. Colors and the full-screen view are off in the child.
 */
export function runPfMonitored(argv: readonly string[], opts: PfMonitoredOptions): Promise<void> {
  const { monitor } = opts;
  return new Promise((resolve, reject) => {
    if (monitor.signal.aborted) return reject(new RunCancelled());
    const prefix = [...(opts.pf ?? selfPfArgv())];
    const full = [...prefix, ...argv];
    const detached = process.platform !== 'win32';
    monitor.log(`$ ${formatCmd({ argv: ['pf', ...argv] })}`, 'dim');
    const child = spawn(full[0]!, full.slice(1), {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env: { ...(opts.env ?? process.env), [RELAY_ENV]: 'fd:3', NO_COLOR: '1', PF_UI: 'plain' },
      detached,
    });
    const logOut = opts.logFile ? fs.createWriteStream(opts.logFile, { flags: 'a', mode: 0o600 }) : null;
    logOut?.on('error', () => undefined);

    const out = new LineSplitter();
    const errs = new LineSplitter();
    const take = (list: string[]): void => {
      for (const line of list) {
        monitor.log(line);
        logOut?.write(`${cleanLogLine(line)}\n`);
      }
    };
    child.stdout!.on('data', (c: Buffer) => take(out.push(c)));
    child.stderr!.on('data', (c: Buffer) => take(errs.push(c)));
    const reader = new RelayReader((e) => monitor.emit(e));
    (child.stdio[3] as Readable).on('data', (c: Buffer) => reader.push(c));
    (child.stdio[3] as Readable).on('error', () => undefined);

    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        if (detached && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // already gone
      }
    };
    const onAbort = (): void => {
      monitor.log('stopping the command (SIGTERM)', 'warn');
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        monitor.log('it did not stop: SIGKILL', 'warn');
        signalGroup('SIGKILL');
      }, opts.killAfterMs ?? 3000);
    };
    monitor.signal.addEventListener('abort', onAbort, { once: true });

    const finish = (done: () => void): void => {
      if (killTimer) clearTimeout(killTimer);
      monitor.signal.removeEventListener('abort', onAbort);
      logOut?.end();
      done();
    };
    child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new CommandFailed(e.code === 'ENOENT' ? `${full[0]} not found` : e.message, e.code === 'ENOENT' ? 127 : 1))));
    child.on('close', (code, signal) => {
      take([...out.end(), ...errs.end()]);
      reader.end();
      if (reader.dropped) monitor.log(`${reader.dropped} progress line${reader.dropped === 1 ? '' : 's'} from the command could not be read`, 'dim');
      finish(() => {
        if (monitor.signal.aborted) return reject(new RunCancelled());
        const status = code ?? (signal ? 130 : 1);
        if (status === 0) return resolve();
        reject(new CommandFailed(signal ? `pf ${argv.slice(0, 3).join(' ')} was stopped by ${signal}` : `pf ${argv.slice(0, 3).join(' ')} exited with code ${status}`, status));
      });
    });
  });
}
