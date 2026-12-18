import path from 'node:path';
import type { Context } from '@pulpfixer/kit/context';
import { listTools } from '@pulpfixer/kit/config';
import { detectPackageRepo } from '@pulpfixer/kit/detect/package-repo';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { canUseScreen } from '@pulpfixer/kit/ui/screen';
import { badge, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import { loadSources, type LoadOptions } from './load.js';
import { buildItems, buildRows, commandLine, type BrowseItem, type BrowseSources } from './model.js';
import { runBrowser, type BrowseDeps } from './screen.js';

export * from './model.js';
export { loadSources, parseLibrary } from './load.js';
export { runBrowser, browseOnce } from './screen.js';

export const BROWSE_SCHEMA = 1;

/** The checkout pf runs in, as far as the browser cares: its pipe / query command and custom commands. */
export function hereOf(ctx: Context): BrowseSources['here'] {
  const root = ctx.repo?.root;
  if (!root) return null;
  const pkg = detectPackageRepo(root);
  return {
    root,
    pkg: pkg?.name ?? null,
    commands: [
      ...Object.entries(ctx.config.commands).map(([name, def]) => ({ name, summary: def.description ?? def.run, argv: [name] })),
      ...listTools(ctx.config).map((t) => ({ name: t.path.join(' '), summary: t.cmd.description ?? t.cmd.run, argv: t.path, toolset: t.toolset.join(' ') })),
    ],
  };
}

export function headingOf(ctx: Context, here: BrowseSources['here']): string {
  if (here?.pkg) return `in ${here.pkg}`;
  if (here) return `in ${path.basename(here.root)}`;
  return 'everything pf can run';
}

/** The items as JSON: what `pf io browse --json` prints. */
export function itemsDocument(items: readonly BrowseItem[], cwd: string): unknown {
  return {
    schema: BROWSE_SCHEMA,
    items: items.map((i) => ({
      id: i.id,
      group: i.group,
      kind: i.kind,
      title: i.title,
      summary: i.summary,
      command: commandLine(i.argv, i.cwd, cwd),
      argv: i.argv,
      cwd: i.cwd,
      dir: i.dir,
      writes: i.writes,
      params: i.params.map((p) => ({ name: p.name, flag: p.flag, type: p.type, required: p.required })),
      broken: i.broken,
      source: i.source,
      parent: i.parent,
      depth: i.depth,
    })),
  };
}

function printList(items: readonly BrowseItem[], cwd: string): void {
  const c = out();
  if (!items.length) {
    process.stdout.write(`${c.dim('Nothing to run yet.')} ${c.dim('Make a scratch with')} ${termLine('pf sdk', c)}\n`);
    return;
  }
  const width = Math.min(34, Math.max(...items.map((i) => i.title.length + 2 * i.depth)));
  for (const row of buildRows(items)) {
    if (row.type === 'header') process.stdout.write(`\n${c.bold(row.label)} ${c.dim(String(row.count))}\n`);
    else {
      const i = items[row.index]!;
      const title = `${'  '.repeat(i.depth)}${i.title}`.padEnd(width);
      process.stdout.write(`  ${i.broken ? c.dim(title) : title}  ${c.dim(i.broken ?? i.summary)}${i.writes === true ? c.yellow('  writes') : ''}\n`);
    }
  }
  process.stdout.write(`\n${c.dim(`Run one with pf <name> [pipe]; in a terminal, ${commandLine(['io'], null, cwd)} opens the browser.`)}\n`);
}

const USAGE = 'pf io [browse] [--json] [--plain]';

/**
 * `pf io` in a terminal, and `pf io browse`: everything pf can run, to pick from and run. Without a terminal (or
 * with `--plain`) `pf io browse` prints the same list, `--json` as data. `pf io` alone without a terminal is the
 * adapter list, as before.
 */
export async function browseCommand(ctx: Context, args: string[], deps?: BrowseDeps, load?: Partial<LoadOptions>): Promise<number> {
  const rest = [...args];
  const json = takeFlag(rest, '--json');
  const plain = takeFlag(rest, '--plain', '--no-ui');
  if (rest.length) {
    process.stderr.write(`${badge.error(`unexpected ${rest.join(' ')}`, err())}\n  ${err().dim('usage')} ${termLine(USAGE, err())}\n`);
    return 2;
  }
  const here = hereOf(ctx);
  const screen = !json && !plain && (deps !== undefined || canUseScreen(process.env, args));
  if (screen) process.stderr.write(err().dim('Looking for things to run...'));
  const sources = await loadSources({ cwd: ctx.cwd, here, ...load });
  if (screen) process.stderr.write('\r\x1b[K');
  const items = buildItems(sources);
  if (json) {
    process.stdout.write(`${JSON.stringify(itemsDocument(items, ctx.cwd), null, 2)}\n`);
    return 0;
  }
  if (!screen) {
    printList(items, ctx.cwd);
    return 0;
  }
  return runBrowser({ items, cwd: ctx.cwd, heading: headingOf(ctx, here) }, deps);
}
