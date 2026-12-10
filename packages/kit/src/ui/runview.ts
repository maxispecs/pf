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
} from '../run-monitor.js';
import { err, palette, stripAnsi, type Palette } from './palette.js';
import { buttonAt, openScreen, placeButtons, type Button, type InputEvent, type Screen } from './screen.js';

/**
 * The full-screen run view: a progress bar for every input and output, the live log, and buttons to
 * pause, cancel, run again and save the log. `RunModel` and `renderRun` are pure (tested without a
 * terminal); `runInView` joins them to a real screen and a `RunMonitor`.
 */

export const MAX_LOG_LINES = 5000;
const MAX_HELD = 5 * 1024 * 1024;
const MAX_LINE_LENGTH = 2000;

export type ButtonId = 'pause' | 'resume' | 'cancel' | 'log' | 'yes' | 'no' | 'again' | 'dry' | 'real' | 'save' | 'quit';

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
  };
}

/** Start the model over for another run; the log stays, with a line that separates the runs. */
export function resetModel(m: RunModel, dryRun: boolean, now: number): void {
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
  if (m.log.length) pushLog(m, `--- ${dryRun ? 'dry run' : 'run'} again ---`, 'dim');
}

/**
 * Make one line safe to draw: color codes stay, every other escape sequence (cursor moves, screen
 * clears, window titles) and control character goes, and a carriage-return rewrite keeps its last text.
 */
export function cleanLogLine(s: string): string {
  let t = String(s);
  // eslint-disable-next-line no-control-regex
  t = t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '');
  const parts = t.split('\r').filter((p) => p !== '');
  t = parts.length ? parts[parts.length - 1]! : '';
  // eslint-disable-next-line no-control-regex
  t = t.replace(/\x1b\[[0-9;?]*[@-ln-~]/g, '');
  // eslint-disable-next-line no-control-regex
  t = t.replace(/\x1b(?!\[[0-9;]*m)/g, '');
  t = t.replace(/\t/g, '    ');
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f-\x9f]/g, '');
  return t.length > MAX_LINE_LENGTH ? `${t.slice(0, MAX_LINE_LENGTH)}…` : t;
}

function pushLog(m: RunModel, text: string, level: LogLevel): void {
  // A multi-line text is several lines.
  for (const raw of String(text).split('\n')) {
    m.log.push({ text: cleanLogLine(raw), level });
    // A scrolled-up view stays where it is while lines arrive.
    if (m.logScroll > 0) m.logScroll++;
  }
  if (m.log.length > MAX_LOG_LINES) {
    const drop = m.log.length - MAX_LOG_LINES;
    m.log.splice(0, drop);
    m.logScroll = Math.min(m.logScroll, m.log.length);
  }
}

/** Fold one event into the model. */
export function applyEvent(m: RunModel, e: RunEvent, now: number): void {
  switch (e.type) {
    case 'phase':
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
    case 'counter': {
      const next: CounterState = {
        name: e.name,
        role: e.role,
        rows: e.rows,
        total: e.total ?? null,
        bytes: e.bytes ?? null,
        bytesTotal: e.bytesTotal ?? null,
      };
      const at = m.counters.findIndex((c) => c.name === e.name && c.role === e.role);
      if (at === -1) m.counters.push(next);
      else m.counters[at] = next;
      break;
    }
    case 'log':
      pushLog(m, e.line, e.level ?? 'info');
      break;
    case 'note':
      m.note = cleanLogLine(e.text);
      break;
  }
}

export const isFinal = (m: RunModel): boolean => FINAL_PHASES.includes(m.phase);

/** Time the run actually ran: without the time spent paused. */
export function elapsedMs(m: RunModel, now: number): number {
  const end = m.endedAt ?? now;
  const paused = m.pausedMs + (m.pausedAt !== null && m.endedAt === null ? now - m.pausedAt : 0);
  return Math.max(0, end - m.startedAt - paused);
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

const LABELS: Record<Exclude<ButtonId, 'log' | 'quit'>, string> = {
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
    return out;
  }
  const out: ButtonId[] = [];
  if (m.canRerun) out.push('again', m.dryRun ? 'real' : 'dry');
  out.push('log', 'save', 'quit');
  return out;
}

const KEY_HINTS = (m: RunModel): string => {
  if (m.question !== null) return 'y yes · n no';
  if (!isFinal(m)) return `${m.canPause ? 'p pause · ' : ''}c cancel · l log · wheel / PgUp scroll`;
  return `${m.canRerun ? 'r again · d ' + (m.dryRun ? 'real' : 'dry run') + ' · ' : ''}s save · l log · q quit`;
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

function counterLine(ctr: CounterState, m: RunModel, width: { label: number; name: number }, cols: number, o: RenderOptions): string {
  const { c, now } = o;
  const f = fractionOf(ctr);
  const secs = elapsedMs(m, now) / 1000;
  const final = isFinal(m);
  const state = m.phase === 'done' ? 'done' : final || m.pausedAt !== null ? 'frozen' : 'run';
  const label = roleLabel(ctr, m.dryRun).padEnd(width.label);
  const name = ctr.name.padEnd(width.name);
  const stats: string[] = [];
  if (f !== null) stats.push(`${Math.round(f * 100)}%`);
  if (ctr.total && ctr.total > 0) stats.push(`${fmtCount(ctr.rows)} / ${fmtCount(ctr.total)} rows`);
  else if (ctr.bytes !== null && ctr.bytesTotal) stats.push(`${fmtBytes(ctr.bytes)} / ${fmtBytes(ctr.bytesTotal)}, ${fmtCount(ctr.rows)} rows`);
  else stats.push(`${fmtCount(ctr.rows)} rows`);
  const rate = secs >= 1 && ctr.rows > 0 ? ctr.rows / secs : 0;
  if (rate > 0) stats.push(`${fmtCount(rate)} rows/s`);
  if (!final && f !== null && f > 0 && f < 1 && secs >= 1) stats.push(`ETA ${fmtDuration((secs * (1 - f)) / f * 1000)}`);
  const fixed = 2 + label.length + 1 + name.length + 1 + 2 + stripAnsi(stats.join('  ')).length + 2;
  const barWidth = Math.max(8, Math.min(40, cols - 1 - fixed));
  return `  ${c.dim(label)} ${c.bold(name)} ${bar(f, barWidth, Math.floor(now / 120), state, c)}  ${stats.join('  ')}`;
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
  lines.push(`${phaseMark(m, c)} ${phase}${m.detail ? c.dim(`  ${m.detail}`) : ''}  ${c.dim(fmtDuration(secs))}`);
  lines.push('');

  const fixedRows = 7; // header 2 + blank + blank + log header + status + buttons
  const showCounters = m.logMode === 'split' && m.counters.length > 0 && size.rows - (fixedRows + m.counters.length) >= 3;
  if (showCounters) {
    const label = Math.max(...m.counters.map((x) => roleLabel(x, m.dryRun).length));
    const name = Math.max(...m.counters.map((x) => x.name.length));
    for (const ctr of m.counters) lines.push(counterLine(ctr, m, { label, name }, size.cols, o));
  } else lines.push(summaryLine(m, c));
  lines.push('');

  const bodyH = Math.max(1, size.rows - (lines.length + 3));
  const scroll = Math.min(m.logScroll, Math.max(0, m.log.length - bodyH));
  const end = m.log.length - scroll;
  const slice = m.log.slice(Math.max(0, end - bodyH), end);
  lines.push(c.dim(`── log · ${fmtCount(m.log.length)} line${m.log.length === 1 ? '' : 's'}${scroll > 0 ? ` · ${fmtCount(scroll)} below, End follows` : ''} ──`));
  for (const l of slice) lines.push(`  ${levelPaint(l.level, l.text, c)}`);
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
  const max = Math.max(0, m.log.length - bodyH);
  m.logScroll = Math.min(max, Math.max(0, m.logScroll + by));
}

// ---- the live session ----

type FinalChoice = 'again' | 'dry' | 'real' | 'quit';

/** Every line of the log as text, for the saved file. */
export const logText = (m: RunModel): string[] => m.log.map((l) => stripAnsi(l.text));

function summaryOf(m: RunModel, now: number, c: Palette): string[] {
  const mark = m.phase === 'done' ? c.green('✔') : m.phase === 'failed' ? c.red('✖') : c.yellow('■');
  const out = [`${mark} ${c.bold(m.title)}${m.dryRun ? c.yellow(' (dry run)') : ''} ${PHASE_TEXT[m.phase]} in ${fmtDuration(elapsedMs(m, now))}`];
  if (m.counters.length) out.push(`  ${m.counters.map((x) => `${roleLabel(x, m.dryRun)} ${x.name} ${fmtCount(x.rows)} rows`).join(' · ')}`);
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
    const file = saveRunLog(opts.title, logText(model));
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
      resetModel(model, dryRun, now());
      held = [];
      heldSize = 0;
      const monitor = makeMonitor(controller);
      errorLine = null;
      try {
        const value = await opts.start({ monitor, dryRun });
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
