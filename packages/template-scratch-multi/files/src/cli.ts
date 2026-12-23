import fs from 'node:fs/promises';
import { cleanLines, countText, greet, listing, pack, table } from './lib.js';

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
  fetch list [dir]    the files of a folder (pf data fetch list)
  fetch read <file>   print a file (pf data fetch read)
  clean <file>        trim, drop blank and repeated lines (pf data clean)
  pack <file>         lines, words and the longest line of the cleaned file (pf data pack)
  help                this list

The pf toolset "data" in pulpfixer.json runs fetch, clean and pack: pf data, pf data fetch list.`;

async function readText(file: string | undefined, io: Io): Promise<string | number> {
  if (!file) return (io.err('this command needs a file'), 2);
  try {
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    io.err(`${file}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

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
    case 'fetch': {
      const [what, arg] = rest;
      if (what === 'list') {
        try {
          const entries = await fs.readdir(arg ?? '.', { withFileTypes: true });
          const sized = await Promise.all(entries.map(async (e) => ({ name: e.name, isFile: e.isFile(), size: e.isFile() ? (await fs.stat(`${arg ?? '.'}/${e.name}`)).size : 0 })));
          io.out(table(listing(sized)));
          return 0;
        } catch (e) {
          io.err(`${arg ?? '.'}: ${e instanceof Error ? e.message : String(e)}`);
          return 1;
        }
      }
      if (what === 'read') {
        const text = await readText(arg, io);
        if (typeof text === 'number') return text;
        io.out(text.replace(/\n$/, ''));
        return 0;
      }
      io.err(`fetch takes list [dir] or read <file>`);
      return 2;
    }
    case 'clean': {
      const text = await readText(rest[0], io);
      if (typeof text === 'number') return text;
      io.out(cleanLines(text).join('\n'));
      return 0;
    }
    case 'pack': {
      const text = await readText(rest[0], io);
      if (typeof text === 'number') return text;
      io.out(table([{ ...pack(cleanLines(text)) }]));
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
