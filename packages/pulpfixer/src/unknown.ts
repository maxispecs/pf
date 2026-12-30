import { SHORT_NAME } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import { err } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { ask } from '@pulpfixer/kit/ui/prompt';
import { termLine } from '@pulpfixer/kit/ui/text';
import { actionNameProblem, newAction } from './commands/action.js';
import { addShortcut, shortcutNameProblem } from './commands/shortcut.js';

type Offer = 'shortcut' | 'action' | 'no';

/**
 * After an unknown command (Travolta and the error are already printed): suggest making `pf <name>` real.
 * In a terminal it asks (shortcut for an existing command, a new scratch action, or no); without one it
 * only prints how. Returns an exit code when something was created (0, or the failure of creating it),
 * null when nothing was, so the caller keeps its "unknown command" exit code.
 */
export async function suggestCreate(ctx: Context, name: string): Promise<number | null> {
  const c = err();
  // A flag, a path or a name pf could never take is not a command someone meant to create.
  if (!SHORT_NAME.test(name) || (await actionNameProblem(ctx, name)) || (await shortcutNameProblem(ctx, name))) return null;
  if (!(process.stdin.isTTY && process.stderr.isTTY)) {
    process.stderr.write(
      `${c.dim('Want it to exist?')} ${termLine(`pf shortcut add ${name} <command>`, c)} ${c.dim('or')} ${termLine(`pf action new ${name}`, c)}\n`,
    );
    return null;
  }
  const offer = await pick<Offer>(
    `Make pf ${name} something?`,
    [
      { value: 'shortcut', label: 'A shortcut', hint: `pf ${name} runs a pf command you name` },
      { value: 'action', label: 'A scratch action', hint: `a script, pipes or queries of your own, run by pf ${name}` },
      { value: 'no', label: 'No' },
    ],
    { search: false, initial: 'no' },
  );
  if (!offer || offer === 'no') return null;
  if (offer === 'action') return newAction(ctx, [name]);
  const target = await ask(`pf ${name} runs pf`, { placeholder: 'deploy staging', validate: (v) => (v ? null : 'a command is required') });
  if (target === null) return null;
  return addShortcut(ctx, { name, target: target.split(/\s+/) });
}
