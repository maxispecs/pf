import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { lastMenuChoice, rememberMenuChoice } from '@pulpfixer/kit/config';
import { err, palette } from '@pulpfixer/kit/ui/palette';
import { ask } from '@pulpfixer/kit/ui/prompt';
import { openScreen, type Button, type Screen, type ScreenInput, type ScreenOutput } from '@pulpfixer/kit/ui/screen';
import { selfArgv } from './load.js';
import {
  buildArgv,
  commandLine,
  historyKey,
  newState,
  selected,
  setValue,
  valuesKey,
  valuesOf,
  type BrowseItem,
  type BrowserState,
  type RunOptions,
} from './model.js';
import { actionForInput, applyAction, listHeightFor, renderBrowser, type BrowseAction } from './view.js';

/**
 * The live part of the `pf io` browser. The screen shows the list; choosing Run, Dry run or Params leaves the
 * full-screen view (so the run view, a query's output or a question can use the terminal), does it, and comes
 * back. Everything that touches the machine goes through `BrowseDeps`, so tests drive the loop with fakes.
 */

export type Intent =
  | { type: 'quit' }
  | { type: 'run'; item: BrowseItem; argv: string[] }
  | { type: 'params'; item: BrowseItem };

export interface BrowseDeps {
  /** Argv prefix of the running `pf`. */
  pf: readonly string[];
  /** Run a command on the terminal (inherit all streams); resolves with the exit code. */
  runInherit(argv: readonly string[], cwd: string): Promise<number>;
  /** Start something that does not need the terminal (an editor, the file manager). Resolves with an error text or null. */
  launch(argv: readonly string[]): Promise<string | null>;
  copy(text: string): boolean;
  /** Wait for a key ("press any key to go back"). */
  pause(): Promise<void>;
  terminal?: { stdin: ScreenInput; stdout: ScreenOutput };
}

/** Show the list until the user chooses something that needs the terminal, or quits. The state is kept between calls. */
export function browseOnce(s: BrowserState, deps: BrowseDeps, o: { cwd: string; heading: string }): Promise<Intent> {
  const c = palette(process.stdout);
  return new Promise((resolve) => {
    let screen: Screen | null = null;
    let buttons: Button<string>[] = [];
    let hover: string | null = null;
    let listHeight = 10;
    let finished = false;

    const draw = (): void => {
      if (!screen || screen.closed) return;
      const r = renderBrowser(s, screen.size(), { c, hover, cwd: o.cwd, heading: o.heading });
      buttons = r.buttons;
      listHeight = r.listHeight;
      screen.draw(r.lines);
    };
    const done = (intent: Intent): void => {
      if (finished) return;
      finished = true;
      screen?.close();
      resolve(intent);
    };
    const flash = (text: string): void => {
      s.status = text;
      draw();
    };

    const perform = (a: BrowseAction): void => {
      const item = selected(s);
      if (applyAction(s, a, (id) => (hover = id))) return draw();
      switch (a.type) {
        case 'quit':
          return done({ type: 'quit' });
        case 'run':
          if (item && !item.broken && item.kind !== 'toolset') return done({ type: 'run', item, argv: buildArgv(item, s.opts, valuesOf(s, valuesKey(item)), a.dry ?? undefined) });
          return;
        case 'params':
          if (item) return done({ type: 'params', item });
          return;
        case 'copy': {
          if (!item) return;
          const line = commandLine(buildArgv(item, s.opts, valuesOf(s, valuesKey(item))), item.cwd, o.cwd);
          return flash(deps.copy(line) ? c.green('copied: ') + line : c.yellow('no clipboard tool found; the command is shown above'));
        }
        case 'editor':
        case 'reveal': {
          if (!item?.dir) return;
          const target = item.file ?? item.dir;
          const argv = a.type === 'editor' ? editorArgv(target) : revealArgv(target, item.file !== null);
          if (!argv) return flash(c.yellow('no way to open that on this system'));
          flash(c.dim(`opening ${path.basename(target)}...`));
          void deps.launch(argv).then((e) => flash(e ? c.red(e) : c.dim(`opened ${target}`)));
          return;
        }
      }
    };

    screen = openScreen({
      ...(deps.terminal ? { stdin: deps.terminal.stdin, stdout: deps.terminal.stdout } : {}),
      onInput: (e) => {
        const a = actionForInput(s, e, buttons, listHeight);
        if (a) perform(a);
      },
      onResize: draw,
      onTerminate: () => {
        finished = true;
        process.exit(143);
      },
    });
    draw();
  });
}

const onMac = process.platform === 'darwin';

/** `cursor <path>`, which opens a folder or a file in a window. */
export function editorArgv(target: string): string[] {
  return ['cursor', target];
}

/** The file manager on a folder (or showing a file). */
export function revealArgv(target: string, isFile: boolean): string[] | null {
  if (onMac) return isFile ? ['open', '-R', target] : ['open', target];
  if (process.platform === 'linux') return ['xdg-open', isFile ? path.dirname(target) : target];
  return null;
}

export const realDeps = (): BrowseDeps => ({
  pf: selfArgv(),
  runInherit: (argv, cwd) =>
    new Promise((resolve) => {
      const [cmd, ...args] = argv;
      const child = spawn(cmd!, args, { cwd, stdio: 'inherit', env: { ...process.env, PF_IO_BROWSER: '1' } });
      // Ctrl-C belongs to the child while it runs; the browser waits for it.
      const ignore = (): void => undefined;
      process.on('SIGINT', ignore);
      child.on('error', () => {
        process.removeListener('SIGINT', ignore);
        resolve(127);
      });
      child.on('close', (code, signal) => {
        process.removeListener('SIGINT', ignore);
        resolve(code ?? (signal ? 128 : 1));
      });
    }),
  launch: (argv) =>
    new Promise((resolve) => {
      const [cmd, ...args] = argv;
      const child = spawn(cmd!, args, { stdio: 'ignore', detached: true });
      child.on('error', (e) => resolve(`could not start ${cmd}: ${e.message}`));
      child.on('spawn', () => {
        child.unref();
        resolve(null);
      });
    }),
  copy(text) {
    const tools: string[][] = onMac ? [['pbcopy']] : [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['clip.exe']];
    for (const [cmd, ...args] of tools) {
      const r = spawnSync(cmd!, args, { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
      if (!r.error && r.status === 0) return true;
    }
    return false;
  },
  pause: () =>
    new Promise((resolve) => {
      const stdin = process.stdin;
      if (!stdin.isTTY) return resolve();
      process.stderr.write(`\n${err().dim('Press any key to go back to the browser.')}`);
      stdin.setRawMode(true);
      stdin.resume();
      stdin.once('data', () => {
        stdin.setRawMode(false);
        stdin.pause();
        process.stderr.write('\n');
        resolve();
      });
    }),
});

/** Ask for the item's parameters one by one (the terminal prompt; Escape keeps the value). */
export async function askParams(s: BrowserState, item: BrowseItem): Promise<void> {
  const c = err();
  process.stderr.write(`${c.bold(item.title)} ${c.dim('parameters (Enter keeps the value, Esc stops)')}\n`);
  for (const p of item.params) {
    const current = valuesOf(s, valuesKey(item))[p.name] ?? (p.default !== null ? String(p.default) : '');
    const hint = [p.type, p.required ? 'required' : null, p.choices ? p.choices.join('|') : null].filter(Boolean).join(', ');
    const v = await ask(`${p.flag} ${c.dim(`(${hint})`)}${p.help ? c.dim(` ${p.help}`) : ''}`, {
      initial: current,
      validate: (t) => (p.type === 'number' && t !== '' && !Number.isFinite(Number(t)) ? 'a number' : p.choices && t !== '' && !p.choices.includes(t) ? `one of ${p.choices.join(', ')}` : null),
    });
    if (v === null) break;
    setValue(s, valuesKey(item), p.name, v);
  }
}

export interface BrowseSession {
  items: readonly BrowseItem[];
  cwd: string;
  heading: string;
  /** Start options (tests). */
  opts?: Partial<RunOptions>;
}

/**
 * The browser: show the list, run what is chosen on the terminal, come back. Returns the exit code (0). A run's
 * own exit code is shown, not returned: the browser is a menu, so it stays until Quit.
 */
export async function runBrowser(session: BrowseSession, deps: BrowseDeps = realDeps()): Promise<number> {
  const key = historyKey(session.cwd);
  const state = newState(session.items, session.opts, lastMenuChoice(key));
  for (;;) {
    const intent = await browseOnce(state, deps, { cwd: session.cwd, heading: session.heading });
    if (intent.type === 'quit') return 0;
    if (intent.type === 'params') {
      await askParams(state, intent.item);
      state.status = null;
      continue;
    }
    const { item, argv } = intent;
    rememberMenuChoice(key, item.id);
    const c = err();
    process.stderr.write(`${c.dim('$')} ${commandLine(argv, item.cwd, session.cwd)}\n`);
    const code = await deps.runInherit([...deps.pf, ...argv], item.cwd ?? session.cwd);
    state.status = code === 0 ? c.green('done: ') + item.title : c.yellow(`exit ${code}: `) + item.title;
    process.stderr.write(`${code === 0 ? c.green('done') : c.yellow(`exit ${code}`)}\n`);
    await deps.pause();
  }
}

export { listHeightFor };
