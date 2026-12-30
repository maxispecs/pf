import type { Command } from '@pulpfixer/kit/types';
import { err } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { CYCLE_USAGE, findCheckout, runDevCycle } from '../devcycle.js';

/**
 * `pf c` / `pf cycle`: the dev cycle (`./pf cycle`) for the pulpfixer checkout, also from the global pf.
 * Outside that checkout, a repo's own `cycle` command (pulpfixer.json) runs instead.
 */
function cycleCommand(name: string): Command {
  return {
    name,
    summary: 'Dev cycle: bump, publish, update (the pulpfixer checkout, or this repo\'s cycle command)',
    group: 'Tools',
    hidden: true, // only meaningful in one repo: keep it out of the help everywhere else (the ./pf menu lists it)
    usage: `pf ${name} [--yes] [--dry-run]  (pulpfixer checkout, or the repo's cycle command)`,
    async run(ctx, args) {
      const root = findCheckout(ctx.workdir);
      if (!root) {
        if (ctx.config.commands.cycle) {
          const { runCustom } = await import('../menu.js');
          return runCustom(ctx, 'cycle', args);
        }
        const c = err();
        process.stderr.write(
          `${badgeLabel('error', c)} pf ${name} only works inside the pulpfixer checkout (it runs ${termLine(CYCLE_USAGE, c)}).\n`,
        );
        return 1;
      }
      return runDevCycle(root, args);
    },
  };
}

export const cycleCommands: Command[] = [cycleCommand('c'), cycleCommand('cycle')];
