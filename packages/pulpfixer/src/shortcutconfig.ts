import type { ShortcutDef } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import { flattenActions, listScratchActions } from '@pulpfixer/kit/scratch-actions';
import { SHORTCUTS, type Shortcut } from './commands/shortcuts.js';

/**
 * Shortcuts that can be configured, on top of the built-in SHORTCUTS:
 *
 *   repo     `shortcuts` in pulpfixer.json
 *   user     `shortcuts` in ~/.pf/config.json
 *   action   `shortcuts` in a scratch action's action.json (they run the action)
 *
 * A configured shortcut never shadows a built-in command, a built-in shortcut or a name that was set
 * by something earlier in that list (repo, then user, then action). It may stand for any pf command or
 * a scratch action, but never for another configured shortcut, so a shortcut cannot loop.
 */

/** Names that stay what they are: every built-in command and the words cli.ts handles itself. */
export function reservedWith(commandNames: Iterable<string>): Set<string> {
  return new Set([...commandNames, 'list', 'ask', 'menu', 'help', 'version', 'cycle', 'c']);
}

export interface SkippedShortcut {
  name: string;
  origin: 'repo' | 'user' | 'action';
  why: string;
}

export interface ShortcutSet {
  /** The built-in shortcuts, then the configured ones that are usable. */
  list: Shortcut[];
  skipped: SkippedShortcut[];
}

const WORD = /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]*$/;

/** A target word that is safe to hand back to pf as an argument (no flags first, no empty word). */
export function targetProblem(target: string[]): string | null {
  if (!target.length) return 'the target is empty';
  if (!WORD.test(target[0]!)) return `"${target[0]}" is not a command name`;
  return null;
}

/** Merge the built-in shortcuts with the repo's, the user's and the scratch actions'. `reserved` is `reservedWith(command names)`. */
export function shortcutSet(ctx: Context, reserved: Set<string>): ShortcutSet {
  const list: Shortcut[] = [...SHORTCUTS.map((s) => ({ ...s, origin: 'builtin' as const }))];
  const skipped: SkippedShortcut[] = [];
  const taken = new Set<string>([...reserved, ...SHORTCUTS.flatMap((s) => s.names)]);
  const configured: { name: string; origin: 'repo' | 'user' | 'action'; def: ShortcutDef }[] = [];
  for (const [name, def] of Object.entries(ctx.config.shortcuts ?? {})) configured.push({ name, origin: 'repo', def });
  for (const [name, def] of Object.entries(ctx.user.shortcuts ?? {})) configured.push({ name, origin: 'user', def });
  const actions = flattenActions(listScratchActions(ctx.repo?.root));
  for (const a of actions) {
    for (const name of a.manifest.shortcuts) configured.push({ name, origin: 'action', def: { target: a.path, summary: a.manifest.summary, group: 'Scratch actions' } });
  }
  // A configured shortcut cannot point at another configured one.
  const configuredNames = new Set(configured.map((c) => c.name));
  const actionNames = new Set(actions.map((a) => a.name));
  for (const { name, origin, def } of configured) {
    if (taken.has(name)) {
      skipped.push({ name, origin, why: reserved.has(name) || SHORTCUTS.some((s) => s.names.includes(name)) ? 'a built-in command or shortcut has this name' : 'an earlier shortcut has this name' });
      continue;
    }
    const bad = targetProblem(def.target);
    if (bad) {
      skipped.push({ name, origin, why: bad });
      continue;
    }
    const first = def.target[0]!;
    if (configuredNames.has(first) && !reserved.has(first) && !actionNames.has(first)) {
      skipped.push({ name, origin, why: `it points at another shortcut ("${first}"): point it at the command itself` });
      continue;
    }
    taken.add(name);
    list.push({
      names: [name],
      target: def.target,
      summary: def.summary ?? `pf ${def.target.join(' ')}`,
      group: def.group ?? (origin === 'action' ? 'Scratch actions' : 'Yours'),
      origin,
    });
  }
  return { list, skipped };
}

/** The shortcut for `name` among the configured ones (never a built-in), or undefined. */
export function findConfiguredShortcut(ctx: Context, name: string, reserved: Set<string>): Shortcut | undefined {
  return shortcutSet(ctx, reserved).list.find((s) => s.origin !== 'builtin' && s.names.includes(name));
}
