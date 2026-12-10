import type { Context } from '@pulpfixer/kit/context';
import { formatCmd, runCmd, shellCmd, withArgs } from '@pulpfixer/kit/exec';
import { CommandFailed, runCmdMonitored } from '@pulpfixer/kit/run-command';
import { runSession, sessionExit, wantsView } from '@pulpfixer/kit/run-monitor';
import { actionLabel, listScratchActions, type ScratchAction } from '@pulpfixer/kit/scratch-actions';
import type { Command, Entry } from '@pulpfixer/kit/types';
import { err } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { interactive, takeFlag } from '@pulpfixer/kit/util';
import { printList, runMenu } from './menu.js';
import { loadActionPackage } from './plugins/own.js';

/** The group the main menu gives scratch actions, after the repo's own block. */
export const SCRATCH_GROUP = 'Scratch actions';

/** What a script sees besides the environment it inherited. */
export function scriptEnv(ctx: Context, action: ScratchAction): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PF_ACTION: action.name,
    PF_ACTION_DIR: action.dir,
    PF_CWD: ctx.cwd,
    ...(ctx.repo ? { PF_REPO_ROOT: ctx.repo.root } : {}),
  };
}

/** The command a bundle exposes for `pf <action> [args]`: the one named like the action, else the only one. */
function pickCommand(action: ScratchAction, commands: Command[], args: string[]): { cmd: Command; rest: string[] } | null {
  const named = commands.find((c) => c.name === action.name) ?? (commands.length === 1 ? commands[0] : undefined);
  if (named) return { cmd: named, rest: args };
  const first = args[0];
  const hit = first ? commands.find((c) => c.name === first) : undefined;
  return hit ? { cmd: hit, rest: args.slice(1) } : null;
}

/**
 * Run a scratch action. A script runs in its folder (`PF_CWD`, `PF_REPO_ROOT`, `PF_ACTION_DIR` in its
 * environment); `--dry-run` / `-n` are pf's and only print the command. On a terminal a script runs inside
 * the run view (its output goes to the log, its standard input is closed, Cancel stops it); a script that
 * has to read the keyboard says `"interactive": true` in its manifest, and `--plain` turns the view off for
 * any: both keep the plain terminal passthrough. A bundle is imported once its folder is trusted and its
 * command gets the arguments (so `--dry-run` reaches the pipe).
 */
export async function runScratchAction(ctx: Context, action: ScratchAction, args: string[]): Promise<number> {
  const c = err();
  const m = action.manifest;
  if (m.run) {
    const rest = [...args];
    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const plain = takeFlag(rest, '--plain', '--no-ui');
    const cmd = withArgs(shellCmd(m.run, action.dir), rest);
    const env = scriptEnv(ctx, action);
    if (dryRun || plain || m.interactive || !wantsView({})) return runCmd(cmd, { base: action.dir, dryRun, env });
    const session = await runSession({
      title: action.name,
      canPause: false,
      isCommand: true,
      start: async ({ monitor, dryRun: dry }) => {
        // "Run as dry run" in the view only shows the command, as --dry-run does.
        if (dry) {
          monitor.log(`${c.dim('would run')} ${formatCmd(cmd, action.dir)}`);
          return;
        }
        await runCmdMonitored(cmd, { monitor, env, base: action.dir });
      },
    });
    if (session.ok) return 0;
    if (session.cancelled) {
      process.stderr.write(`${c.dim(`${action.name} was cancelled`)}\n`);
      return sessionExit(session);
    }
    const e = session.error;
    if (e instanceof CommandFailed) {
      process.stderr.write(`${badgeLabel('error', c)} ${e.message}\n`);
      return e.code;
    }
    process.stderr.write(`${badgeLabel('error', c)} ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  const plugin = await loadActionPackage(action);
  if (!plugin) return 1;
  const picked = pickCommand(action, plugin.commands, args);
  if (picked) return picked.cmd.run(ctx, picked.rest);
  const names = plugin.commands.map((x) => x.name);
  if (args[0] === undefined || args[0] === 'list' || args[0] === 'help') {
    process.stdout.write(`${action.name}: ${m.summary}\n${names.map((n) => `  pf ${action.name} ${n}`).join('\n')}\n`);
    return 0;
  }
  process.stderr.write(`${badgeLabel('error', c)} ${termLine(`pf ${action.name}`, c)} has no command "${args[0]}". It has: ${names.join(', ')}\n`);
  return 2;
}

/** The entries a bundle shows in its own menu: its `own` entries, else its `entries`, else one per command. */
export function bundleEntries(ctx: Context, action: ScratchAction, plugin: { commands: Command[]; own?: (c: Context) => Entry[]; entries?: (c: Context) => Entry[] }): Entry[] {
  try {
    // With several commands the entries' `pf <command> ...` is really `pf <action> <command> ...`.
    const fix = (list: Entry[]): Entry[] =>
      plugin.commands.length > 1 ? list.map((e) => (e.cli ? { ...e, cli: e.cli.replace(/^pf /, `pf ${action.name} `) } : e)) : list;
    const own = plugin.own?.(ctx);
    if (own?.length) return fix(own);
    const entries = plugin.entries?.(ctx);
    if (entries?.length) return fix(entries);
  } catch {
    // a broken bundle falls back to its commands
  }
  return plugin.commands.map((cmd) => ({
    name: cmd.name,
    summary: cmd.summary,
    group: action.manifest.group ?? 'Tools',
    cli: cmd.usage,
    run: () => cmd.run(ctx, []),
  }));
}

/** A bundle from the menu: a submenu of its pipes and queries (a list without a terminal). */
async function openBundle(ctx: Context, action: ScratchAction): Promise<number> {
  const plugin = await loadActionPackage(action);
  if (!plugin) return 1;
  const entries = bundleEntries(ctx, action, plugin);
  if (!interactive()) {
    printList(ctx, entries, action.name);
    return 0;
  }
  return runMenu(ctx, { entries, title: `${action.name}: what do you want to run?`, heading: action.name, historyKey: `action:${action.dir}` });
}

/** One menu entry for an action. Reading the manifest is all it takes: nothing is imported until it is chosen. */
export function scratchEntry(ctx: Context, a: ScratchAction): Entry {
  return {
    name: a.name,
    summary: a.manifest.summary,
    group: a.manifest.group ?? SCRATCH_GROUP,
    origin: 'scratch',
    kind: a.kind,
    detail: actionLabel(a),
    cli: `pf ${a.name}`,
    id: `scratch:${a.name}`,
    argv: [a.name],
    icon: a.manifest.icon ?? (a.kind === 'script' ? 'terminal' : 'package'),
    featured: a.manifest.featured ?? false,
    ...(a.manifest.when ? { when: a.manifest.when } : {}),
    run: () => (a.manifest.package ? openBundle(ctx, a) : runScratchAction(ctx, a, [])),
  };
}

/** Every scratch action for this context (the repo's, then the global ones), as menu entries. */
export function scratchEntries(ctx: Context): Entry[] {
  return listScratchActions(ctx.repo?.root).map((a) => scratchEntry(ctx, a));
}
