import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cellText } from '@pulpfixer/kit/csv';
import { ioRef, type IoAdapter, type IoContext, type IoRef, type IoSink, type IoSource, type Row, type RowBatches } from '@pulpfixer/kit/io';
import { ExcelError, errnoCode, messageOf } from './errors.js';
import { dimensionSize, sheetDimension, sheetRows } from './read/sheet.js';
import { readDateStyles } from './read/styles.js';
import { pickSheet, readSharedStrings, readWorkbook, type SheetInfo, type Workbook } from './read/workbook.js';
import { checkSheetName, contentTypes, rootRels, SHEET_PATH, stylesXml, workbookRels, workbookXml } from './write/parts.js';
import { SheetWriter } from './write/sheet.js';
import { ZipReader, ZipWriter, type ZipEntryWriter } from './zip.js';

export { ExcelError } from './errors.js';

export const EXCEL_MODES = ['create', 'overwrite'] as const;
export type ExcelMode = (typeof EXCEL_MODES)[number];

export interface ExcelSourceConfig {
  /** The `.xlsx` file. */
  path: string;
  /** The sheet: a name, or a 1-based position. Default: the first sheet. */
  sheet?: string | number;
  /** The first row holds the column names (default true). */
  header?: boolean;
  /** The column names. Without a header they name the columns; with a header they replace the names in it. */
  columns?: string[];
  /** Give cells formatted as dates as `Date` (default true); false gives the Excel serial number. */
  dates?: boolean;
}

export interface ExcelSinkConfig {
  /** The `.xlsx` file to write. */
  path: string;
  /** Name of the sheet (default `Sheet1`). */
  sheet?: string;
  /** The columns and their order. Default: the keys of the first batch (later rows may not add more). */
  columns?: string[];
  /** `create` (default) refuses a file that exists, `overwrite` replaces it. */
  mode?: ExcelMode;
  /** Write the column names as a bold, frozen first row with a filter (default true). */
  header?: boolean;
}

export type ExcelConfig = ExcelSourceConfig | ExcelSinkConfig;

function checkCommon(config: unknown, what: string): ExcelConfig {
  const c = config as Partial<ExcelSourceConfig & ExcelSinkConfig> | null;
  if (!c || typeof c !== 'object') throw new ExcelError(`the excel ${what} needs a configuration object`);
  if (typeof c.path !== 'string' || c.path === '') throw new ExcelError(`the excel ${what} needs a path`);
  if (c.path === '-') throw new ExcelError(`the excel ${what} cannot use standard input or output: a workbook is a binary file (use the csv adapter for "-")`);
  if (c.columns !== undefined) {
    if (!Array.isArray(c.columns) || c.columns.length === 0 || !c.columns.every((n) => typeof n === 'string' && n !== '')) throw new ExcelError('columns must be a list of column names');
    if (new Set(c.columns).size !== c.columns.length) throw new ExcelError('columns lists a name twice');
  }
  if (c.header !== undefined && typeof c.header !== 'boolean') throw new ExcelError('header must be true or false');
  return c as ExcelConfig;
}

async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(p);
  } catch (e) {
    if (errnoCode(e) === 'ENOENT') return null;
    throw e;
  }
}

/** The first bytes tell a workbook (zip) from an old `.xls` or an encrypted one (both an OLE file). */
async function sniff(file: string, shown: string): Promise<void> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(8);
    const { bytesRead } = await fh.read(b, 0, 8, 0);
    if (bytesRead >= 4 && b.readUInt32BE(0) === 0xd0cf11e0) {
      throw new ExcelError(`${shown} is an old Excel file (.xls) or a password-protected workbook; open it in Excel and save an unprotected copy as .xlsx`);
    }
    if (bytesRead < 4 || b.toString('latin1', 0, 2) !== 'PK') {
      throw new ExcelError(`${shown} is not an .xlsx workbook${/\.csv$/i.test(shown) ? ' (use the csv adapter for CSV files)' : ''}`);
    }
  } finally {
    await fh.close();
  }
}

export interface OpenedWorkbook {
  zip: ZipReader;
  workbook: Workbook;
}

/** Open an `.xlsx` and read its structure (not the cells). Every failure is an `ExcelError`. */
export async function openWorkbook(file: string, shown = file): Promise<OpenedWorkbook> {
  const abs = path.resolve(file);
  try {
    const st = await statOrNull(abs);
    if (!st) throw new ExcelError(`the Excel file ${shown} does not exist`);
    if (!st.isFile()) throw new ExcelError(`${shown} is not a file`);
    await sniff(abs, shown);
    const zip = await ZipReader.open(abs, shown);
    return { zip, workbook: await readWorkbook(zip, shown) };
  } catch (e) {
    if (e instanceof ExcelError) throw e;
    throw new ExcelError(`cannot read ${shown}: ${messageOf(e)}`);
  }
}

export interface SheetSummary extends SheetInfo {
  /** The sheet's own idea of its size (`A1:D10`), when it says. */
  dimension: string | null;
  rows: number | null;
  columns: number | null;
}

/** The sheets of a workbook with their sizes (read from the start of each sheet only). */
export async function listSheets(file: string): Promise<SheetSummary[]> {
  const { zip, workbook } = await openWorkbook(file);
  const out: SheetSummary[] = [];
  for (const s of workbook.sheets) {
    const dimension = await sheetDimension(zip, s.path).catch(() => null);
    const size = dimension ? dimensionSize(dimension) : null;
    out.push({ ...s, dimension, rows: size?.rows ?? null, columns: size?.columns ?? null });
  }
  return out;
}

/** Names from a header row: each needs a name and the names must differ. */
function headerNames(record: string[]): string[] {
  const seen = new Set<string>();
  record.forEach((name, i) => {
    if (name === '') throw new ExcelError(`column ${i + 1} of the header has no name (set columns to name the columns yourself)`);
    if (seen.has(name)) throw new ExcelError(`the column "${name}" is in the header twice (set columns to rename them)`);
    seen.add(name);
  });
  return record;
}

async function openSource(config: unknown, io: IoContext): Promise<IoSource> {
  const c = checkCommon(config, 'source') as ExcelSourceConfig;
  if (c.sheet !== undefined && typeof c.sheet !== 'string' && typeof c.sheet !== 'number') throw new ExcelError('sheet must be a name or a position');
  if (c.dates !== undefined && typeof c.dates !== 'boolean') throw new ExcelError('dates must be true or false');
  const { zip, workbook } = await openWorkbook(c.path);
  const sheet = pickSheet(workbook, c.sheet, c.path);
  let used = false;

  const batches = (): RowBatches =>
    (async function* () {
      if (used) throw new ExcelError('an Excel source can be read once');
      used = true;
      let columns: string[] | null = c.columns ? [...c.columns] : null;
      let headerPending = c.header !== false;
      let batch: Row[] = [];
      try {
        const dates = c.dates !== false;
        const shared = await readSharedStrings(zip, workbook.sharedStringsPath);
        const dateStyles = dates ? await readDateStyles(zip, workbook.stylesPath) : [];
        for await (const { row, cells } of sheetRows(zip, sheet.path, { shared, dateStyles, date1904: workbook.date1904, dates }, c.path)) {
          if (headerPending) {
            headerPending = false;
            const names = cells.map((v) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : cellText(v)));
            if (c.columns && names.length !== c.columns.length) throw new ExcelError(`the header of ${c.path} has ${names.length} columns, columns lists ${c.columns.length}`);
            columns ??= headerNames(names);
            continue;
          }
          columns ??= cells.map((_, i) => `column${i + 1}`);
          if (cells.length > columns.length) throw new ExcelError(`${c.path}: row ${row} has a value in column ${cells.length}, but there are ${columns.length} columns`);
          batch.push(Object.fromEntries(columns.map((name, i) => [name, cells[i] ?? null])));
          if (batch.length >= io.batchSize) {
            yield batch;
            batch = [];
          }
        }
      } catch (e) {
        if (e instanceof ExcelError) throw e.message.includes(c.path) ? e : new ExcelError(`${c.path}: ${e.message}`);
        throw new ExcelError(`${c.path}: ${messageOf(e)}`);
      }
      if (batch.length) yield batch;
    })();

  return { batches, close: async () => undefined };
}

/** Put the finished file at `target` without ever replacing one that is there (`create`). */
async function linkNew(tmp: string, target: string, shown: string): Promise<void> {
  const exists = new ExcelError(`${shown} appeared while the pipe ran; mode "create" never replaces a file`);
  try {
    await fs.promises.link(tmp, target);
  } catch (e) {
    if (errnoCode(e) === 'EEXIST') throw exists;
    // A file system without hard links: check, then move.
    if (await statOrNull(target)) throw exists;
    await fs.promises.rename(tmp, target);
  }
}

async function openSink(config: unknown, io: IoContext): Promise<IoSink> {
  const c = checkCommon(config, 'sink') as ExcelSinkConfig;
  const mode = c.mode ?? 'create';
  if ((mode as string) === 'append') throw new ExcelError('mode "append" is not supported: a workbook is always written whole (use "overwrite", or write a CSV file to append)');
  if (!EXCEL_MODES.includes(mode)) throw new ExcelError(`mode must be one of ${EXCEL_MODES.join(', ')} (got "${String(mode)}")`);
  if (!/\.xlsx$/i.test(c.path)) throw new ExcelError(`the excel sink writes .xlsx files: name ${c.path} so that it ends in .xlsx`);
  const sheetName = c.sheet ?? 'Sheet1';
  if (typeof sheetName !== 'string') throw new ExcelError('sheet must be a name');
  const badName = checkSheetName(sheetName);
  if (badName) throw new ExcelError(badName);

  const target = path.resolve(c.path);
  const dir = path.dirname(target);
  const dirStat = await statOrNull(dir);
  if (!dirStat?.isDirectory()) throw new ExcelError(`the folder ${dir} does not exist`);
  const existing = await statOrNull(target);
  if (existing && !existing.isFile()) throw new ExcelError(`${c.path} is not a file`);
  if (existing && mode === 'create') throw new ExcelError(`${c.path} already exists: mode "create" never replaces a file (use mode "overwrite")`);

  const sheet = new SheetWriter({ columns: c.columns ?? null, header: c.header !== false });

  if (io.dryRun) {
    return {
      async write(batch) {
        if (batch.length) sheet.encode(batch); // checks the columns and limits, like a real run
      },
      close: async () => {
        const rows = sheet.dataRows;
        const n = `${rows} row${rows === 1 ? '' : 's'}`;
        io.log(existing ? `would replace ${c.path} with ${n}` : `would write ${n} to ${c.path}`);
      },
    };
  }

  const tmp = path.join(dir, `.${path.basename(target)}.pf-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const handle = await fs.promises.open(tmp, 'wx');
  if (existing && mode === 'overwrite') await handle.chmod(existing.mode & 0o777).catch(() => undefined);
  let closed = false;
  const discard = async (): Promise<void> => {
    if (!closed) {
      closed = true;
      await handle.close().catch(() => undefined);
    }
    await fs.promises.rm(tmp, { force: true });
  };

  const zip = new ZipWriter(handle);
  let entry: ZipEntryWriter | null = null;
  // The fixed parts first, then the sheet, which is written as the batches arrive.
  const start = async (): Promise<ZipEntryWriter> => {
    if (entry) return entry;
    await zip.add('[Content_Types].xml', contentTypes());
    await zip.add('_rels/.rels', rootRels());
    await zip.add('xl/workbook.xml', workbookXml(sheetName));
    await zip.add('xl/_rels/workbook.xml.rels', workbookRels());
    await zip.add('xl/styles.xml', stylesXml());
    entry = await zip.begin(SHEET_PATH);
    return entry;
  };

  return {
    async write(batch) {
      if (batch.length === 0) return;
      const xml = sheet.encode(batch);
      await (await start()).write(Buffer.from(xml, 'utf8'));
    },
    async close(ok) {
      if (!ok) return discard();
      try {
        const e = await start();
        await e.write(Buffer.from(sheet.finish(), 'utf8'));
        await e.finish();
        await zip.finish();
        await handle.close();
        closed = true;
        if (existing) await fs.promises.rename(tmp, target);
        else await linkNew(tmp, target, c.path);
      } finally {
        await discard();
      }
    },
  };
}

/**
 * Excel workbooks (`.xlsx`) as rows. A source streams one sheet in batches with typed values (numbers,
 * booleans, text, and `Date`s for date-formatted cells); a sink writes a new workbook with one sheet to a
 * temporary file next to the target and moves it into place when the pipe has worked, so a failed pipe leaves
 * the target as it was. A workbook is always written whole: there is no append.
 */
export const excelAdapter: IoAdapter<ExcelConfig> = {
  id: 'excel',
  label: 'Excel workbook',
  describe(config) {
    const c = config as Partial<ExcelSinkConfig & ExcelSourceConfig> | null;
    if (!c || typeof c.path !== 'string') return 'excel file (?)';
    const sheet = c.sheet !== undefined ? ` sheet ${String(c.sheet)}` : '';
    const mode = c.mode ? ` (${c.mode})` : '';
    return `excel file ${c.path}${sheet}${mode}`;
  },
  source: openSource,
  sink: openSink,
};

/** An input that reads a sheet of an `.xlsx` file. */
export const excelSource = (config: ExcelSourceConfig): IoRef<ExcelSourceConfig> => ioRef('excel', config);

/** An output that writes an `.xlsx` file (`mode` defaults to `create`, which refuses an existing file). */
export const excelSink = (config: ExcelSinkConfig): IoRef<ExcelSinkConfig> => ioRef('excel', { mode: 'create', ...config });
