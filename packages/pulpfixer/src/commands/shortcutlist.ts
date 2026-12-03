import { GROUPS, type Command } from '@pulpfixer/kit/types';
import { out, type Palette } from '@pulpfixer/kit/ui/palette';
import { pick, type PickItem } from '@pulpfixer/kit/ui/picker';
import { h2, termLine } from '@pulpfixer/kit/ui/text';
import { interactive } from '@pulpfixer/kit/util';
import { reservedWith, shortcutSet } from '../shortcutconfig.js';
import { SHORTCUTS, type Shortcut } from './shortcuts.js';

/** The mark after a configured shortcut: where it comes from. Built-in ones have none. */
const ORIGIN_MARK: Record<string, string> = { repo: '(repo)', user: '(yours)', action: '(action)' };
export const originMark = (s: Shortcut): string => ORIGIN_MARK[s.origin ?? 'builtin'] ?? '';

/** Plain-text padding: measure before painting, so colors never skew the columns. */
const pad = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - s.length));

/** A shortcut matches a filter when the text is in a name, its target, its summary or its group. */
function matches(s: Shortcut, filter: string): boolean {
  const q = filter.toLowerCase();
  return [...s.names, s.target.join(' '), s.summary, s.group].some((x) => x.toLowerCase().includes(q));
}

/** The three columns of a row: the short names (`il, install-local`), the full command (`install local`), the summary. */
const shortOf = (s: Shortcut) => s.names.join(', ');
const fullOf = (s: Shortcut) => s.target.join(' ');

/** Shortcuts in the order of the groups: the built-in groups first, then the ones configured shortcuts bring. */
export function orderedShortcuts(list: Shortcut[]): Shortcut[] {
  const groups = [...GROUPS, ...new Set(list.map((s) => s.group).filter((g) => !(GROUPS as readonly string[]).includes(g)))];
  return groups.flatMap((g) => list.filter((s) => s.group === g));
}

/**
 * The shortcuts grouped by niche (Agent, Develop, Docs & deploy, ...), in the order of `GROUPS`,
 * as `r  dev  Run the repo` rows (letter, full word, description) with aligned columns. Pure: returns the lines.
 */
export function shortcutLines(shortcuts: Shortcut[] = SHORTCUTS, c: Palette = out(), filter = ''): string[] {
  const list = filter ? shortcuts.filter((s) => matches(s, filter)) : shortcuts;
  if (!list.length) return [];
  const shortW = Math.max(...list.map((s) => shortOf(s).length));
  const fullW = Math.max(...list.map((s) => fullOf(s).length));
  const lines: string[] = [];
  // The built-in groups in their order, then the groups configured shortcuts bring (`Yours`, `Scratch actions`).
  const groups = [...GROUPS, ...new Set(list.map((s) => s.group).filter((g) => !(GROUPS as readonly string[]).includes(g)))];
  for (const g of groups) {
    const inGroup = list.filter((s) => s.group === g);
    if (!inGroup.length) continue;
    if (lines.length) lines.push('');
    lines.push(h2(g, c));
    for (const s of inGroup) {
      // Several names for one target are listed together: `up, put`.
      const names = s.names.map((n) => c.boldBrand(n)).join(c.dim(', '));
      const gap = ' '.repeat(shortW - shortOf(s).length);
      const mark = originMark(s);
      lines.push(`  ${names}${gap}  ${c.green(fullOf(s))}${' '.repeat(fullW - fullOf(s).length)}  ${s.summary}${mark ? c.dim(`  ${mark}`) : ''}`);
    }
  }
  return lines;
}

/** Picker rows: `letter  full word` as the label, the description (and origin mark) as the dim hint. */
export function shortcutItems(list: Shortcut[]): PickItem<Shortcut>[] {
  const shortW = Math.max(0, ...list.map((s) => shortOf(s).length));
  const fullW = Math.max(0, ...list.map((s) => fullOf(s).length));
  return list.map((s) => {
    const mark = originMark(s);
    return {
      value: s,
      label: `${pad(shortOf(s), shortW)}  ${pad(fullOf(s), fullW)}`,
      hint: `${s.summary}${mark ? `  ${mark}` : ''}`,
      group: s.group,
    };
  });
}

export const shortcutsCommand: Command = {
  name: 'shortcuts',
  summary: 'Pick a shortcut to run (pf s); a plain list without a terminal or with --list',
  group: 'Help',
  usage: 'pf shortcuts [filter] [--list]',
  async run(ctx, args) {
    const c = out();
    const filter = args.filter((a) => !a.startsWith('-')).join(' ');
    // Loaded here, not at the top: the command table imports this file.
    const { allCommands } = await import('./index.js');
    const set = shortcutSet(ctx, reservedWith(allCommands().map((x) => x.name)));
    const lines = shortcutLines(set.list, c, filter);
    const w = (s: string) => process.stdout.write(s + '\n');
    if (!lines.length) {
      w(`No shortcut matches "${filter}". ${termLine('pf shortcuts', c)} lists them all.`);
      return 1;
    }
    // In a terminal: pick one with the arrow keys, enter runs it, esc leaves.
    if (interactive() && !args.includes('--list')) {
      const list = (filter ? set.list.filter((s) => matches(s, filter)) : set.list);
      const items = shortcutItems(orderedShortcuts(list));
      const chosen = await pick<Shortcut>('Shortcuts', items, {
        search: true,
        groupNames: false,
        footer: 'type to filter · ↑/↓ move · enter run · esc exit',
        trailer: set.skipped.map((k) => `  ${c.yellow('!')} ${c.dim(`shortcut "${k.name}" (${k.origin}) is not used: ${k.why}`)}`),
      });
      if (!chosen) return 0;
      const { runTarget } = await import('../userrun.js');
      const code = await runTarget(ctx, chosen.target);
      if (code === null) {
        process.stderr.write(`pf ${chosen.names[0]} stands for ${termLine(`pf ${fullOf(chosen)}`, c)}, which does not exist here\n`);
        return 127;
      }
      return code;
    }
    w(`${c.bold('Shortcuts')}  ${c.dim('a short name for a full command; extra args pass through:')} ${termLine('pf ds --dry-run', c)}\n`);
    for (const l of lines) w(l);
    for (const k of set.skipped) w(`${c.yellow('!')} ${c.dim(`shortcut "${k.name}" (${k.origin}) is not used: ${k.why}`)}`);
    w(`\n${termLine('pf shortcut add', c)} ${c.dim('makes your own,')} ${termLine('pf help', c)} ${c.dim('shows every command and option.')}`);
    return 0;
  },
};
