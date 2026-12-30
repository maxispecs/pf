import { SHORT_NAME, setRepoConfigSection, setUserConfigSection, type ShortcutDef } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import { findScratchAction } from '@pulpfixer/kit/scratch-actions';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { ask } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, h2, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { reservedWith, shortcutSet, targetProblem } from '../shortcutconfig.js';
import { SHORTCUTS } from './shortcuts.js';

/**
 * `pf shortcut`: your own short names.
 *
 *   pf shortcut [list]                           the shortcuts you and this repo defined
 *   pf shortcut add <name> <command...> [--summary <text>] [--repo] [--dry-run]
 *   pf shortcut remove <name> [--repo] [--dry-run]
 *
 * `pf <name> [args]` then runs `pf <command...> [args]`. Yours are saved in ~/.pf/config.json, a repo's
 * (`--repo`) in its pulpfixer.json. A name that a built-in command or shortcut has is refused.
 */

const USAGE = `Usage:
  pf shortcut [list]                              the shortcuts you and this repo defined
  pf shortcut add <name> <command...> [--summary <text>] [--repo] [--dry-run]
                                                  pf <name> runs pf <command...> (extra args pass through)
  pf shortcut remove <name> [--repo] [--dry-run]`;

const fail = (msg: string, code = 1): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${msg}\n`);
  return code;
};

async function reservedNames(): Promise<Set<string>> {
  // Loaded here, not at the top: the command table imports this file.
  const { allCommands } = await import('./index.js');
  return reservedWith(allCommands().map((c) => c.name));
}

/** Why `name` cannot be a new shortcut, or null. */
export async function shortcutNameProblem(ctx: Context, name: string): Promise<string | null> {
  if (!SHORT_NAME.test(name)) return `"${name}" is not a usable name (lowercase letters, digits and dashes, starting with a letter)`;
  const reserved = await reservedNames();
  if (reserved.has(name) || SHORTCUTS.some((s) => s.names.includes(name))) return `"${name}" is a built-in command or shortcut`;
  if (findScratchAction(name, ctx.repo?.root)) return `"${name}" is already a scratch action`;
  return null;
}

/** Why `target` does not name something pf can run, or null. */
export async function shortcutTargetProblem(ctx: Context, target: string[]): Promise<string | null> {
  const bad = targetProblem(target);
  if (bad) return bad;
  const first = target[0]!;
  const reserved = await reservedNames();
  if (reserved.has(first) || SHORTCUTS.some((s) => s.names.includes(first)) || ctx.config.commands[first] || ctx.config.toolsets?.[first] || findScratchAction(first, ctx.repo?.root)) return null;
  const set = shortcutSet(ctx, reserved);
  if (set.list.some((s) => s.origin !== 'builtin' && s.names.includes(first))) return `"${first}" is itself a shortcut: point at the command it stands for`;
  return `pf has no command, repo command or scratch action named "${first}"`;
}

/** Save a shortcut for the user, or for the repo. Returns an exit code. */
export async function addShortcut(
  ctx: Context,
  opts: { name: string; target: string[]; summary?: string; repo?: boolean; dryRun?: boolean },
): Promise<number> {
  const c = err();
  const bad = (await shortcutNameProblem(ctx, opts.name)) ?? (await shortcutTargetProblem(ctx, opts.target));
  if (bad) return fail(bad, 2);
  if (opts.repo && !ctx.repo) return fail('--repo needs a repo. Run it inside a project directory.', 2);
  const def: ShortcutDef = { target: opts.target, ...(opts.summary ? { summary: opts.summary } : {}) };
  const where = opts.repo ? 'pulpfixer.json' : '~/.pf/config.json';
  const existing = opts.repo ? ctx.config.shortcuts?.[opts.name] : ctx.user.shortcuts?.[opts.name];
  const r = opts.repo
    ? setRepoConfigSection(ctx.repo!.root, 'shortcuts', { [opts.name]: def }, { dryRun: opts.dryRun })
    : setUserConfigSection('shortcuts', { [opts.name]: def }, { dryRun: opts.dryRun });
  if (!r.ok) return fail(r.error);
  const line = `${termLine(`pf ${opts.name}`, c)} ${c.dim('=')} ${termLine(`pf ${opts.target.join(' ')}`, c)}`;
  process.stderr.write(
    r.changed
      ? `${opts.dryRun ? 'would save' : existing ? 'updated' : 'saved'} ${line} ${c.dim(`in ${where}`)}\n`
      : `${line} ${c.dim(`is already in ${where}`)}\n`,
  );
  return 0;
}

async function remove(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const repo = takeFlag(rest, '--repo');
  const [name, ...extra] = rest;
  if (!name || extra.length) return fail(`name one shortcut: pf shortcut remove <name> [--repo]\n${USAGE}`, 2);
  const inRepo = Boolean(ctx.config.shortcuts?.[name]);
  const inUser = Boolean(ctx.user.shortcuts?.[name]);
  const fromRepo = repo || (!inUser && inRepo);
  if (fromRepo ? !inRepo : !inUser) {
    return fail(`no ${repo ? 'repo ' : ''}shortcut "${name}" to remove. ${termLine('pf shortcut', err())} lists them.`);
  }
  if (fromRepo && !ctx.repo) return fail('--repo needs a repo.', 2);
  const r = fromRepo
    ? setRepoConfigSection(ctx.repo!.root, 'shortcuts', { [name]: undefined }, { dryRun })
    : setUserConfigSection('shortcuts', { [name]: undefined }, { dryRun });
  if (!r.ok) return fail(r.error);
  process.stderr.write(`${dryRun ? 'would remove' : 'removed'} ${termLine(`pf ${name}`, err())} ${err().dim(`from ${fromRepo ? 'pulpfixer.json' : '~/.pf/config.json'}`)}\n`);
  return 0;
}

async function list(ctx: Context, json: boolean): Promise<number> {
  const set = shortcutSet(ctx, await reservedNames());
  const mine = set.list.filter((s) => s.origin && s.origin !== 'builtin');
  if (json) {
    process.stdout.write(
      JSON.stringify({ shortcuts: mine.map((s) => ({ name: s.names[0], target: s.target, summary: s.summary, origin: s.origin })), skipped: set.skipped }, null, 2) + '\n',
    );
    return 0;
  }
  const c = out();
  const w = (s: string) => process.stdout.write(s + '\n');
  if (!mine.length) {
    w(`No shortcuts of your own yet. ${termLine('pf shortcut add <name> <command...>', c)} makes one, ${termLine('pf s', c)} lists the built-in ones.`);
  } else {
    w(h2('Your shortcuts', c));
    const width = Math.max(...mine.map((s) => `pf ${s.names[0]}`.length));
    for (const s of mine) {
      const short = `pf ${s.names[0]}`;
      w(`  ${termLine(short, c)}${' '.repeat(width - short.length)}  ${c.dim('=')} ${termLine(`pf ${s.target.join(' ')}`, c)}  ${c.dim(`(${s.origin})`)}`);
    }
  }
  for (const k of set.skipped) w(`${c.yellow('!')} ${c.dim(`"${k.name}" (${k.origin}) is not used: ${k.why}`)}`);
  return 0;
}

export const shortcutCommand: Command = {
  name: 'shortcut',
  summary: 'Make, list and remove your own shortcuts',
  group: 'Tools',
  usage: 'pf shortcut [list|add <name> <command...>|remove <name>] [--repo] [--dry-run]',
  async run(ctx, args) {
    const rest = [...args];
    const sub = rest[0] && !rest[0].startsWith('-') ? rest.shift()! : 'list';
    if (sub === 'help' || args.includes('--help') || args.includes('-h')) return (process.stdout.write(USAGE + '\n'), 0);
    if (sub === 'list') return list(ctx, takeFlag(rest, '--json'));
    if (sub === 'remove' || sub === 'rm') return remove(ctx, rest);
    if (sub !== 'add') return fail(`unknown argument "${sub}"\n${USAGE}`, 2);

    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const repo = takeFlag(rest, '--repo');
    const summary = takeOption(rest, '--summary');
    let name = rest.shift();
    let target = rest;
    if (!name) {
      if (!(process.stdin.isTTY && process.stderr.isTTY)) return fail(`name the shortcut and its command: pf shortcut add <name> <command...>\n${USAGE}`, 2);
      const asked = await ask('Shortcut name', { validate: (v) => (v ? null : 'a name is required') });
      if (asked === null) return 130;
      name = asked;
    }
    if (!target.length) {
      if (!(process.stdin.isTTY && process.stderr.isTTY)) return fail(`what does "${name}" run? pf shortcut add ${name} <command...>`, 2);
      const asked = await ask(`pf ${name} runs pf`, { placeholder: 'deploy staging', validate: (v) => (v ? null : 'a command is required') });
      if (asked === null) return 130;
      target = asked.split(/\s+/);
    }
    return addShortcut(ctx, { name, target, ...(summary ? { summary } : {}), repo, dryRun });
  },
};
