/**
 * `parseParams` plus a question for each required flag that was left out, when there is a terminal.
 * `params.ts` stays pure; this one asks.
 */
import { pick } from './ui/picker.js';
import { ask, type AskOptions } from './ui/prompt.js';
import { takeOption } from './util.js';
import { flagName, parseParams, type ParamDef, type ParsedParams } from './params.js';

/** How a missing flag is asked for. Tests install one; pf uses the terminal. */
export interface ParamAsker {
  /** False: return the same error `parseParams` would, without asking. */
  tty: boolean;
  ask(question: string, opts?: AskOptions): Promise<string | null>;
  /** Resolve with one of `choices`, or null when cancelled. */
  pick(title: string, choices: string[]): Promise<string | null>;
}

let installed: ParamAsker | null = null;

/** Install an asker (a test). `null` restores the terminal. */
export function useParamAsker(asker: ParamAsker | null): void {
  installed = asker;
}

function terminalAsker(): ParamAsker {
  return {
    tty: Boolean(process.stdin.isTTY && process.stderr.isTTY),
    ask,
    pick: (title, choices) => pick(title, choices.map((c) => ({ label: c, value: c }))),
  };
}

const askerNow = (): ParamAsker => installed ?? terminalAsker();

/** The flag is already on the command line (with a value, or bare, which is its own error). */
function flagPresent(args: string[], flag: string): boolean {
  if (takeOption([...args], flag) !== undefined) return true;
  return args.includes(flag);
}

/** Required flags with no value and no default. Booleans are skipped: a flag is not something to type. */
function missingRequired(defs: Record<string, ParamDef> | undefined, args: string[]): [string, ParamDef][] {
  const out: [string, ParamDef][] = [];
  for (const [key, def] of Object.entries(defs ?? {})) {
    if (!def.required || def.default !== undefined || def.type === 'boolean') continue;
    if (flagPresent(args, flagName(key))) continue;
    out.push([key, def]);
  }
  return out;
}

function question(flag: string, def: ParamDef): string {
  return def.help ? `${flag} (${def.help})` : flag;
}

/**
 * Read the flags out of `args` (consumed, as `parseParams` does). Where a required flag was left out
 * and there is a terminal, ask for it: a pick when it has `choices`, a line otherwise. A boolean is
 * never asked. Without a terminal, or when the user cancels, the result is the same error `parseParams` gives.
 */
export async function parseParamsInteractive(
  defs: Record<string, ParamDef> | undefined,
  args: string[],
  asker: ParamAsker = askerNow(),
): Promise<ParsedParams> {
  const snapshot = [...args];
  const first = parseParams(defs, [...snapshot]);
  if (!('error' in first)) {
    parseParams(defs, args);
    return first;
  }
  const missing = asker.tty ? missingRequired(defs, snapshot) : [];
  if (!missing.length) return first;

  const extra: string[] = [];
  for (const [key, def] of missing) {
    const flag = flagName(key);
    const q = question(flag, def);
    let value: string | null;
    if (def.choices?.length) {
      value = await asker.pick(q, def.choices);
    } else if (def.type === 'number') {
      value = await asker.ask(q, {
        validate: (v) => (v.trim() !== '' && Number.isFinite(Number(v)) ? null : `${flag} must be a number`),
      });
    } else {
      value = await asker.ask(q, { validate: (v) => (v.trim() ? null : `${flag} is required`) });
    }
    if (value === null) return first;
    extra.push(flag, value.trim());
  }
  const again = parseParams(defs, [...snapshot, ...extra]);
  if (!('error' in again)) parseParams(defs, args);
  return again;
}
