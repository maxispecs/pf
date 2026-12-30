import fs from 'node:fs/promises';
import { countText, greet, table } from './lib.js';

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const stdio: Io = {
  out: (text) => void process.stdout.write(`${text}\n`),
  err: (text) => void process.stderr.write(`${text}\n`),
};

const USAGE = `Usage: pnpm start <command> [args]   ({{name}})

  hello [name]        say hello (pf hello [name] runs this)
  count <file...>     lines, words and characters of each file
  help                this list`;

/** The sample commands. Returns the exit code: 0 done, 1 failed, 2 usage. */
export async function main(args: string[], io: Io = stdio): Promise<number> {
  const [command, ...rest] = args;
  switch (command) {
    case 'hello':
      io.out(greet(rest.join(' ')));
      return 0;
    case 'count': {
      if (!rest.length) return (io.err('count needs at least one file'), 2);
      const rows = [];
      for (const file of rest) {
        try {
          rows.push({ file, ...countText(await fs.readFile(file, 'utf8')) });
        } catch (e) {
          io.err(`${file}: ${e instanceof Error ? e.message : String(e)}`);
          return 1;
        }
      }
      io.out(table(rows));
      return 0;
    }
    case undefined:
    case 'help':
    case '--help':
      io.out(USAGE);
      return 0;
    default:
      io.err(`unknown command "${command}"\n\n${USAGE}`);
      return 2;
  }
}
