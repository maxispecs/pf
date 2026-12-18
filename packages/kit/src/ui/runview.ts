import {
  FINAL_PHASES,
  RunCancelled,
  saveRunLog,
  type LogLevel,
  type RunEvent,
  type RunMonitor,
  type RunPhase,
  type SessionOptions,
  type SessionResult,
  type StepKind,
  type StepStatus,
  splitStepKey,
  stepKey,
} from '../run-monitor.js';
import { cleanLogLine } from './logline.js';
import { err, palette, stripAnsi, type Palette } from './palette.js';
import { buttonAt, openScreen, placeButtons, type Button, type InputEvent, type Screen } from './screen.js';

/**
 * The full-screen run view: a progress bar for every input and output, the live log, and buttons to
 * pause, cancel, run again and save the log. `RunModel` and `renderRun` are pure (tested without a
 * terminal); `runInView` joins them to a real screen and a `RunMonitor`.
 */

export const MAX_LOG_LINES = 5000;
const MAX_HELD = 5 * 1024 * 1024;

export type ButtonId = 'pause' | 'resume' | 'cancel' | 'log' | 'steps' | 'from' | 'yes' | 'no' | 'again' | 'dry' | 'real' | 'save' | 'quit';

export interface CounterState {
  name: string;
  role: 'input' | 'output' | 'work';
  rows: number;
  total: number | null;
  bytes: number | null;
  bytesTotal: number | null;
}

export interface LogLine {
  text: string;
  level: LogLevel;
  /** `<stage>/<step>` when a step of a saga wrote it. */
  step?: string;
}

export interface StepModel {
  id: string;
  label: string;
  kind: StepKind;
  status: StepStatus;
  /** Why it failed or was skipped. */
  detail: string;
  /** The step's own phase (`running`, `committing`...), when it reports one. */
  phase: RunPhase | null;
  startedAt: number | null;
  endedAt: number | null;
  counters: CounterState[];
  note: string;
}

export interface StageModel {
  id: string;
  label: string;
  steps: StepModel[];
}

/** The shape and state of a saga: stages in order, each with its steps, and what the log shows. */
export interface SagaModel {
  title: string;
  stages: StageModel[];
  /** `all` shows every step's lines; `step` only the focused step's. */
  filter: 'all' | 'step';
  /** The step the user picked with the arrow keys (`<stage>/<step>`); null follows the running one. */
  focus: string | null;
}

export interface RunModel {
  title: string;
  dryRun: boolean;
  phase: RunPhase;
  detail: string;
  startedAt: number;
  endedAt: number | null;
  pausedAt: number | null;
  pausedMs: number;
  counters: CounterState[];
  log: LogLine[];
  /** Lines scrolled up from the bottom; 0 follows the newest. */
  logScroll: number;
  logMode: 'split' | 'full';
  /** A short line under the log (from the run). */
  note: string;
  /** A line the viewer's own actions leave ("log saved to ...", "error: ..."). */
  status: string;
  /** The yes/no question being asked, if any. */
  question: string | null;
  cancelling: boolean;
  canPause: boolean;
  canRerun: boolean;
  /** Launched from the `pf io` browser: the last button says so. */
  backToBrowser: boolean;
  /** Set once the run reports a saga (stages and steps); null for a pipe, a query or a script. */
  saga: SagaModel | null;
}

export function newModel(opts: { title: string; dryRun?: boolean; canPause?: boolean; canRerun?: boolean; backToBrowser?: boolean }, now: number): RunModel {
  return {
    title: opts.title,
    dryRun: opts.dryRun === true,
    phase: 'checking',
    detail: '',
    startedAt: now,
    endedAt: null,
    pausedAt: null,
    pausedMs: 0,
    counters: [],
    log: [],
    logScroll: 0,
    logMode: 'split',
    note: '',
    status: '',
    question: null,
    cancelling: false,
    canPause: opts.canPause !== false,
    canRerun: opts.canRerun !== false,
    backToBrowser: opts.backToBrowser === true,
    saga: null,
  };
}

/** Start the model over for another run; the log stays, with a line that separates the runs. */
export function resetModel(m: RunModel, dryRun: boolean, now: number, marker?: string): void {
  m.dryRun = dryRun;
  m.phase = 'checking';
  m.detail = '';
  m.startedAt = now;
  m.endedAt = null;
  m.pausedAt = null;
  m.pausedMs = 0;
  m.counters = [];
  m.note = '';
  m.status = '';
  m.question = null;
  m.cancelling = false;
  m.saga = null;
  if (m.log.length) pushLog(m, marker ?? `--- ${dryRun ? 'dry run' : 'run'} again ---`, 'dim');
}

export { cleanLogLine };

function pushLog(m: RunModel, text: string, level: LogLevel, step?: string): void {
  // A multi-line text is several lines.
  for (const raw of String(text).split('\n')) {
    m.log.push({ text: cleanLogLine(raw), level, ...(step ? { step } : {}) });
    // A scrolled-up view stays where it is while lines arrive.
    if (m.logScroll > 0) m.logScroll++;
  }
  if (m.log.length > MAX_LOG_LINES) {
    const drop = m.log.length - MAX_LOG_LINES;
    m.log.splice(0, drop);
    m.logScroll = Math.min(m.logScroll, m.log.length);
  }
}

export function findStep(m: RunModel, key: string | undefined): { stage: StageModel; step: StepModel; stageIndex: number } | null {
  const parts = splitStepKey(key);
  if (!parts || !m.saga) return null;
  const stageIndex = m.saga.stages.findIndex((x) => x.id === parts[0]);
  const stage = m.saga.stages[stageIndex];
  const step = stage?.steps.find((x) => x.id === parts[1]);
  return stage && step ? { stage, step, stageIndex } : null;
}

const STEP_FINAL: readonly StepStatus[] = ['done', 'failed', 'skipped', 'cancelled'];

function foldCounter(list: CounterState[], e: Extract<RunEvent, { type: 'counter' }>): void {
  const next: CounterState = {
    name: e.name,
    role: e.role,
    rows: e.rows,
    total: e.total ?? null,
    bytes: e.bytes ?? null,
    bytesTotal: e.bytesTotal ?? null,
  };
  const at = list.findIndex((c) => c.name === e.name && c.role === e.role);
  if (at === -1) list.push(next);
  else list[at] = next;
}

/** Fold one event into the model. */
export function applyEvent(m: RunModel, e: RunEvent, now: number): void {
  switch (e.type) {
    case 'saga':
      m.saga = {
        title: e.title,
        filter: m.saga?.filter ?? 'all',
        focus: null,
        stages: e.stages.map((st) => ({
          id: st.id,
          label: st.label,
          steps: st.steps.map((sp) => ({ id: sp.id, label: sp.label, kind: sp.kind, status: 'waiting' as StepStatus, detail: '', phase: null, startedAt: null, endedAt: null, counters: [], note: '' })),
        })),
      };
      break;
    case 'step': {
      const hit = findStep(m, stepKey(e.stage, e.step));
      if (!hit) break;
      const { step, stage, stageIndex } = hit;
      if (e.status === 'running' && step.status !== 'running') {
        // the first step of a stage that starts opens the stage in the log
        if (!stage.steps.some((x) => x.startedAt !== null)) pushLog(m, `== stage ${stageIndex + 1}/${m.saga!.stages.length} ${stage.label}`, 'dim');
        step.startedAt = now;
        step.endedAt = null;
      }
      step.status = e.status;
      step.detail = e.detail ?? '';
      if (STEP_FINAL.includes(e.status)) {
        if (step.startedAt !== null) step.endedAt = now;
        const took = step.startedAt !== null ? ` ${fmtDuration(now - step.startedAt)}` : '';
        if (e.status !== 'skipped' || step.detail) pushLog(m, `-- ${step.label} ${e.status}${took}${e.detail ? `: ${e.detail}` : ''}`, e.status === 'failed' ? 'error' : 'dim', stepKey(stage.id, step.id));
      }
      break;
    }
    case 'phase': {
      const hit = findStep(m, e.step);
      if (e.step) {
        // a step's own phase never moves the run's
        if (hit) hit.step.phase = e.phase;
        break;
      }
      m.phase = e.phase;
      m.detail = e.detail ?? '';
      if (FINAL_PHASES.includes(e.phase)) {
        m.endedAt = now;
        if (m.pausedAt !== null) {
          m.pausedMs += now - m.pausedAt;
          m.pausedAt = null;
        }
      } else m.endedAt = null;
      if (e.phase !== 'confirming') m.question = null;
      break;
    }
    case 'counter': {
      const hit = findStep(m, e.step);
      if (e.step) {
        if (hit) foldCounter(hit.step.counters, e);
        break;
      }
      foldCounter(m.counters, e);
      break;
    }
    case 'log':
      pushLog(m, e.line, e.level ?? 'info', findStep(m, e.step) ? e.step : undefined);
      break;
    case 'note': {
      const hit = findStep(m, e.step);
      const text = cleanLogLine(e.text);
      if (hit) {
        hit.step.note = text;
        m.note = `${hit.step.label}: ${text}`;
      } else m.note = text;
      break;
    }
  }
}

export const isFinal = (m: RunModel): boolean => FINAL_PHASES.includes(m.phase);

/** Time the run actually ran: without the time spent paused. */
export function elapsedMs(m: RunModel, now: number): number {
  const end = m.endedAt ?? now;
  const paused = m.pausedMs + (m.pausedAt !== null && m.endedAt === null ? now - m.pausedAt : 0);
  return Math.max(0, end - m.startedAt - paused);
}

// ---- the saga: which stage is current, which step the log follows ----

export type StageState = 'waiting' | 'running' | 'done' | 'failed' | 'cancelled' | 'skipped';

export function stageState(st: StageModel): StageState {
  const s = st.steps.map((x) => x.status);
  if (s.includes('failed')) return 'failed';
  if (s.includes('running')) return 'running';
  if (s.includes('cancelled')) return 'cancelled';
  if (s.every((x) => x === 'skipped')) return 'skipped';
  if (s.every((x) => x === 'done' || x === 'skipped')) return 'done';
  return s.includes('done') ? 'running' : 'waiting';
}

/** The stage to expand: the one running, else the one that failed or was cancelled, else the next waiting one, else the last. */
export function currentStage(saga: SagaModel): { stage: StageModel; index: number } {
  const states = saga.stages.map(stageState);
  for (const want of [['running'], ['failed', 'cancelled'], ['waiting']] as StageState[][]) {
    const at = states.findIndex((x) => want.includes(x));
    if (at >= 0) return { stage: saga.stages[at]!, index: at };
  }
  const at = saga.stages.length - 1;
  return { stage: saga.stages[at]!, index: at };
}

const allSteps = (saga: SagaModel): { key: string; stage: StageModel; step: StepModel }[] =>
  saga.stages.flatMap((stage) => stage.steps.map((step) => ({ key: stepKey(stage.id, step.id), stage, step })));

/** The step the log and the highlight follow: the one picked, else the first running, else the last that started. */
export function focusedStep(m: RunModel): string | null {
  const saga = m.saga;
  if (!saga) return null;
  const all = allSteps(saga);
  if (saga.focus && all.some((x) => x.key === saga.focus)) return saga.focus;
  const running = all.find((x) => x.step.status === 'running');
  if (running) return running.key;
  const started = all.filter((x) => x.step.startedAt !== null);
  return (started.at(-1) ?? all[0])?.key ?? null;
}

/** Move the picked step `by` steps (the arrow keys), wrapping nowhere. */
export function moveFocus(m: RunModel, by: number): void {
  const saga = m.saga;
  if (!saga) return;
  const all = allSteps(saga);
  const at = all.findIndex((x) => x.key === focusedStep(m));
  const next = all[Math.max(0, Math.min(all.length - 1, (at < 0 ? 0 : at) + by))];
  if (next) saga.focus = next.key;
}

/** The stage a resume starts from: the first one that failed or was cancelled. */
export function resumeStage(m: RunModel): StageModel | null {
  if (!m.saga || !isFinal(m) || m.phase === 'done') return null;
  // a step still marked running when the run is over was cut off
  return m.saga.stages.find((st) => st.steps.some((x) => x.status === 'failed' || x.status === 'cancelled' || x.status === 'running')) ?? null;
}

/** The lines the log pane shows: all of them, or with a saga in `step` mode the focused step's (and the run's own warnings). */
export function visibleLog(m: RunModel): LogLine[] {
  if (!m.saga || m.saga.filter === 'all') return m.log;
  const key = focusedStep(m);
  return m.log.filter((l) => l.step === key || (!l.step && (l.level === 'error' || l.level === 'warn')));
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s);

/** `stage › step` for a log line that a step wrote, as plain text. */
export function stepPrefix(m: RunModel, key: string | undefined): string {
  const hit = findStep(m, key);
  return hit ? `${clip(hit.stage.label, 16)} › ${clip(hit.step.label, 20)}` : '';
}

// ---- formatting ----

export const fmtCount = (n: number): string => Math.round(n).toLocaleString('en-US');

export function fmtDuration(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(mm)}:${two(ss)}` : `${mm}:${two(ss)}`;
}

export function fmtBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, n);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 ? Math.round(v) : v.toFixed(v >= 100 ? 0 : 1)} ${units[u]}`;
}

/** How far along a counter is, 0..1, or null when nothing says. */
export function fractionOf(c: CounterState): number | null {
  const f = c.total && c.total > 0 ? c.rows / c.total : c.bytesTotal && c.bytesTotal > 0 && c.bytes !== null ? c.bytes / c.bytesTotal : null;
  return f === null ? null : Math.min(1, Math.max(0, f));
}

/** A bar `width` wide: filled for a known fraction, a moving block when unknown, solid when finished. */
export function bar(fraction: number | null, width: number, frame: number, state: 'run' | 'done' | 'frozen', c: Palette): string {
  const w = Math.max(3, width);
  if (fraction !== null) {
    const filled = Math.round(fraction * w);
    return c.cyan('█'.repeat(filled)) + c.dim('░'.repeat(w - filled));
  }
  if (state === 'done') return c.green('█'.repeat(w));
  if (state === 'frozen') return c.dim('░'.repeat(w));
  const len = Math.max(3, Math.floor(w / 5));
  const range = w - len;
  const p = frame % (2 * range);
  const pos = p <= range ? p : 2 * range - p;
  return c.dim('░'.repeat(pos)) + c.cyan('█'.repeat(len)) + c.dim('░'.repeat(w - len - pos));
}

const PHASE_TEXT: Record<RunPhase, string> = {
  checking: 'checking',
  confirming: 'waiting for your answer',
  opening: 'opening inputs and outputs',
  running: 'running',
  committing: 'committing',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};

function phaseMark(m: RunModel, c: Palette): string {
  if (m.pausedAt !== null) return c.yellow('‖');
  switch (m.phase) {
    case 'done':
      return c.green('✔');
    case 'failed':
      return c.red('✖');
    case 'cancelled':
      return c.yellow('■');
    case 'confirming':
      return c.boldBrand('?');
    default:
      return c.cyan('●');
  }
}

// ---- buttons ----

const LABELS: Record<Exclude<ButtonId, 'log' | 'steps' | 'from' | 'quit'>, string> = {
  pause: '[ Pause ]',
  resume: '[ Resume ]',
  cancel: '[ Cancel ]',
  yes: '[ Yes, run it ]',
  no: '[ No ]',
  again: '[ Run again ]',
  dry: '[ Run as dry run ]',
  real: '[ Run for real ]',
  save: '[ Save log ]',
};

export function labelOf(id: ButtonId, m: RunModel): string {
  if (id === 'log') return `[ Log: ${m.logMode} ]`;
  if (id === 'steps') {
    const hit = m.saga?.filter === 'step' ? findStep(m, focusedStep(m) ?? undefined) : null;
    return `[ Steps: ${hit ? clip(hit.step.label, 18) : 'all'} ]`;
  }
  if (id === 'from') return `[ Resume from ${clip(resumeStage(m)?.label ?? 'here', 18)} ]`;
  if (id === 'quit') return m.backToBrowser ? '[ Back to browser ]' : '[ Quit ]';
  return LABELS[id];
}

/** The buttons the current state offers, in order. */
export function availableButtons(m: RunModel): ButtonId[] {
  if (m.question !== null) return ['yes', 'no'];
  if (!isFinal(m)) {
    const out: ButtonId[] = [];
    if (m.canPause && !m.cancelling) out.push(m.pausedAt !== null ? 'resume' : 'pause');
    if (!m.cancelling) out.push('cancel');
    out.push('log');
    if (m.saga) out.push('steps');
    return out;
  }
  const out: ButtonId[] = [];
  if (m.canRerun && resumeStage(m)) out.push('from');
  if (m.canRerun) out.push('again', m.dryRun ? 'real' : 'dry');
  out.push('log');
  if (m.saga) out.push('steps');
  out.push('save', 'quit');
  return out;
}

const KEY_HINTS = (m: RunModel): string => {
  if (m.question !== null) return 'y yes · n no';
  const steps = m.saga ? 't steps · ←→ pick · ' : '';
  if (!isFinal(m)) return `${m.canPause ? 'p pause · ' : ''}c cancel · l log · ${steps}wheel / PgUp scroll`;
  return `${m.canRerun ? `${resumeStage(m) ? 'u resume · ' : ''}r again · d ${m.dryRun ? 'real' : 'dry run'} · ` : ''}s save · l log · ${steps}q quit`;
};

// ---- rendering ----

export interface RenderOptions {
  now: number;
  hover?: ButtonId | null;
  c: Palette;
}

/** The label of what the counter is: reads, writes (or would write), or work. */
function roleLabel(c: CounterState, dryRun: boolean): string {
  return c.role === 'input' ? 'reads' : c.role === 'output' ? (dryRun ? 'would write' : 'writes') : 'work';
}

interface CounterClock {
  /** Seconds the thing has been running. */
  secs: number;
  final: boolean;
  state: 'run' | 'done' | 'frozen';
}

function counterLine(ctr: CounterState, clock: CounterClock, dryRun: boolean, width: { label: number; name: number }, cols: number, o: RenderOptions, indent = 2): string {
  const { c, now } = o;
  const f = fractionOf(ctr);
  const { secs, final, state } = clock;
  const label = roleLabel(ctr, dryRun).padEnd(width.label);
  const name = ctr.name.padEnd(width.name);
  const stats: string[] = [];
  if (f !== null) stats.push(`${Math.round(f * 100)}%`);
  if (ctr.total && ctr.total > 0) stats.push(`${fmtCount(ctr.rows)} / ${fmtCount(ctr.total)} rows`);
  else if (ctr.bytes !== null && ctr.bytesTotal) stats.push(`${fmtBytes(ctr.bytes)} / ${fmtBytes(ctr.bytesTotal)}, ${fmtCount(ctr.rows)} rows`);
  else stats.push(`${fmtCount(ctr.rows)} rows`);
  const rate = secs >= 1 && ctr.rows > 0 ? ctr.rows / secs : 0;
  if (rate > 0) stats.push(`${fmtCount(rate)} rows/s`);
  if (!final && f !== null && f > 0 && f < 1 && secs >= 1) stats.push(`ETA ${fmtDuration((secs * (1 - f)) / f * 1000)}`);
  const fixed = indent + label.length + 1 + name.length + 1 + 2 + stripAnsi(stats.join('  ')).length + 2;
  const barWidth = Math.max(8, Math.min(40, cols - 1 - fixed));
  return `${' '.repeat(indent)}${c.dim(label)} ${c.bold(name)} ${bar(f, barWidth, Math.floor(now / 120), state, c)}  ${stats.join('  ')}`;
}

function runClock(m: RunModel, now: number): CounterClock {
  const final = isFinal(m);
  return { secs: elapsedMs(m, now) / 1000, final, state: m.phase === 'done' ? 'done' : final || m.pausedAt !== null ? 'frozen' : 'run' };
}

/** How long a step has been going (or went), the clock stopping while the run is paused. */
function stepElapsed(m: RunModel, st: StepModel, now: number): number {
  if (st.startedAt === null) return 0;
  const to = st.endedAt ?? m.pausedAt ?? m.endedAt ?? now;
  return Math.max(0, to - st.startedAt);
}

function stepClock(m: RunModel, st: StepModel, now: number): CounterClock {
  const final = STEP_FINAL.includes(st.status);
  return { secs: stepElapsed(m, st, now) / 1000, final, state: st.status === 'done' ? 'done' : final || m.pausedAt !== null || isFinal(m) ? 'frozen' : 'run' };
}

const STATUS_TEXT: Record<StepStatus, string> = { waiting: 'waiting', running: 'running', done: 'done', failed: 'failed', skipped: 'skipped', cancelled: 'cancelled' };

function statusMark(status: StepStatus | StageState, paused: boolean, c: Palette): string {
  switch (status) {
    case 'done':
      return c.green('✔');
    case 'failed':
      return c.red('✖');
    case 'cancelled':
      return c.yellow('■');
    case 'skipped':
      return c.dim('–');
    case 'running':
      return paused ? c.yellow('‖') : c.cyan('●');
    default:
      return c.dim('○');
  }
}

const counterSummary = (list: CounterState[], dryRun: boolean): string => list.map((x) => `${roleLabel(x, dryRun)} ${x.name} ${fmtCount(x.rows)}`).join(' · ');

/**
 * The saga part of the screen, `level` 0 to 2 by how much room there is: 0 expands the current stage with the
 * bars of every running (and the focused, failed) step; 1 gives each step one line with its counts; 2 keeps the
 * current stage's steps only. The result is cut to `room` lines.
 */
export function renderSaga(m: RunModel, cols: number, room: number, o: RenderOptions): string[] {
  const saga = m.saga!;
  const { c, now } = o;
  const paused = m.pausedAt !== null;
  const cur = currentStage(saga);
  const focus = focusedStep(m);
  const build = (level: 0 | 1 | 2): string[] => {
    const out: string[] = [];
    saga.stages.forEach((st, n) => {
      const state = stageState(st);
      const isCur = st === cur.stage;
      if (level === 2 && !isCur) return;
      const times = st.steps.filter((x) => x.startedAt !== null);
      const took = times.length ? Math.max(...times.map((x) => (x.endedAt ?? (paused ? (m.pausedAt as number) : now)))) - Math.min(...times.map((x) => x.startedAt!)) : 0;
      const doneN = st.steps.filter((x) => x.status === 'done').length;
      const tail = state === 'waiting' || state === 'skipped' ? state : state === 'running' ? `${doneN}/${st.steps.length} steps` : `${state}  ${st.steps.length} step${st.steps.length === 1 ? '' : 's'}`;
      out.push(`  ${statusMark(state, paused, c)} ${isCur ? c.bold(`${n + 1} ${st.label}`) : `${n + 1} ${st.label}`}  ${c.dim(tail)}${times.length ? c.dim(`  ${fmtDuration(took)}`) : ''}`);
      if (!isCur) return;
      const nameW = Math.min(24, Math.max(...st.steps.map((x) => x.label.length)));
      for (const sp of st.steps) {
        const key = stepKey(st.id, sp.id);
        const mark = statusMark(sp.status, paused, c);
        const picked = key === focus;
        const label = clip(sp.label, 24).padEnd(nameW);
        const time = sp.startedAt !== null ? `  ${fmtDuration(stepElapsed(m, sp, now))}` : '';
        const why = sp.detail ? `  ${clip(sp.detail, Math.max(10, cols - 40))}` : sp.status === 'running' && sp.phase && sp.phase !== 'running' ? `  ${PHASE_TEXT[sp.phase]}` : '';
        const counts = level >= 1 && sp.counters.length ? `  ${counterSummary(sp.counters, m.dryRun)}` : '';
        const text = `    ${mark} ${picked ? c.bold(label) : label}  ${c.dim(STATUS_TEXT[sp.status])}${c.dim(time)}${sp.status === 'failed' ? c.red(why) : c.dim(why)}${c.dim(counts)}`;
        out.push(picked && saga.filter === 'step' ? c.inverse(text) : text);
        if (level === 0 && sp.counters.length && (sp.status === 'running' || picked || sp.status === 'failed')) {
          const label = Math.max(...sp.counters.map((x) => roleLabel(x, m.dryRun).length));
          const name = Math.max(...sp.counters.map((x) => x.name.length));
          for (const ctr of sp.counters.slice(0, 4)) out.push(counterLine(ctr, stepClock(m, sp, now), m.dryRun, { label, name }, cols, o, 8));
        } else if (level === 0 && sp.counters.length && sp.status === 'done') {
          out.push(`        ${c.dim(counterSummary(sp.counters, m.dryRun))}`);
        }
      }
    });
    return out;
  };
  let lines = build(0);
  if (lines.length > room) lines = build(1);
  if (lines.length > room) lines = build(2);
  if (lines.length > room) lines = [...lines.slice(0, Math.max(1, room - 1)), c.dim(`  … ${lines.length - Math.max(1, room - 1)} more lines`)].slice(0, room);
  return lines;
}

function summaryLine(m: RunModel, c: Palette): string {
  if (!m.counters.length) return `  ${c.dim('no rows yet')}`;
  return `  ${m.counters.map((x) => `${c.dim(roleLabel(x, m.dryRun))} ${x.name} ${fmtCount(x.rows)}`).join(c.dim(' · '))}`;
}

const levelPaint = (level: LogLevel, text: string, c: Palette): string =>
  level === 'error' ? c.red(text) : level === 'warn' ? c.yellow(text) : level === 'dim' ? c.dim(text) : text;

/**
 * Draw the view as lines, plus the hit-box of every button (1-based screen coordinates, the row is the
 * line's position). Every line is one screen row: the log pane is padded so the buttons stay put.
 */
export function renderRun(m: RunModel, size: { cols: number; rows: number }, o: RenderOptions): { lines: string[]; buttons: Button<ButtonId>[] } {
  const { c, now } = o;
  const lines: string[] = [];
  const secs = elapsedMs(m, now);

  lines.push(`${c.boldBrand('pf')} ${c.bold(m.title)}${m.dryRun ? c.yellow('  dry run') : ''}`);
  const phase = m.pausedAt !== null && !isFinal(m) ? 'paused' : m.cancelling && !isFinal(m) ? 'cancelling' : PHASE_TEXT[m.phase];
  const where = m.saga ? (() => {
    const cur = currentStage(m.saga);
    return c.bold(`  stage ${cur.index + 1} of ${m.saga.stages.length}: ${cur.stage.label}`);
  })() : '';
  lines.push(`${phaseMark(m, c)} ${phase}${where}${m.detail ? c.dim(`  ${m.detail}`) : ''}  ${c.dim(fmtDuration(secs))}`);
  lines.push('');

  const fixedRows = 7; // header 2 + blank + blank + log header + status + buttons
  if (m.saga && m.logMode === 'split') {
    // the stages, the current one open, and what its steps are doing; at least 3 rows are left for the log
    const room = Math.max(1, size.rows - fixedRows - 3);
    lines.push(...renderSaga(m, size.cols, room, o));
  } else if (m.saga) {
    const cur = currentStage(m.saga);
    const running = cur.stage.steps.filter((x) => x.status === 'running').map((x) => x.label);
    lines.push(`  ${c.dim(`${m.saga.title}: ${cur.stage.label}${running.length ? ` · ${running.join(', ')}` : ''}`)}`);
  } else {
    const showCounters = m.logMode === 'split' && m.counters.length > 0 && size.rows - (fixedRows + m.counters.length) >= 3;
    if (showCounters) {
      const label = Math.max(...m.counters.map((x) => roleLabel(x, m.dryRun).length));
      const name = Math.max(...m.counters.map((x) => x.name.length));
      for (const ctr of m.counters) lines.push(counterLine(ctr, runClock(m, now), m.dryRun, { label, name }, size.cols, o));
    } else lines.push(summaryLine(m, c));
  }
  lines.push('');

  const shown = visibleLog(m);
  const bodyH = Math.max(1, size.rows - (lines.length + 3));
  const scroll = Math.min(m.logScroll, Math.max(0, shown.length - bodyH));
  const end = shown.length - scroll;
  const slice = shown.slice(Math.max(0, end - bodyH), end);
  const only = m.saga?.filter === 'step' ? findStep(m, focusedStep(m) ?? undefined) : null;
  lines.push(c.dim(`── log${only ? ` of ${only.step.label}` : ''} · ${fmtCount(shown.length)} line${shown.length === 1 ? '' : 's'}${scroll > 0 ? ` · ${fmtCount(scroll)} below, End follows` : ''} ──`));
  for (const l of slice) {
    // a `-- step done` marker already names its step
    const prefix = l.step && !only && !l.text.startsWith('-- ') ? stepPrefix(m, l.step) : '';
    lines.push(`  ${prefix ? `${c.dim(`${prefix} `)}` : ''}${levelPaint(l.level, l.text, c)}`);
  }
  for (let i = slice.length; i < bodyH; i++) lines.push('');

  const status = m.question !== null ? `${c.boldBrand('?')} ${c.bold(m.question)}` : m.status || m.note;
  lines.push(status);

  const ids = availableButtons(m);
  const placed = placeButtons(
    lines.length + 1,
    ids.map((id) => ({
      id,
      label: labelOf(id, m),
      paint: (s: string) => (o.hover === id ? c.inverse(c.bold(s)) : id === 'cancel' || id === 'no' ? c.yellow(s) : c.cyan(s)),
    })),
    { gap: 2 },
  );
  lines.push(`${placed.line}   ${c.dim(KEY_HINTS(m))}`);
  return { lines, buttons: placed.buttons };
}

// ---- input ----

export type ViewAction =
  | { type: 'button'; id: ButtonId }
  | { type: 'scroll'; by: number }
  | { type: 'follow' }
  | { type: 'top' }
  /** Move the picked step (the log can follow it) by this many steps. */
  | { type: 'focus'; by: number }
  | { type: 'hover'; id: ButtonId | null }
  | { type: 'interrupt' };

/** What one input event means in the current state. Pure: the caller carries it out. */
export function actionForInput(m: RunModel, e: InputEvent, buttons: readonly Button<ButtonId>[], page: number): ViewAction | null {
  const ids = availableButtons(m);
  const press = (id: ButtonId): ViewAction | null => (ids.includes(id) ? { type: 'button', id } : null);
  if (e.type === 'mouse') {
    if (e.kind === 'move') return { type: 'hover', id: buttonAt(buttons, e.x, e.y)?.id ?? null };
    if (e.kind === 'wheel-up') return { type: 'scroll', by: 3 };
    if (e.kind === 'wheel-down') return { type: 'scroll', by: -3 };
    if (e.kind === 'press' && e.button === 0) {
      const hit = buttonAt(buttons, e.x, e.y);
      return hit ? press(hit.id) : null;
    }
    return null;
  }
  if (e.ctrl) return e.name === 'c' ? { type: 'interrupt' } : null;
  const ch = e.name === 'char' ? e.str.toLowerCase() : '';
  switch (e.name) {
    case 'up':
      return { type: 'scroll', by: 1 };
    case 'down':
      return { type: 'scroll', by: -1 };
    case 'pageup':
      return { type: 'scroll', by: page };
    case 'pagedown':
      return { type: 'scroll', by: -page };
    case 'home':
      return { type: 'top' };
    case 'end':
      return { type: 'follow' };
    case 'left':
      return m.saga && m.question === null ? { type: 'focus', by: -1 } : null;
    case 'right':
      return m.saga && m.question === null ? { type: 'focus', by: 1 } : null;
    case 'escape':
      return m.question !== null ? press('no') : null;
    case 'space':
      return press(m.pausedAt !== null ? 'resume' : 'pause');
  }
  if (m.question !== null) return ch === 'y' ? press('yes') : ch === 'n' ? press('no') : null;
  switch (ch) {
    case 'p':
      return press(m.pausedAt !== null ? 'resume' : 'pause');
    case 'c':
      return press('cancel');
    case 'l':
      return press('log');
    case 't':
      return press('steps');
    case 'u':
      return press('from');
    case 'r':
      return press('again');
    case 'd':
      return press(m.dryRun ? 'real' : 'dry');
    case 's':
      return press('save');
    case 'f':
      return { type: 'follow' };
    case 'q':
      return isFinal(m) ? press('quit') : press('cancel');
  }
  return null;
}

/** Scroll the log by `by` lines (positive is up), keeping it inside the log. */
export function scrollLog(m: RunModel, by: number, bodyH: number): void {
  const max = Math.max(0, visibleLog(m).length - bodyH);
  m.logScroll = Math.min(max, Math.max(0, m.logScroll + by));
}

// ---- the live session ----

type FinalChoice = 'again' | 'dry' | 'real' | 'from' | 'quit';

/** Every line of the log as text, for the saved file. */
export const logText = (m: RunModel, prefixes = false): string[] =>
  m.log.map((l) => {
    const where = prefixes && l.step && !l.text.startsWith('-- ') ? stepPrefix(m, l.step) : '';
    return where ? `[${where}] ${stripAnsi(l.text)}` : stripAnsi(l.text);
  });

function summaryOf(m: RunModel, now: number, c: Palette): string[] {
  const mark = m.phase === 'done' ? c.green('✔') : m.phase === 'failed' ? c.red('✖') : c.yellow('■');
  const out = [`${mark} ${c.bold(m.title)}${m.dryRun ? c.yellow(' (dry run)') : ''} ${PHASE_TEXT[m.phase]} in ${fmtDuration(elapsedMs(m, now))}`];
  if (m.counters.length) out.push(`  ${m.counters.map((x) => `${roleLabel(x, m.dryRun)} ${x.name} ${fmtCount(x.rows)} rows`).join(' · ')}`);
  if (m.saga) out.push(`  ${m.saga.stages.map((st) => `${st.label} ${stageState(st)}`).join(' · ')}`);
  return out;
}

/**
 * Run `opts.start` in the full-screen view. The view stays open after the run so the result can be read,
 * run again (also as a dry run, or for real) and saved. It is closed by Quit / `q`; what happened is then
 * printed to the normal screen. Never throws.
 */
export async function runInView<R>(opts: SessionOptions<R>): Promise<SessionResult<R>> {
  const c = palette(process.stdout);
  const now = () => Date.now();
  const model = newModel(
    {
      title: opts.title,
      ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
      ...(opts.canPause !== undefined ? { canPause: opts.canPause } : {}),
      ...(opts.canRerun !== undefined ? { canRerun: opts.canRerun } : {}),
      backToBrowser: process.env.PF_IO_BROWSER === '1',
    },
    now(),
  );
  let dryRun = opts.dryRun === true;
  let controller = new AbortController();
  let waiters: (() => void)[] = [];
  let answer: ((yes: boolean) => void) | null = null;
  let choose: ((c: FinalChoice) => void) | null = null;
  let buttons: Button<ButtonId>[] = [];
  let hover: ButtonId | null = null;
  let logFile: string | undefined;
  let screen: Screen | null = null;
  // What the run printed as its result (rows of a stdout sink): shown once the view is left.
  let held: string[] = [];
  let heldSize = 0;
  let resumeFrom: string | undefined;
  let resumeLabel = '';

  const bodyH = () => Math.max(3, (screen?.size().rows ?? 24) - 12);
  const draw = (): void => {
    if (!screen || screen.closed) return;
    const r = renderRun(model, screen.size(), { now: now(), hover, c });
    buttons = r.buttons;
    screen.draw(r.lines);
  };

  const release = (): void => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const pause = (): void => {
    if (model.pausedAt !== null || isFinal(model)) return;
    model.pausedAt = now();
    pushLog(model, 'paused', 'dim');
  };
  const resume = (): void => {
    if (model.pausedAt === null) return;
    model.pausedMs += now() - model.pausedAt;
    model.pausedAt = null;
    pushLog(model, 'resumed', 'dim');
    release();
  };
  const cancel = (): void => {
    if (isFinal(model) || model.cancelling) return;
    model.cancelling = true;
    pushLog(model, opts.isCommand ? 'cancelling: the command is stopped' : 'cancelling: the run stops at its next batch and rolls back', 'warn');
    controller.abort();
    resume();
    if (answer) {
      const a = answer;
      answer = null;
      model.question = null;
      a(false);
    }
  };
  const makeMonitor = (ctl: AbortController): RunMonitor => {
    const monitor: RunMonitor = {
      screen: true,
      signal: ctl.signal,
      emit(e) {
        applyEvent(model, e, now());
      },
      log: (line, level) => applyEvent(model, { type: 'log', line, ...(level ? { level } : {}) }, now()),
      stdout(text) {
        if (heldSize > MAX_HELD) return;
        if (held.length === 0) pushLog(model, 'the run prints rows: they are shown when you leave this view', 'dim');
        heldSize += text.length;
        held.push(text);
        if (heldSize > MAX_HELD) pushLog(model, 'printed rows are cut here: more than 5 MiB', 'warn');
      },
      gate: () => (model.pausedAt !== null ? new Promise<void>((res) => waiters.push(res)) : Promise.resolve()),
      ask(question) {
        const before = model.phase;
        model.question = question;
        model.phase = 'confirming';
        draw();
        return new Promise<boolean>((res) => {
          answer = (yes) => {
            model.question = null;
            if (model.phase === 'confirming') model.phase = before === 'confirming' ? 'checking' : before;
            res(yes);
          };
        });
      },
    };
    return monitor;
  };

  const save = (): void => {
    const file = saveRunLog(opts.title, logText(model, true));
    if (file) {
      logFile = file;
      model.status = c.green('log saved: ') + file;
    } else model.status = c.red('the log could not be saved');
  };

  const perform = (a: ViewAction): void => {
    switch (a.type) {
      case 'hover':
        hover = a.id;
        break;
      case 'scroll':
        scrollLog(model, a.by, bodyH());
        break;
      case 'follow':
        model.logScroll = 0;
        break;
      case 'top':
        scrollLog(model, Number.MAX_SAFE_INTEGER, bodyH());
        break;
      case 'focus':
        moveFocus(model, a.by);
        model.logScroll = 0;
        break;
      case 'interrupt':
        if (isFinal(model)) choose?.('quit');
        else if (model.cancelling) {
          // A second Ctrl-C while it is stopping: leave now.
          screen?.close();
          process.exit(130);
        } else cancel();
        break;
      case 'button':
        switch (a.id) {
          case 'pause':
            pause();
            break;
          case 'resume':
            resume();
            break;
          case 'cancel':
            cancel();
            break;
          case 'log':
            model.logMode = model.logMode === 'split' ? 'full' : 'split';
            break;
          case 'steps':
            if (model.saga) {
              model.saga.filter = model.saga.filter === 'all' ? 'step' : 'all';
              model.logScroll = 0;
            }
            break;
          case 'yes':
          case 'no': {
            const f = answer;
            answer = null;
            f?.(a.id === 'yes');
            break;
          }
          case 'save':
            save();
            break;
          case 'again':
          case 'dry':
          case 'real':
          case 'from':
          case 'quit':
            choose?.(a.id);
            break;
        }
    }
    draw();
  };

  screen = openScreen({
    ...(opts.terminal ? { stdin: opts.terminal.stdin, stdout: opts.terminal.stdout } : {}),
    onInput: (e) => {
      const a = actionForInput(model, e, buttons, Math.max(1, bodyH() - 1));
      if (a) perform(a);
    },
    onResize: draw,
  });
  const timer = setInterval(draw, 100);

  let last: { ok: boolean; value?: R; error?: unknown; cancelled: boolean } = { ok: false, cancelled: false };
  let errorLine: LogLine | null = null;
  try {
    for (;;) {
      controller = new AbortController();
      resetModel(model, dryRun, now(), resumeFrom ? `--- resuming from ${resumeLabel} ---` : undefined);
      held = [];
      heldSize = 0;
      const monitor = makeMonitor(controller);
      errorLine = null;
      try {
        const value = await opts.start({ monitor, dryRun, ...(resumeFrom ? { resumeFrom } : {}) });
        last = { ok: true, value, cancelled: false };
        if (!isFinal(model)) applyEvent(model, { type: 'phase', phase: 'done' }, now());
      } catch (error) {
        const cancelled = controller.signal.aborted || error instanceof RunCancelled;
        last = { ok: false, error, cancelled };
        if (cancelled) {
          applyEvent(model, { type: 'phase', phase: 'cancelled', detail: opts.isCommand ? 'stopped' : 'rolled back' }, now());
        } else {
          const text = opts.describeError ? opts.describeError(error) : error instanceof Error ? error.message : String(error);
          applyEvent(model, { type: 'phase', phase: 'failed' }, now());
          pushLog(model, text, 'error');
          errorLine = model.log[model.log.length - 1] ?? null;
          model.status = c.red('failed') + c.dim(' (see the log)');
        }
      }
      answer = null;
      draw();
      const choice = await new Promise<FinalChoice>((res) => {
        choose = res;
      });
      choose = null;
      if (choice === 'quit') break;
      // Resume starts again at the stage that failed; every other choice is a whole run.
      const stage = choice === 'from' ? resumeStage(model) : null;
      resumeFrom = stage?.id;
      resumeLabel = stage?.label ?? '';
      // Going from a dry run to the real thing still asks before writing, as every run does.
      dryRun = choice === 'dry' ? true : choice === 'real' ? false : dryRun;
    }
  } finally {
    clearInterval(timer);
    screen.close();
  }

  // The normal screen again: leave what happened in the scrollback.
  if (held.length) process.stdout.write(held.join(''));
  const e = err();
  const tail = model.log.filter((l) => l !== errorLine).slice(-30);
  for (const l of tail) process.stderr.write(`${l.text}\n`);
  for (const line of summaryOf(model, now(), e)) process.stderr.write(`${line}\n`);
  if (logFile) process.stderr.write(`${e.dim('log saved:')} ${logFile}\n`);

  return { ...last, dryRun, view: true, ...(logFile ? { logFile } : {}) };
}
