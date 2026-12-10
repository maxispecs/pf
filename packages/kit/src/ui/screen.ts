import { stripAnsi } from './palette.js';

/**
 * A full-screen terminal session with mouse support: the alternate screen, SGR mouse reporting
 * (press, release, motion, wheel), raw keys, and in-place redraws. It is the typed, tested form of the
 * loop the versions script (`pf ver`) uses for its clickable list; the run view and the `pf io` browser
 * are built on it.
 *
 * The pure parts (`parseInput`, `clipLine`, `buttonAt`, `placeButtons`) need no terminal. `openScreen`
 * takes its streams as arguments so tests can drive it with fakes.
 */

/** One decoded piece of terminal input. */
export type InputEvent =
  | { type: 'key'; name: string; str: string; ctrl: boolean }
  | { type: 'mouse'; kind: 'press' | 'release' | 'move' | 'wheel-up' | 'wheel-down'; x: number; y: number; button: number };

/** Names `key` events carry for the keys that have no printable text. */
export type KeyName =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'pageup'
  | 'pagedown'
  | 'home'
  | 'end'
  | 'delete'
  | 'backspace'
  | 'return'
  | 'tab'
  | 'escape'
  | 'space'
  | 'char';

const CSI_KEYS: Record<string, KeyName> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  '1~': 'home',
  '7~': 'home',
  '4~': 'end',
  '8~': 'end',
  '3~': 'delete',
  '5~': 'pageup',
  '6~': 'pagedown',
};

/**
 * Decode a chunk of terminal input. `rest` is an escape sequence that was cut off at the end of the chunk;
 * prepend it to the next chunk. A chunk that is exactly one escape byte is the Escape key (reported at once,
 * as `listenKeys` does).
 */
export function parseInput(chunk: string): { events: InputEvent[]; rest: string } {
  const events: InputEvent[] = [];
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i]!;
    if (ch === '\x1b') {
      if (i === chunk.length - 1) {
        events.push({ type: 'key', name: 'escape', str: '\x1b', ctrl: false });
        i++;
        continue;
      }
      const next = chunk[i + 1];
      if (next === '[' || next === 'O') {
        // SGR mouse: ESC [ < b ; x ; y (M | m)
        const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(chunk.slice(i));
        if (mouse) {
          const b = Number(mouse[1]);
          const x = Number(mouse[2]);
          const y = Number(mouse[3]);
          const press = mouse[4] === 'M';
          if (b & 64) events.push({ type: 'mouse', kind: b & 1 ? 'wheel-down' : 'wheel-up', x, y, button: b });
          else if (b & 32) events.push({ type: 'mouse', kind: 'move', x, y, button: b & ~32 });
          else events.push({ type: 'mouse', kind: press ? 'press' : 'release', x, y, button: b });
          i += mouse[0].length;
          continue;
        }
        // A mouse or CSI sequence that has not fully arrived yet.
        if (/^\x1b\[<[\d;]*$/.test(chunk.slice(i)) || /^\x1b\[[\d;]*$/.test(chunk.slice(i))) return { events, rest: chunk.slice(i) };
        const csi = /^\x1b[[O]([\d;]*)([A-Za-z~])/.exec(chunk.slice(i));
        if (csi) {
          const num = (csi[1] ?? '').split(';')[0] ?? '';
          const name = CSI_KEYS[csi[2] === '~' ? `${num}~` : csi[2]!];
          if (name) events.push({ type: 'key', name, str: '', ctrl: false });
          i += csi[0].length;
          continue;
        }
        // Unknown sequence: drop the escape and read on.
        i += 2;
        continue;
      }
      // Alt + key, or a lone escape followed by text: report the escape, then the text.
      events.push({ type: 'key', name: 'escape', str: '\x1b', ctrl: false });
      i++;
      continue;
    }
    const cp = chunk.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (ch === '\r' || ch === '\n') events.push({ type: 'key', name: 'return', str: ch, ctrl: false });
    else if (ch === '\t') events.push({ type: 'key', name: 'tab', str: ch, ctrl: false });
    else if (ch === '\x7f' || ch === '\b') events.push({ type: 'key', name: 'backspace', str: ch, ctrl: false });
    else if (ch === ' ') events.push({ type: 'key', name: 'space', str: ch, ctrl: false });
    else if (ch < ' ') {
      // Ctrl + letter: \x01 is ctrl-a.
      events.push({ type: 'key', name: String.fromCharCode(ch.charCodeAt(0) + 96), str: ch, ctrl: true });
    } else {
      // A whole code point (a surrogate pair is one character).
      events.push({ type: 'key', name: 'char', str: String.fromCodePoint(cp), ctrl: false });
    }
  }
  return { events, rest: '' };
}

/** True for a key event that is this plain character (not a ctrl combination). */
export const isChar = (e: InputEvent, c: string): boolean => e.type === 'key' && !e.ctrl && e.name === 'char' && e.str === c;

/** A clickable region of the screen. Coordinates are 1-based screen columns and rows, like mouse reports. */
export interface Button<T = string> {
  id: T;
  row: number;
  x1: number;
  x2: number;
}

/** The button under the pointer, if any. */
export function buttonAt<T>(buttons: readonly Button<T>[], x: number, y: number): Button<T> | undefined {
  return buttons.find((b) => b.row === y && x >= b.x1 && x <= b.x2);
}

/**
 * Lay labels side by side on one screen row and say where each sits. `gap` is the plain text between
 * them. `paint` decorates one label (for example inverse when hovered). Returns the line and the hit-boxes.
 */
export function placeButtons<T>(
  row: number,
  items: readonly { id: T; label: string; paint?: (label: string) => string }[],
  opts: { gap?: number; indent?: number } = {},
): { line: string; buttons: Button<T>[] } {
  const gap = opts.gap ?? 2;
  let col = (opts.indent ?? 0) + 1;
  let line = ' '.repeat(opts.indent ?? 0);
  const buttons: Button<T>[] = [];
  items.forEach((it, n) => {
    if (n > 0) {
      line += ' '.repeat(gap);
      col += gap;
    }
    buttons.push({ id: it.id, row, x1: col, x2: col + it.label.length - 1 });
    line += it.paint ? it.paint(it.label) : it.label;
    col += it.label.length;
  });
  return { line, buttons };
}

/** Cut a string to `max` visible characters, keeping color sequences intact (no ellipsis). */
export function clipLine(s: string, max: number): string {
  if (max <= 0) return '';
  if (stripAnsi(s).length <= max) return s;
  let visible = 0;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (visible >= max) break;
    out += s[i];
    visible++;
  }
  return `${out}\x1b[0m`;
}

/** Enter: alternate screen, hidden cursor, mouse press / motion / wheel in SGR form. */
export const ENTER_SEQ = '\x1b[?1049h\x1b[?25l\x1b[?1003h\x1b[?1006h';
/** Leave: undo everything `ENTER_SEQ` did. */
export const LEAVE_SEQ = '\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l';

/** The parts of a terminal a screen needs. `process.stdin` / `process.stdout` fit. */
export interface ScreenInput {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  setEncoding(enc: BufferEncoding): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: 'data', fn: (chunk: string | Buffer) => void): unknown;
  removeListener(event: 'data', fn: (chunk: string | Buffer) => void): unknown;
}

export interface ScreenOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(s: string): unknown;
  on(event: 'resize', fn: () => void): unknown;
  removeListener(event: 'resize', fn: () => void): unknown;
}

export interface Screen {
  /** Draw the lines (each clipped to the width, the rest of the screen cleared). */
  draw(lines: readonly string[]): void;
  size(): { cols: number; rows: number };
  /** Leave the alternate screen and give the terminal back. Safe to call twice. */
  close(): void;
  readonly closed: boolean;
}

export interface OpenScreenOptions {
  stdin?: ScreenInput;
  stdout?: ScreenOutput;
  /** Called on every decoded input event. */
  onInput(e: InputEvent): void;
  /** Called when the terminal is resized. */
  onResize?(): void;
  /** Called when the process is asked to stop (SIGTERM / SIGHUP); the screen is already closed. Default: exit 143. */
  onTerminate?(): void;
}

/**
 * Take over the terminal. The screen is given back on `close()`, on process exit and on SIGTERM, so a
 * crash never leaves the terminal in raw mode with the mouse reporting on. Ctrl-C arrives as a key event
 * (raw mode turns off the signal), so the caller decides what it means.
 */
export function openScreen(opts: OpenScreenOptions): Screen {
  const stdin = opts.stdin ?? (process.stdin as unknown as ScreenInput);
  const stdout = opts.stdout ?? (process.stdout as unknown as ScreenOutput);
  let closed = false;
  let pending = '';

  const onData = (chunk: string | Buffer): void => {
    const { events, rest } = parseInput(pending + String(chunk));
    pending = rest;
    for (const e of events) {
      if (closed) return;
      opts.onInput(e);
    }
  };
  const onResize = (): void => opts.onResize?.();
  const size = () => ({ cols: Math.max(10, stdout.columns || 80), rows: Math.max(3, stdout.rows || 24) });

  const restore = (): void => {
    if (closed) return;
    closed = true;
    stdin.removeListener('data', onData);
    stdout.removeListener('resize', onResize);
    process.removeListener('exit', restore);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGHUP', onSignal);
    stdout.write(LEAVE_SEQ);
    try {
      stdin.setRawMode?.(false);
    } catch {
      // the terminal is already gone
    }
    stdin.pause();
  };
  const onSignal = (): void => {
    restore();
    if (opts.onTerminate) opts.onTerminate();
    else process.exit(143);
  };

  stdout.write(ENTER_SEQ);
  stdin.setRawMode?.(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  stdin.on('data', onData);
  stdout.on('resize', onResize);
  process.on('exit', restore);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);

  return {
    draw(lines) {
      if (closed) return;
      const { cols, rows } = size();
      // One screen row per line: a wrapped line would shift every button below it.
      const fitted = lines.slice(0, rows).map((l) => `${clipLine(l, cols - 1)}\x1b[K`);
      stdout.write(`\x1b[H${fitted.join('\r\n')}\x1b[J`);
    },
    size,
    close: restore,
    get closed() {
      return closed;
    },
  };
}

/** Whether a full-screen view may be used: a real terminal on all three streams, and nothing asked for plain output. */
export function canUseScreen(env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = []): boolean {
  if (argv.includes('--plain') || argv.includes('--no-ui')) return false;
  if (env.PF_UI === 'plain' || env.TERM === 'dumb') return false;
  if (env.CI && env.CI !== '0' && env.CI !== 'false') return false;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY);
}
