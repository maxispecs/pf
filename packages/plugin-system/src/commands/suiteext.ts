import path from 'node:path';
import { expandHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { takeOption } from '@pulpfixer/kit/util';
import { addCustom, customStatuses, removeCustom, updateCustom, type CustomExtension, type CustomStatus } from '../customext.js';

export const SUITE_EXT_USAGE = `Usage:
  pf suite ext [list] [--json]                          the custom Chrome extensions pf keeps current
  pf suite ext add <name> (--dir <folder> | --package <@pf-ext/name>) [--yes] [--dry-run] [--offline]
                                                        stage a Chrome extension of your own (a folder's dist/extension, or a registry package)
  pf suite ext remove <name> [--yes] [--dry-run]        forget it (the staged copy stays)
  pf suite ext update [--dry-run] [--offline]           stage newer builds now (pf update does this too)`;

const usage = (message: string): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n${SUITE_EXT_USAGE}\n`);
  return 2;
};

function list(rows: CustomStatus[], json: boolean): number {
  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          schema: 1,
          extensions: rows.map((r) => ({ name: r.entry.name, source: r.entry.source, state: r.state, version: r.version, loadedIn: r.loadedIn, detail: r.detail })),
        },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }
  const c = out();
  if (!rows.length) {
    process.stdout.write(`${c.dim('no custom Chrome extensions: pf suite ext add <name> --dir <folder>')}\n`);
    return 0;
  }
  const width = Math.max(4, ...rows.map((r) => r.entry.name.length));
  for (const r of rows) {
    const state = r.state === 'on' ? c.green('on     ') : r.state === 'partial' ? c.yellow('partial') : c.dim('off    ');
    process.stdout.write(`  ${c.bold(r.entry.name.padEnd(width))}  ${state}  ${r.detail}\n`);
  }
  return 0;
}

/** `pf suite ext ...`. `args` are what follows `ext`. */
export async function runSuiteExt(args: string[], o: { json: boolean; yes: boolean; dryRun: boolean; offline: boolean }): Promise<number> {
  const rest = [...args];
  const hadDir = rest.includes('--dir');
  const hadPackage = rest.includes('--package');
  const dir = takeOption(rest, '--dir');
  const pkg = takeOption(rest, '--package');
  if ((hadDir && dir === undefined) || (hadPackage && pkg === undefined)) return usage(`${hadDir && dir === undefined ? '--dir needs a folder' : '--package needs a package name'}`);
  const unknown = rest.find((a) => a.startsWith('-'));
  if (unknown) return usage(`unknown option ${unknown}`);
  const sub = rest.shift() ?? 'list';
  const extra = (n: number): string | undefined => (rest.length > n ? `unexpected argument ${rest[n]}` : undefined);

  if (sub === 'list' || sub === 'ls') {
    if (dir !== undefined || pkg !== undefined) return usage('list takes no --dir or --package');
    const bad = extra(0);
    if (bad) return usage(bad);
    const rows = customStatuses();
    if ('error' in rows) {
      process.stderr.write(`${badgeLabel('error', err())} ${rows.error}\n`);
      return 1;
    }
    return list(rows, o.json);
  }
  if (sub === 'add') {
    const name = rest.shift();
    if (!name) return usage('add needs a name');
    const bad = extra(0);
    if (bad) return usage(bad);
    if ((dir === undefined) === (pkg === undefined)) return usage('give exactly one of --dir <folder> or --package <@pf-ext/name>');
    const entry: CustomExtension = { name, source: dir !== undefined ? { dir: path.resolve(expandHome(dir)) } : { package: pkg! } };
    return addCustom(entry, { yes: o.yes, dryRun: o.dryRun, offline: o.offline });
  }
  if (sub === 'remove' || sub === 'rm') {
    const name = rest.shift();
    if (!name) return usage('remove needs a name');
    const bad = extra(0);
    if (bad) return usage(bad);
    if (dir !== undefined || pkg !== undefined) return usage('remove takes no --dir or --package');
    return removeCustom(name, { yes: o.yes, dryRun: o.dryRun });
  }
  if (sub === 'update') {
    const bad = extra(0);
    if (bad) return usage(bad);
    if (dir !== undefined || pkg !== undefined) return usage('update takes no --dir or --package');
    return updateCustom({ dryRun: o.dryRun, offline: o.offline });
  }
  return usage(`unknown subcommand "${sub}"`);
}

/** For `pf suite`: one line per custom extension, after the features. */
export function customLines(rows: CustomStatus[]): string[] {
  const c = out();
  if (!rows.length) return [];
  const width = Math.max(4, ...rows.map((r) => r.entry.name.length));
  return [
    c.bold('Custom Chrome extensions') + c.dim('  pf suite ext'),
    ...rows.map((r) => `  ${c.bold(r.entry.name.padEnd(width))}  ${r.state === 'on' ? c.green('on     ') : r.state === 'partial' ? c.yellow('partial') : c.dim('off    ')}  ${r.detail}`),
  ];
}
