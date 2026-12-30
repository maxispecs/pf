import { cellText, columnsOf } from '@pulpfixer/kit/csv';
import type { Context } from '@pulpfixer/kit/context';
import type { IoContext, Row } from '@pulpfixer/kit/io';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badge, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { ExcelError, excelAdapter, listSheets, openWorkbook, type ExcelSourceConfig } from '../adapter.js';
import { pickSheet } from '../read/workbook.js';

const say = (s: string): void => void process.stderr.write(s + '\n');

const USAGE = [
  'pf excel show <file> [--sheet <name|n>] [--limit <n>] [--no-header] [--json]',
  'pf excel columns <file> [--sheet <name|n>] [--json]',
  'pf excel sheets <file> [--json]',
];

const usageError = (msg: string, usage = USAGE[0]!): number => {
  const c = err();
  say(`${badge.error(msg, c)}\n  ${c.dim('usage')} ${termLine(usage, c)}`);
  return 2;
};

/** Read at most `limit` rows (all when null) of a sheet, with the columns it has. */
async function peek(ctx: Context, config: ExcelSourceConfig, limit: number | null): Promise<{ columns: string[]; rows: Row[] }> {
  const io: IoContext = { ctx, dryRun: false, log: () => undefined, batchSize: 500 };
  const source = await excelAdapter.source!(config, io);
  const rows: Row[] = [];
  let columns: string[] = [];
  try {
    outer: for await (const batch of source.batches()) {
      for (const row of batch) {
        if (limit !== null && rows.length >= limit) break outer;
        if (columns.length === 0) columns = Object.keys(row);
        rows.push(row);
      }
    }
  } finally {
    await source.close();
  }
  return { columns: columns.length ? columns : columnsOf(rows), rows };
}

export const excelCommand: Command = {
  name: 'excel',
  summary: 'Look at Excel workbooks (the excel adapter is what pipes read and write)',
  group: 'Tools',
  usage: USAGE.join('\n'),
  async run(ctx, args) {
    const rest = [...args];
    const sub = rest.shift();
    if (!sub || sub === 'help') {
      process.stdout.write(USAGE.map((u) => termLine(u, out())).join('\n') + '\n');
      return 0;
    }
    if (sub !== 'show' && sub !== 'columns' && sub !== 'sheets') return usageError(`unknown subcommand "${sub}"`, USAGE.join('  |  '));

    const json = takeFlag(rest, '--json');
    const noHeader = takeFlag(rest, '--no-header');
    const limitRaw = takeOption(rest, '--limit');
    const sheetRaw = takeOption(rest, '--sheet');
    const usage = USAGE[['show', 'columns', 'sheets'].indexOf(sub)]!;
    const file = rest.shift();
    if (!file) return usageError(`${sub} needs an Excel file`, usage);
    if (rest.length) return usageError(`unexpected ${rest.join(' ')}`, usage);
    const limit = limitRaw === undefined ? 20 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1) return usageError(`--limit must be a whole number of at least 1 (got "${String(limitRaw)}")`, usage);
    if (sub === 'sheets' && (sheetRaw !== undefined || noHeader || limitRaw !== undefined)) return usageError('sheets takes only a file and --json', usage);
    const config: ExcelSourceConfig = { path: file, ...(sheetRaw !== undefined ? { sheet: sheetRaw } : {}), ...(noHeader ? { header: false } : {}) };

    try {
      if (sub === 'sheets') {
        const sheets = await listSheets(file);
        if (json) {
          process.stdout.write(JSON.stringify(sheets.map(({ name, index, state, dimension, rows, columns }) => ({ name, index, state, dimension, rows, columns })), null, 2) + '\n');
        } else {
          const size = (s: { rows: number | null; columns: number | null }): string => (s.rows === null ? '?' : String(s.rows));
          process.stdout.write(
            table(
              ['#', 'sheet', 'rows', 'columns', 'state'],
              sheets.map((s) => [String(s.index), s.name, size(s), s.columns === null ? '?' : String(s.columns), s.state]),
              out(),
            ) + '\n',
          );
        }
        return 0;
      }

      if (sub === 'columns') {
        const { columns } = await peek(ctx, config, 1);
        process.stdout.write((json ? JSON.stringify(columns) : columns.join('\n')) + '\n');
        return 0;
      }

      // One more row than shown tells whether there are more.
      const { columns, rows } = await peek(ctx, config, limit + 1);
      const shown = rows.slice(0, limit);
      if (json) {
        process.stdout.write(JSON.stringify(shown, null, 2) + '\n');
      } else if (shown.length === 0) {
        process.stdout.write(`${out().dim('(no rows)')}\n`);
      } else {
        process.stdout.write(table(columns, shown.map((r) => columns.map((k) => cellText(r[k]))), out()) + '\n');
      }
      if (rows.length > limit) say(err().dim(`first ${limit} rows (--limit <n> shows more)`));
      const { workbook } = await openWorkbook(file);
      if (workbook.sheets.length > 1) {
        const sheet = pickSheet(workbook, sheetRaw, file);
        say(err().dim(`sheet "${sheet.name}" (${sheet.index} of ${workbook.sheets.length}; --sheet picks another)`));
      }
      return 0;
    } catch (e) {
      if (e instanceof ExcelError) {
        say(badge.error(e.message, err()));
        return 1;
      }
      say(badge.error(`excel ${sub} failed: ${e instanceof Error ? e.message : String(e)}`, err()));
      return 1;
    }
  },
};
