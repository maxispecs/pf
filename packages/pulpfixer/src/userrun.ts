import type { Context } from '@pulpfixer/kit/context';
import { findScratchAction } from '@pulpfixer/kit/scratch-actions';
import { err } from '@pulpfixer/kit/ui/palette';
import { badge, termLine } from '@pulpfixer/kit/ui/text';
import { allCommands, findCommand } from './commands/index.js';
import { runCustomPath } from './menu.js';
import { runScratchAction } from './scratch.js';
import { findConfiguredShortcut, reservedWith } from './shortcutconfig.js';

/**
 * Run `argv` the way `pf <argv>` would, for the things a shortcut can stand for: a built-in command, a
 * command of the repo's pulpfixer.json or a scratch action. Null when `argv[0]` is none of them.
 */
export async function runTarget(ctx: Context, argv: string[]): Promise<number | null> {
  const [first, ...rest] = argv;
  if (!first) return null;
  const cmd = findCommand(first);
  if (cmd) return cmd.run(ctx, rest);
  const custom = await runCustomPath(ctx, argv);
  if (custom !== null) return custom;
  const action = findScratchAction(first, ctx.repo?.root);
  if (action) return runScratchAction(ctx, action, rest);
  return null;
}

/**
 * What cli.ts tries after the built-in commands and the repo's own: a configured shortcut (the repo's,
 * yours, an action's), then a scratch action by name. Null when `name` is neither, so pf can say it is unknown.
 */
export async function runConfigured(ctx: Context, name: string, rest: string[]): Promise<number | null> {
  const reserved = reservedWith(allCommands().map((c) => c.name));
  const sc = findConfiguredShortcut(ctx, name, reserved);
  if (sc) {
    const code = await runTarget(ctx, [...sc.target, ...rest]);
    if (code !== null) return code;
    const c = err();
    process.stderr.write(`${badge.error(`pf ${name} stands for ${termLine(`pf ${sc.target.join(' ')}`, c)}, which does not exist here`, c)}\n`);
    return 127;
  }
  const action = findScratchAction(name, ctx.repo?.root);
  if (action) return runScratchAction(ctx, action, rest);
  return null;
}
