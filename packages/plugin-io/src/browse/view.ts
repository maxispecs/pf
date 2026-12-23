import { stripAnsi, type Palette } from '@pulpfixer/kit/ui/palette';
import { buttonAt, placeButtons, type Button, type InputEvent } from '@pulpfixer/kit/ui/screen';
import {
  buildArgv,
  commandLine,
  hasChildren,
  isBranch,
  selected,
  setOpen,
  setQuery,
  settle,
  supports,
  validBatch,
  valuesKey,
  valuesOf,
  view,
  type BrowseItem,
  type BrowserState,
} from './model.js';

/**
 * The `pf io` browser, drawn: a filter field, the grouped list, a detail strip for the selected item, the
 * toggles (dry run, skip the question, plain output, batch size) and the buttons. `renderBrowser` returns the
 * lines and the hit-box of every clickable thing; `actionForInput` says what one key or click means. Both are
 * pure, so `tests/browse.test.ts` drives them without a terminal.
 */

export type BrowseButton = string;

/** What an input event asks for. The loop in `screen.ts` carries it out. */
export type BrowseAction =
  | { type: 'hover'; id: string | null }
  | { type: 'select'; index: number }
  | { type: 'move'; by: number }
  /** Open (true), close (false) or flip (null) a toolset or saga; `index` is a row, else the selected one. */
  | { type: 'open'; open: boolean | null; index?: number }
  | { type: 'parent' }
  | { type: 'query'; text: string }
  | { type: 'toggle'; id: 'dry' | 'yes' | 'plain' }
  | { type: 'batch-edit' }
  | { type: 'batch-text'; text: string }
  | { type: 'batch-done' }
  | { type: 'run'; dry: boolean | null }
  | { type: 'params' }
  | { type: 'editor' }
  | { type: 'reveal' }
  | { type: 'copy' }
  | { type: 'quit' };

export const DETAIL_ROWS = 4;
/** Rows around the list: header, filter, blank, detail strip, toggles, buttons, status. */
export const CHROME_ROWS = 3 + DETAIL_ROWS + 3;

export interface BrowseRender {
  lines: string[];
  buttons: Button<BrowseButton>[];
  /** Rows the list shows. */
  listHeight: number;
}

export interface RenderContext {
  c: Palette;
  hover: string | null;
  /** The folder `pf io` runs in: a command that runs elsewhere shows its `cd`. */
  cwd: string;
  heading: string;
}

export const listHeightFor = (rows: number): number => Math.max(3, rows - CHROME_ROWS);

const pad = (s: string, n: number): string => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length));

function itemRow(it: BrowseItem, on: boolean, titleW: number, cols: number, hover: boolean, c: Palette, glyph: string): string {
  const flag = it.broken ? ' !' : it.writes === true ? ' writes' : '';
  const indent = '  '.repeat(it.depth);
  const room = Math.max(0, cols - 1 - (2 + titleW + 2 + flag.length));
  const sum = it.summary.length > room ? `${it.summary.slice(0, Math.max(0, room - 1))}…` : it.summary;
  const title = pad(`${indent}${it.title}`, titleW);
  if (on) return c.inverse(`${glyph === '  ' ? '▸ ' : glyph}${title}  ${sum}${flag}`.padEnd(cols - 1));
  const paintFlag = it.broken ? c.red(flag) : c.yellow(flag);
  if (it.broken) return `${glyph}${c.dim(`${title}  ${sum}`)}${paintFlag}`;
  return `${glyph}${hover || isBranch(it.kind) ? c.bold(title) : title}  ${c.dim(sum)}${paintFlag}`;
}

function detailLines(s: BrowserState, it: BrowseItem | undefined, cwd: string, c: Palette): string[] {
  if (!it) return ['', '', '', ''];
  const argv = buildArgv(it, s.opts, valuesOf(s, valuesKey(it)));
  const head = `  ${c.bold(it.title)}  ${c.dim(`${it.kind} · ${it.source}`)}${it.writes === true ? c.yellow('  changes data') : it.writes === false ? c.dim('  reads only') : ''}`;
  const sum = it.broken ? `  ${c.red(it.broken)}` : it.kind === 'toolset' ? `  ${it.summary}  ${c.dim('(Enter or → opens it, ← closes it)')}` : `  ${it.summary}`;
  const cmd = `  ${c.dim('$')} ${commandLine(argv, it.cwd, cwd)}`;
  const params = it.params.length
    ? `  ${c.dim('params')} ${it.params.map((p) => `${p.flag}${p.type === 'boolean' ? '' : ` <${p.type}>`}${p.required ? '*' : ''}`).join('  ')}`
    : it.dir
      ? `  ${c.dim('in')} ${it.dir}`
      : '';
  return [head, sum, cmd, params];
}

export function renderBrowser(s: BrowserState, size: { cols: number; rows: number }, o: RenderContext): BrowseRender {
  const { c } = o;
  const v = view(s);
  const listHeight = listHeightFor(size.rows);
  settle(s, listHeight, v);
  const it = selected(s, v);
  const lines: string[] = [];
  const buttons: Button<BrowseButton>[] = [];

  const count = `${v.items.length}${v.items.length === s.items.length ? '' : ` of ${s.items.length}`} item${s.items.length === 1 ? '' : 's'}`;
  lines.push(`${c.boldBrand('pf')} ${c.bold('io')}  ${c.dim(o.heading)}  ${c.dim(count)}`);

  let filter = `  ${c.dim('Filter')}  ${s.query ? `${s.query}${c.brand('▏')}` : c.dim('type to filter')}`;
  if (s.query) {
    const x1 = stripAnsi(filter).length + 4;
    buttons.push({ id: 'clear', row: lines.length + 1, x1, x2: x1 + 6 });
    filter += `   ${o.hover === 'clear' ? c.inverse(' clear ') : c.cyan(' clear ')}`;
  }
  lines.push(filter);
  lines.push('');

  const first = lines.length + 1;
  const titleW = Math.min(34, Math.max(8, ...v.items.map((i) => i.title.length + 2 * i.depth)));
  for (let n = 0; n < listHeight; n++) {
    if (!v.items.length) {
      lines.push(n === 0 ? `  ${c.dim(s.items.length ? 'Nothing matches that filter.' : 'Nothing to run yet. Make a scratch with pf sdk, or open a pipe or query repo.')}` : '');
      continue;
    }
    const row = v.rows[s.scroll + n];
    if (!row) {
      lines.push('');
      continue;
    }
    if (row.type === 'header') {
      lines.push(`${c.bold(row.label)} ${c.dim(String(row.count))}`);
      continue;
    }
    buttons.push({ id: `item:${row.index}`, row: first + n, x1: 1, x2: size.cols });
    const here = v.items[row.index]!;
    const glyph = isBranch(here.kind) && hasChildren(s.items, here) ? (s.query.trim() || s.open.has(here.id) ? '- ' : '+ ') : '  ';
    lines.push(itemRow(here, row.index === s.sel, titleW, size.cols, o.hover === `item:${row.index}`, c, glyph));
  }

  lines.push(...detailLines(s, it, o.cwd, c));

  const checks: { id: string; label: string; on: boolean; cap: 'dry' | 'yes' | 'plain' }[] = [
    { id: 'toggle:dry', label: `[${s.opts.dry ? 'x' : ' '}] dry run`, on: s.opts.dry, cap: 'dry' },
    { id: 'toggle:yes', label: `[${s.opts.yes ? 'x' : ' '}] skip the question`, on: s.opts.yes, cap: 'yes' },
    { id: 'toggle:plain', label: `[${s.opts.plain ? 'x' : ' '}] plain output`, on: s.opts.plain, cap: 'plain' },
  ];
  const batchLabel = s.editingBatch ? `batch size ${s.opts.batch}▏` : `batch size ${s.opts.batch || 'default'}`;
  const batchOk = supports(it, 'batch');
  const placed = placeButtons(
    lines.length + 1,
    [
      ...checks.map((t) => {
        const enabled = supports(it, t.cap);
        return { id: t.id, label: t.label, paint: (l: string) => (!enabled ? c.dim(l) : o.hover === t.id ? c.inverse(l) : t.on ? c.green(l) : l) };
      }),
      { id: 'toggle:batch', label: batchLabel, paint: (l: string) => (!batchOk ? c.dim(l) : s.editingBatch ? c.yellow(l) : o.hover === 'toggle:batch' ? c.inverse(l) : l) },
    ],
    { gap: 3, indent: 2 },
  );
  lines.push(placed.line);
  for (const b of placed.buttons) {
    const cap = b.id === 'toggle:batch' ? 'batch' : (b.id.slice(7) as 'dry' | 'yes' | 'plain');
    if (supports(it, cap)) buttons.push(b);
  }

  const acts: { id: string; label: string; show: boolean; main?: boolean }[] = [
    { id: 'run', label: it?.kind === 'toolset' ? (s.open.has(it.id) ? ' Close ⏎ ' : ' Open ⏎ ') : ' ▶ Run ⏎ ', show: Boolean(it && !it.broken), main: true },
    { id: 'dry', label: ' Dry run ^D ', show: supports(it, 'dry') },
    { id: 'params', label: ' Params ^P ', show: Boolean(it && it.params.length && !it.broken) },
    { id: 'editor', label: ' Editor ^O ', show: Boolean(it?.dir) },
    { id: 'reveal', label: ' Reveal ^R ', show: Boolean(it?.dir) },
    { id: 'copy', label: ' Copy ^Y ', show: Boolean(it && !it.broken) },
    { id: 'quit', label: ' Quit esc ', show: true },
  ];
  const bar = placeButtons(
    lines.length + 1,
    acts
      .filter((a) => a.show)
      .map((a) => ({ id: a.id, label: a.label, paint: (l: string) => (o.hover === a.id ? c.inverse(c.bold(l)) : a.main ? c.boldBrand(l) : c.cyan(l)) })),
    { gap: 1, indent: 1 },
  );
  lines.push(bar.line);
  buttons.push(...bar.buttons);

  lines.push(s.status ? `  ${s.status}` : `  ${c.dim(`↑↓ move · ${v.items.some((i) => isBranch(i.kind)) ? '←→ close / open · ' : ''}type to filter · Tab dry run · Esc clears, then quits`)}`);
  return { lines, buttons, listHeight };
}

/** What one input event means. `listHeight` is the page size. Pure: the caller carries it out. */
export function actionForInput(s: BrowserState, e: InputEvent, buttons: readonly Button<BrowseButton>[], listHeight: number): BrowseAction | null {
  const v = view(s);
  const it = selected(s, v);
  if (e.type === 'mouse') {
    if (e.kind === 'move') return { type: 'hover', id: buttonAt(buttons, e.x, e.y)?.id ?? null };
    if (e.kind === 'wheel-up') return { type: 'move', by: -3 };
    if (e.kind === 'wheel-down') return { type: 'move', by: 3 };
    if (e.kind !== 'press' || e.button !== 0) return null;
    const hit = buttonAt(buttons, e.x, e.y);
    if (!hit) return s.editingBatch ? { type: 'batch-done' } : null;
    if (s.editingBatch && hit.id !== 'toggle:batch') return { type: 'batch-done' };
    // a click on a toolset row also opens or closes it
    if (hit.id.startsWith('item:') && v.items[Number(hit.id.slice(5))]?.kind === 'toolset') return { type: 'open', open: null, index: Number(hit.id.slice(5)) };
    return actionForButton(hit.id);
  }
  if (s.editingBatch) {
    if (e.ctrl) return e.name === 'c' ? { type: 'quit' } : null;
    if (e.name === 'return' || e.name === 'escape' || e.name === 'tab') return { type: 'batch-done' };
    if (e.name === 'backspace') return { type: 'batch-text', text: s.opts.batch.slice(0, -1) };
    if (e.name === 'char' && /^\d$/.test(e.str) && s.opts.batch.length < 9) return { type: 'batch-text', text: s.opts.batch + e.str };
    return null;
  }
  if (e.ctrl) {
    switch (e.name) {
      case 'c':
        return { type: 'quit' };
      case 'd':
        return supports(it, 'dry') ? { type: 'run', dry: true } : null;
      case 'p':
        return it && it.params.length && !it.broken ? { type: 'params' } : null;
      case 'o':
        return it?.dir ? { type: 'editor' } : null;
      case 'r':
        return it?.dir ? { type: 'reveal' } : null;
      case 'y':
        return it && !it.broken ? { type: 'copy' } : null;
      case 'u':
        return s.query ? { type: 'query', text: '' } : null;
    }
    return null;
  }
  switch (e.name) {
    case 'up':
      return { type: 'move', by: -1 };
    case 'down':
      return { type: 'move', by: 1 };
    case 'pageup':
      return { type: 'move', by: -Math.max(1, listHeight - 1) };
    case 'pagedown':
      return { type: 'move', by: Math.max(1, listHeight - 1) };
    case 'home':
      return { type: 'select', index: 0 };
    case 'end':
      return { type: 'select', index: v.items.length - 1 };
    case 'left':
      if (s.query || !it) return null;
      return isBranch(it.kind) && s.open.has(it.id) ? { type: 'open', open: false } : it.parent ? { type: 'parent' } : null;
    case 'right':
      if (s.query || !it || !isBranch(it.kind) || !hasChildren(s.items, it)) return null;
      return s.open.has(it.id) ? { type: 'move', by: 1 } : { type: 'open', open: true };
    case 'return':
      if (it?.kind === 'toolset') return { type: 'open', open: null };
      return it && !it.broken ? { type: 'run', dry: null } : null;
    case 'tab':
      return supports(it, 'dry') ? { type: 'toggle', id: 'dry' } : null;
    case 'escape':
      return s.query ? { type: 'query', text: '' } : { type: 'quit' };
    case 'backspace':
      return s.query ? { type: 'query', text: s.query.slice(0, -1) } : null;
    case 'space':
      return s.query ? { type: 'query', text: `${s.query} ` } : null;
    case 'char':
      return { type: 'query', text: s.query + e.str };
  }
  return null;
}

function actionForButton(id: string): BrowseAction | null {
  if (id.startsWith('item:')) return { type: 'select', index: Number(id.slice(5)) };
  switch (id) {
    case 'toggle:dry':
    case 'toggle:yes':
    case 'toggle:plain':
      return { type: 'toggle', id: id.slice(7) as 'dry' | 'yes' | 'plain' };
    case 'toggle:batch':
      return { type: 'batch-edit' };
    case 'run':
      return { type: 'run', dry: null };
    case 'dry':
      return { type: 'run', dry: true };
    case 'params':
    case 'editor':
    case 'reveal':
    case 'copy':
    case 'quit':
      return { type: id };
    case 'clear':
      return { type: 'query', text: '' };
  }
  return null;
}

/** Apply the actions that only change the screen state. Returns true when something changed and a redraw is due. */
export function applyAction(s: BrowserState, a: BrowseAction, setHover: (id: string | null) => void): boolean {
  const v = view(s);
  switch (a.type) {
    case 'hover':
      setHover(a.id);
      return true;
    case 'select':
      s.sel = Math.max(0, Math.min(v.items.length - 1, a.index));
      s.status = null;
      return true;
    case 'move':
      s.sel = Math.max(0, Math.min(v.items.length - 1, s.sel + a.by));
      s.status = null;
      return true;
    case 'open': {
      const target = a.index !== undefined ? v.items[a.index] : selected(s, v);
      if (!target || !isBranch(target.kind) || !hasChildren(s.items, target)) return false;
      if (a.index !== undefined) s.sel = a.index;
      setOpen(s, target.id, a.open ?? !s.open.has(target.id));
      s.status = null;
      return true;
    }
    case 'parent': {
      const at = v.items.findIndex((i) => i.id === selected(s, v)?.parent);
      if (at >= 0) s.sel = at;
      s.status = null;
      return true;
    }
    case 'query':
      setQuery(s, a.text);
      s.status = null;
      return true;
    case 'toggle':
      s.opts[a.id] = !s.opts[a.id];
      return true;
    case 'batch-edit':
      if (!supports(selected(s, v), 'batch')) return false;
      s.editingBatch = true;
      return true;
    case 'batch-text':
      s.opts.batch = a.text;
      return true;
    case 'batch-done':
      s.editingBatch = false;
      if (s.opts.batch && !validBatch(s.opts.batch)) {
        s.status = 'batch size must be a whole number of at least 1';
        s.opts.batch = '';
      }
      return true;
    default:
      return false;
  }
}
