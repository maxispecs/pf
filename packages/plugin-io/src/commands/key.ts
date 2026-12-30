import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { badge, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import { createKey, importKey, keyEnvName, keysDir, listKeys, removeKey } from '../anon/keys.js';
import { IoError } from '../errors.js';

export const KEY_USAGE = 'pf io key [list [--json] | create <name> | import <name> | remove <name> [--yes]]';

const say = (s: string): void => void process.stderr.write(s + '\n');
const usageError = (msg: string): number => {
  say(`${badge.error(msg, err())}\n  ${err().dim('usage')} ${termLine(KEY_USAGE, err())}`);
  return 2;
};
const fail = (e: unknown): number => {
  const c = err();
  const hint = e instanceof IoError ? e.hint : undefined;
  say(`${badge.error(e instanceof Error ? e.message : String(e), c)}${hint ? `\n  ${c.dim('try')} ${termLine(hint, c)}` : ''}`);
  return 1;
};

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

/**
 * `pf io key`: the keys of the anonymization rules. A key is made here, shown only as a fingerprint, and
 * never printed. `import` reads the key from stdin (so it never sits in a shell history or `ps`).
 */
export async function keyCommand(args: string[]): Promise<number> {
  const rest = [...args];
  const json = takeFlag(rest, '--json');
  const yes = takeFlag(rest, '--yes', '-y');
  const sub = rest.shift() ?? 'list';
  const c = err();

  try {
    if (sub === 'list') {
      if (rest.length) return usageError(`unexpected ${rest.join(' ')}`);
      const keys = listKeys();
      if (json) {
        process.stdout.write(JSON.stringify(keys, null, 2) + '\n');
        return 0;
      }
      if (keys.length === 0) {
        process.stdout.write(`${out().dim('No anonymization keys.')}\n`);
        say(`${c.dim('Make one:')} ${termLine('pf io key create <name>', c)}`);
        return 0;
      }
      process.stdout.write(table(['key', 'fingerprint', 'from'], keys.map((k) => [k.name, k.fingerprint, k.source]), out()) + '\n');
      say(c.dim(`Keys live in ${keysDir()}. ${keyEnvName('<name>')} replaces a key file (CI).`));
      return 0;
    }

    if (sub === 'create' || sub === 'import' || sub === 'remove') {
      const name = rest.shift();
      if (!name) return usageError(`${sub} needs a key name`);
      if (rest.length) return usageError(`unexpected ${rest.join(' ')}`);

      if (sub === 'create') {
        const fp = createKey(name);
        say(`${badge.success(`created the key "${name}"`, c)} ${c.dim(`fingerprint ${fp}`)}`);
        say(c.dim('Keep a copy to anonymize the same way on another machine: the key is never shown. Share it with `pf io key import` from a safe place.'));
        return 0;
      }

      if (sub === 'import') {
        if (process.stdin.isTTY) return usageError('import reads the key from stdin: pipe it in (the key is never taken from an argument)');
        const fp = importKey(name, await readStdin());
        say(`${badge.success(`imported the key "${name}"`, c)} ${c.dim(`fingerprint ${fp}`)}`);
        return 0;
      }

      if (!yes && !(await confirm(`Remove the key "${name}"? Fakes made with it can no longer be reproduced.`, false, { flag: '--yes' }))) {
        say(c.dim('nothing was removed'));
        return 1;
      }
      if (!removeKey(name)) {
        say(badge.error(`no key "${name}"`, c));
        return 1;
      }
      say(badge.success(`removed the key "${name}"`, c));
      return 0;
    }

    return usageError(`unknown key command "${sub}"`);
  } catch (e) {
    return fail(e);
  }
}
