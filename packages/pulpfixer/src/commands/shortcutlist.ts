import { GROUPS, type Command } from '@pulpfixer/kit/types';
import { out, type Palette } from '@pulpfixer/kit/ui/palette';
import { h2, termLine } from '@pulpfixer/kit/ui/text';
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

/**
 * The shortcuts grouped by niche (Agent, Develop, Docs & deploy, ...), in the order of `GROUPS`,
 * as `pf r  pf dev  Run the repo` rows with aligned columns. Pure: returns the lines.
 */
export function shortcutLines(shortcuts: Shortcut[] = SHORTCUTS, c: Palette = out(), filter = ''): string[] {
  const list = filter ? shortcuts.filter((s) => matches(s, filter)) : shortcuts;
  if (!list.length) return [];
  const short = (s: Shortcut) => s.names.map((n) => `pf ${n}`).join(', ');
  const full = (s: Shortcut) => `pf ${s.target.join(' ')}`;
  const shortW = Math.max(...list.map((s) => short(s).length));
  const fullW = Math.max(...list.map((s) => full(s).length));
  const lines: string[] = [];
  // The built-in groups in their order, then the groups configured shortcuts bring (`Yours`, `Scratch actions`).
  const groups = [...GROUPS, ...new Set(list.map((s) => s.group).filter((g) => !(GROUPS as readonly string[]).includes(g)))];
  for (const g of groups) {
    const inGroup = list.filter((s) => s.group === g);
    if (!inGroup.length) continue;
    if (lines.length) lines.push('');
    lines.push(h2(g, c));
    for (const s of inGroup) {
      // Several names for one target are listed together: `pf up, pf put`.
      const names = s.names.map((n) => termLine(`pf ${n}`, c)).join(c.dim(', '));
      const gap = ' '.repeat(shortW - short(s).length);
      const mark = originMark(s);
      lines.push(`  ${names}${gap}  ${c.dim('=')} ${termLine(full(s), c)}${' '.repeat(fullW - full(s).length)}  ${s.summary}${mark ? c.dim(`  ${mark}`) : ''}`);
    }
  }
  return lines;
}

export const shortcutsCommand: Command = {
  name: 'shortcuts',
  summary: 'List the shortcuts (pf s), grouped by what they are for',
  group: 'Help',
  usage: 'pf shortcuts [filter]',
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
    w(`${c.bold('Shortcuts')}  ${c.dim('a short name for a full command; extra args pass through:')} ${termLine('pf ds --dry-run', c)}\n`);
    for (const l of lines) w(l);
    for (const k of set.skipped) w(`${c.yellow('!')} ${c.dim(`shortcut "${k.name}" (${k.origin}) is not used: ${k.why}`)}`);
    w(`\n${termLine('pf shortcut add', c)} ${c.dim('makes your own,')} ${termLine('pf help', c)} ${c.dim('shows every command and option.')}`);
    return 0;
  },
};
