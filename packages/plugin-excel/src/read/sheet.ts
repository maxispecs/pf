import { ExcelError } from '../errors.js';
import { decodeEscapes, XmlParser } from '../xml.js';
import type { ZipReader } from '../zip.js';
import { MAX_SHEET } from './workbook.js';

export const MAX_COLUMNS = 16384;
export const MAX_ROWS = 1048576;

/** 0-based column number of a column name: `A` 0, `Z` 25, `AA` 26. */
export function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Column name of a 0-based number. */
export function columnName(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const DAY = 86400000;
const EPOCH_1900 = Date.UTC(1899, 11, 30);
const EPOCH_1904 = Date.UTC(1904, 0, 1);

/** A date serial as a Date (UTC, to the second), or null when it is out of Excel's range. */
export function serialToDate(n: number, date1904: boolean): Date | null {
  if (!Number.isFinite(n) || n < 0 || n >= 2958466) return null;
  let ms: number;
  if (date1904) ms = EPOCH_1904 + n * DAY;
  else if (n < 1) ms = EPOCH_1900 + n * DAY;
  else if (n < 60) ms = EPOCH_1900 + (n + 1) * DAY; // Excel counts a 29 February 1900 that never was
  else ms = EPOCH_1900 + n * DAY;
  return new Date(Math.round(ms / 1000) * 1000);
}

/** A Date as an Excel serial, or null when Excel cannot show it (before 1 March 1900, after 9999). */
export function dateToSerial(d: Date, date1904 = false): number | null {
  const ms = d.getTime();
  if (Number.isNaN(ms)) return null;
  const days = (ms - (date1904 ? EPOCH_1904 : EPOCH_1900)) / DAY;
  if (date1904 ? days < 0 : days < 61) return null;
  return days >= 2958466 ? null : days;
}

export interface SheetOptions {
  shared: string[];
  dateStyles: boolean[];
  date1904: boolean;
  /** Turn date-formatted numbers into Dates (default). */
  dates: boolean;
}

/** One row of the sheet: its number, and the cells from column A up to the last one with a value (null for none). */
export interface SheetRow {
  row: number;
  cells: unknown[];
}

/**
 * The rows of a sheet, streamed. Rows with no values are skipped. Cells are `string`, `number`, `boolean`,
 * `Date` or null; a formula gives the value Excel last stored for it, an error cell gives its text (`#N/A`).
 */
export async function* sheetRows(zip: ZipReader, path: string, opts: SheetOptions, shown: string): AsyncGenerator<SheetRow> {
  const ready: SheetRow[] = [];
  let rowNo = 0;
  let cells: unknown[] = [];
  let nextCol = 0;
  // the cell being read
  let inCell = false;
  let col = 0;
  let type = '';
  let style = -1;
  let v = '';
  let inV = false;
  let inInline = false;
  let inT = false;
  let skip = 0;
  let inline = '';

  const finishCell = (): void => {
    let value: unknown = null;
    switch (type) {
      case 's': {
        if (v !== '') {
          const s = opts.shared[Number(v)];
          if (s === undefined) throw new ExcelError(`${shown}: a cell refers to shared string ${v}, which does not exist`);
          value = s;
        }
        break;
      }
      case 'inlineStr':
        value = decodeEscapes(inline);
        break;
      case 'str':
        value = decodeEscapes(v);
        break;
      case 'b':
        value = v === '1' || v.toLowerCase() === 'true';
        if (v === '') value = null;
        break;
      case 'e':
        value = v === '' ? null : v;
        break;
      case 'd': {
        const d = new Date(v);
        value = v === '' ? null : opts.dates && !Number.isNaN(d.getTime()) ? d : v;
        break;
      }
      default: {
        if (v.trim() === '') break;
        const n = Number(v);
        if (Number.isNaN(n)) {
          value = v;
        } else if (opts.dates && style >= 0 && opts.dateStyles[style]) {
          value = serialToDate(n, opts.date1904) ?? n;
        } else value = n;
      }
    }
    if (col >= MAX_COLUMNS) throw new ExcelError(`${shown}: a cell is past column ${columnName(MAX_COLUMNS - 1)}, which Excel does not have`);
    if (value !== null && value !== '') {
      while (cells.length < col) cells.push(null);
      cells[col] = value;
    }
    nextCol = col + 1;
  };

  const parser = new XmlParser({
    open(name, a) {
      if (name === 'row') {
        rowNo = a.r ? Number(a.r) : rowNo + 1;
        cells = [];
        nextCol = 0;
      } else if (name === 'c') {
        inCell = true;
        const ref = a.r ? /^([A-Za-z]+)/.exec(a.r) : null;
        col = ref ? columnIndex(ref[1]!) : nextCol;
        type = a.t ?? '';
        style = a.s !== undefined ? Number(a.s) : -1;
        v = '';
        inline = '';
      } else if (inCell && name === 'v') inV = true;
      else if (inCell && name === 'is') inInline = true;
      else if (inInline && name === 'rPh') skip++;
      else if (inInline && name === 't' && skip === 0) inT = true;
    },
    close(name) {
      if (name === 'c') {
        finishCell();
        inCell = inV = inInline = inT = false;
      } else if (name === 'v') inV = false;
      else if (name === 'is') inInline = false;
      else if (name === 'rPh') skip = Math.max(0, skip - 1);
      else if (name === 't') inT = false;
      else if (name === 'row') {
        if (cells.length > 0) ready.push({ row: rowNo, cells });
        cells = [];
      }
    },
    text(t) {
      if (inV) v += t;
      else if (inT) inline += t;
    },
  });

  for await (const chunk of zip.chunks(path, MAX_SHEET)) {
    parser.write(chunk);
    while (ready.length) yield ready.shift()!;
  }
  parser.end();
  while (ready.length) yield ready.shift()!;
}

/** The `ref` of the sheet's `<dimension>` (`A1:D10`), read from the start of the sheet only. */
export async function sheetDimension(zip: ZipReader, path: string): Promise<string | null> {
  let ref: string | null = null;
  let done = false;
  const parser = new XmlParser({
    open(name, a) {
      if (name === 'dimension' && a.ref) ref = a.ref;
      if (name === 'sheetData') done = true;
    },
  });
  for await (const chunk of zip.chunks(path, MAX_SHEET)) {
    parser.write(chunk);
    if (done) break;
  }
  return ref;
}

/** Rows and columns of a dimension like `A1:D10` (or `B2`). */
export function dimensionSize(ref: string): { rows: number; columns: number } | null {
  const m = /^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/.exec(ref);
  if (!m) return null;
  const c1 = columnIndex(m[1]!);
  const r1 = Number(m[2]);
  const c2 = m[3] ? columnIndex(m[3]) : c1;
  const r2 = m[4] ? Number(m[4]) : r1;
  return { rows: r2 - r1 + 1, columns: c2 - c1 + 1 };
}
