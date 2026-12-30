import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from './constants.js';
import { confirm } from './ui/prompt.js';
import { canUseScreen, type ScreenInput, type ScreenOutput } from './ui/screen.js';

/**
 * How a run (a pipe, a query, a scratch script) tells whoever watches it what it is doing, and how the
 * watcher steers it. `@pulpfixer/plugin-io`, `plugin-db` and pf itself only see this contract; the
 * full-screen view (`ui/runview.ts`) and the plain line output are two monitors behind it.
 *
 *  - `emit` / `log` report phases, row counters and lines of text;
 *  - `signal` is aborted when the watcher cancels: a run stops at its next batch and fails the normal way,
 *    so outputs roll back exactly as they do for any error;
 *  - `gate()` resolves at once, or waits while the watcher has the run paused;
 *  - `ask` is a yes/no question (the confirmation before writing) that the view shows inline.
 */

export type RunPhase = 'checking' | 'confirming' | 'opening' | 'running' | 'committing' | 'done' | 'failed' | 'cancelled';

/** The phases after which nothing more happens. */
export const FINAL_PHASES: readonly RunPhase[] = ['done', 'failed', 'cancelled'];

export type LogLevel = 'info' | 'dim' | 'warn' | 'error';

export type StepStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled';

/** What a step is: a pipe or query of the package (in this process), a `pf` child, or a shell command. */
export type StepKind = 'pipe' | 'query' | 'pf' | 'shell';

export interface SagaStageInfo {
  id: string;
  label: string;
  steps: { id: string; label: string; kind: StepKind }[];
}

/**
 * `step` on an event is `<stage>/<step>` (`stepKey`): the step it belongs to inside a saga. An event with no
 * `step` is the run's own, exactly as before sagas existed.
 */
export type RunEvent =
  | { type: 'phase'; phase: RunPhase; detail?: string; step?: string }
  /** Progress of one named thing. `rows` is a running total. `total` / `bytesTotal` are known only for some sources. */
  | { type: 'counter'; name: string; role: 'input' | 'output' | 'work'; rows: number; total?: number | null; bytes?: number; bytesTotal?: number | null; step?: string }
  | { type: 'log'; line: string; level?: LogLevel; step?: string }
  /** A short status line under the log. */
  | { type: 'note'; text: string; step?: string }
  /** The shape of a saga, sent once before its first step: the stages in order, each with its steps. */
  | { type: 'saga'; title: string; stages: SagaStageInfo[] }
  /** A step changed state (`detail` is the reason for a failure or a skip). */
  | { type: 'step'; stage: string; step: string; status: StepStatus; detail?: string };

/** The `step` tag of an event: `<stage>/<step>`. */
export const stepKey = (stage: string, step: string): string => `${stage}/${step}`;

/** `[stage, step]` of a tag made by `stepKey`, or null when it is not one. */
export function splitStepKey(key: string | undefined): [string, string] | null {
  if (!key) return null;
  const at = key.indexOf('/');
  return at > 0 && at < key.length - 1 ? [key.slice(0, at), key.slice(at + 1)] : null;
}

export interface RunMonitor {
  /** True when a full-screen view owns the terminal (so nothing else may write to it, or ask on it). */
  readonly screen: boolean;
  /** Aborted when the watcher cancels the run. */
  readonly signal: AbortSignal;
  emit(e: RunEvent): void;
  /** One line of text, as stderr would show it. */
  log(line: string, level?: LogLevel): void;
  /** Resolves at once, or when a pause ends. Never rejects. */
  gate(): Promise<void>;
  /** A yes/no question. Without a terminal the answer is `false` (`flag` names what says yes). */
  ask(question: string, opts?: { flag?: string }): Promise<boolean>;
  /**
   * Text that is the run's result (rows printed by the `stdout` adapter), not progress. The plain monitor writes it
   * to standard output at once; the full-screen view holds it and prints it when the view is left, because the
   * screen owns the terminal until then.
   */
  stdout?(text: string): void;
}

/** Thrown by a run that noticed `signal` was aborted. Treated as a cancel, not a failure. */
export class RunCancelled extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'RunCancelled';
  }
}

/** Throw `RunCancelled` when the monitor's signal is aborted. */
export function throwIfCancelled(monitor: RunMonitor | undefined): void {
  if (monitor?.signal.aborted) throw new RunCancelled();
}

/** What `runSession` hands the body: the monitor to report to and whether this is a dry run. */
export interface RunHandle {
  monitor: RunMonitor;
  dryRun: boolean;
  /** A saga run the watcher restarted from a stage with "Resume from <stage>" (the stage id). Absent for any other run. */
  resumeFrom?: string;
}

export interface SessionOptions<R> {
  /** Shown in the view's header and the saved log's name. */
  title: string;
  dryRun?: boolean;
  /** The body can honor `gate()`. False hides the Pause button (a script cannot be paused). Default true. */
  canPause?: boolean;
  /** "Run again" is offered. Default true. */
  canRerun?: boolean;
  /** The run is a command, not rows in a transaction: cancelling says it stopped, not that it rolled back. */
  isCommand?: boolean;
  /** Skip the full-screen view even on a terminal (`--plain`). */
  plain?: boolean;
  /** The command line, so `--plain` / `--no-ui` anywhere in it count. */
  argv?: readonly string[];
  /** Runs once, and again for each "Run again". Build the single-use pieces (sources) inside. */
  start(run: RunHandle): Promise<R>;
  /** Streams for the view instead of the process's terminal (tests drive the view with fakes). */
  terminal?: { stdin: ScreenInput; stdout: ScreenOutput };
  /** The line the view shows for a failure. Default: the error's message. */
  describeError?(e: unknown): string;
  /** Where the plain monitor writes (default stderr). */
  say?(line: string): void;
}

export interface SessionResult<R> {
  ok: boolean;
  value?: R;
  error?: unknown;
  /** The watcher cancelled the run. */
  cancelled: boolean;
  /** The last run was a dry run. */
  dryRun: boolean;
  /** The full-screen view was used. */
  view: boolean;
  /** Where the log was saved, when the watcher saved it. */
  logFile?: string;
}

const plainStderr = (line: string): void => void process.stderr.write(line + '\n');

/**
 * The monitor for output that goes line by line to stderr: exactly what pf printed before monitors
 * existed. Counters and phases are not shown; there is no pause and no cancel. A saga adds a line per stage
 * (`== stage 2/3 anonymize`) and per step that ends (`-- users done 3.1s`), and a log line from a step of a
 * stage with several steps starts with `[step]`.
 */
export function plainMonitor(say: (line: string) => void = plainStderr, now: () => number = Date.now): RunMonitor {
  const controller = new AbortController();
  let stages: SagaStageInfo[] = [];
  const announced = new Set<string>();
  const started = new Map<string, number>();
  const label = (stage: string, step: string): string => stages.find((s) => s.id === stage)?.steps.find((x) => x.id === step)?.label ?? step;
  const emit = (e: RunEvent): void => {
    if (e.type === 'saga') {
      stages = e.stages;
      announced.clear();
      started.clear();
    } else if (e.type === 'step') {
      const at = stages.findIndex((s) => s.id === e.stage);
      const key = stepKey(e.stage, e.step);
      if (e.status === 'running') {
        started.set(key, now());
        if (at >= 0 && !announced.has(e.stage)) {
          announced.add(e.stage);
          say(`== stage ${at + 1}/${stages.length} ${stages[at]!.label}`);
        }
      } else if (e.status !== 'waiting') {
        const t = started.get(key);
        const took = t === undefined ? '' : ` ${((now() - t) / 1000).toFixed(1)}s`;
        say(`-- ${label(e.stage, e.step)} ${e.status}${took}${e.detail ? `: ${e.detail}` : ''}`);
      }
    } else if (e.type === 'log') {
      const parts = splitStepKey(e.step);
      const many = parts ? (stages.find((s) => s.id === parts[0])?.steps.length ?? 0) > 1 : false;
      say(parts && many ? `[${parts[1]}] ${e.line}` : e.line);
    }
  };
  return {
    screen: false,
    signal: controller.signal,
    emit,
    log: (line, level) => emit({ type: 'log', line, ...(level ? { level } : {}) }),
    gate: () => Promise.resolve(),
    ask: (question, opts) => confirm(question, false, opts?.flag ? { flag: opts.flag } : {}),
    stdout: (text) => void process.stdout.write(text),
  };
}

/** A monitor for one step of a saga (see `stepMonitor`); `cancel` stops just this step, `dispose` lets go of the parent. */
export interface StepMonitor extends RunMonitor {
  cancel(): void;
  dispose(): void;
}

/**
 * The monitor a step of a saga reports to. It tags every event with `<stage>/<step>` (a step's `phase` is the
 * step's own, not the run's), has its own `signal` (aborted when the parent's is, or by `cancel()` for just
 * this step), and sends `gate` and `ask` to the parent. A saga inside a step is flattened to notes, so the view
 * has exactly two levels.
 */
export function stepMonitor(parent: RunMonitor, stage: string, step: string): StepMonitor {
  const key = stepKey(stage, step);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (parent.signal.aborted) controller.abort();
  else parent.signal.addEventListener('abort', onAbort, { once: true });
  const emit = (e: RunEvent): void => {
    if (e.type === 'saga') parent.emit({ type: 'note', text: `${e.title}: ${e.stages.map((s) => s.label).join(' > ')}`, step: key });
    else if (e.type === 'step') parent.emit({ type: 'note', text: `${e.stage}/${e.step} ${e.status}${e.detail ? `: ${e.detail}` : ''}`, step: key });
    else parent.emit({ ...e, step: key });
  };
  return {
    get screen() {
      return parent.screen;
    },
    signal: controller.signal,
    emit,
    log: (line, level) => emit({ type: 'log', line, ...(level ? { level } : {}) }),
    gate: () => parent.gate(),
    ask: (question, opts) => parent.ask(question, opts),
    ...(parent.stdout ? { stdout: (text: string) => parent.stdout?.(text) } : {}),
    cancel: () => controller.abort(),
    dispose: () => parent.signal.removeEventListener('abort', onAbort),
  };
}

/** Whether a session would use the full-screen view. */
export function wantsView(opts: Pick<SessionOptions<unknown>, 'plain' | 'argv'>): boolean {
  return !opts.plain && canUseScreen(process.env, opts.argv ?? []);
}

/**
 * Run `start` under a monitor. On a terminal that is the full-screen view with progress, log and buttons
 * (it stays open at the end so the result can be read, rerun or saved); otherwise it is the plain line
 * output. Never throws: a failure comes back as `{ ok: false, error }` for the caller to report and turn
 * into an exit code (cancelled is 130).
 */
export async function runSession<R>(opts: SessionOptions<R>): Promise<SessionResult<R>> {
  // A parent run (a saga step) asked for events on a pipe: no view, no questions, just the events.
  if (process.env.PF_RUN_EVENTS) {
    const { relayFd, runRelayed } = await import('./run-relay.js');
    const fd = relayFd();
    if (fd !== null) return runRelayed(opts, fd);
  }
  if (wantsView(opts)) {
    const { runInView } = await import('./ui/runview.js');
    return runInView(opts);
  }
  const monitor = plainMonitor(opts.say);
  const dryRun = opts.dryRun === true;
  try {
    const value = await opts.start({ monitor, dryRun });
    return { ok: true, value, cancelled: false, dryRun, view: false };
  } catch (error) {
    return { ok: false, error, cancelled: error instanceof RunCancelled, dryRun, view: false };
  }
}

/** The exit code of a finished session: 0 worked, 130 cancelled, 1 failed. */
export const sessionExit = (r: SessionResult<unknown>): number => (r.ok ? 0 : r.cancelled ? 130 : 1);

// ---- the run log ----

const MAX_LOGS = 50;

/** `<time>-<label>.log` with a label that is safe as a file name. */
export function runLogName(label: string, at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/[:T]/g, '-').replace(/\..*$/, '');
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'run';
  return `${stamp}-${slug}.log`;
}

/**
 * Save the lines the run printed under `~/.pf/io/runs` (folder 0700, file 0600, written to a temp file and
 * renamed) and keep the newest `MAX_LOGS`. They are lines pf already printed: counts, adapter descriptions,
 * errors that never echo a value. Returns the path, or null when the home is not writable.
 */
export function saveRunLog(label: string, lines: readonly string[], at: Date = new Date()): string | null {
  try {
    const dir = path.join(pfHome(), 'io', 'runs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, runLogName(label, at));
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    const old = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
    for (const f of old.slice(0, Math.max(0, old.length - MAX_LOGS))) fs.rmSync(path.join(dir, f), { force: true });
    return file;
  } catch {
    return null;
  }
}