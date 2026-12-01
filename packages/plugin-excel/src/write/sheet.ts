import { cellText, columnsOf } from '@pulpfixer/kit/csv';
import type { Row } from '@pulpfixer/kit/io';
import { ExcelError } from '../errors.js';
import { columnName, dateToSerial, MAX_COLUMNS, MAX_ROWS } from '../read/sheet.js';
import { SHEET_NS, SHEET_PROLOG, STYLE_DATE, STYLE_DATETIME, STYLE_HEADER } from './parts.js';

export const MAX_CELL_CHARS = 32767;

/** Text as the content of a `<t>`: characters XML cannot hold become `_xHHHH_`, as Excel writes them. */
export function xmlText(s: string): string {
  return s
    .replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
    .replace(/[\u0000-\u0008\u000b-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

/** Turns batches of rows into the XML of one sheet: the header first, the columns from the config or the first batch. */
export class SheetWriter {
  columns: string[] | null;
  private readonly header: boolean;
  private started = false;
  private rows = 0; // rows on the sheet so far, the header included
  private headerRows = 0;
  private lastRow = 0;
  private names: string[] = [];

  constructor(opts: { columns?: string[] | null; header: boolean }) {
    this.columns = opts.columns ?? null;
    this.header = opts.header;
  }

  /** Data rows written (the header is not counted). */
  get dataRows(): number {
    return this.rows - this.headerRows;
  }

  private cell(col: number, row: number, value: unknown, shown: string): string {
    const ref = `${this.names[col]!}${row}`;
    const text = (s: string): string => {
      if (s.length > MAX_CELL_CHARS) throw new ExcelError(`${shown} is longer than ${MAX_CELL_CHARS} characters, the most an Excel cell holds`);
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlText(s)}</t></is></c>`;
    };
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value === '' ? '' : text(value);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new ExcelError(`${shown} is ${String(value)}, which Excel cannot hold`);
      return `<c r="${ref}"><v>${String(value)}</v></c>`;
    }
    if (typeof value === 'boolean') return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
    if (typeof value === 'bigint') {
      return value <= SAFE_INTEGER && value >= -SAFE_INTEGER ? `<c r="${ref}"><v>${value.toString()}</v></c>` : text(value.toString());
    }
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return '';
      const serial = dateToSerial(value);
      if (serial === null) return text(value.toISOString()); // before 1 March 1900: Excel has no date for it
      const style = Number.isInteger(serial) ? STYLE_DATE : STYLE_DATETIME;
      return `<c r="${ref}" s="${style}"><v>${String(serial)}</v></c>`;
    }
    const t = cellText(value);
    return t === '' ? '' : text(t);
  }

  private widths(batch: readonly Row[]): string {
    const cols = this.columns!;
    const out = cols.map((name, i) => {
      let max = this.header ? name.length : 0;
      for (const row of batch) {
        const v = row[name];
        const len = v instanceof Date ? 19 : v === null || v === undefined ? 0 : Math.min(typeof v === 'string' ? v.length : cellText(v).length, 60);
        if (len > max) max = len;
      }
      const width = Math.min(60, Math.max(8, max + 2));
      return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
    });
    return `<cols>${out.join('')}</cols>`;
  }

  private head(batch: readonly Row[]): string {
    const cols = this.columns!;
    if (cols.length > MAX_COLUMNS) throw new ExcelError(`${cols.length} columns is more than Excel's ${MAX_COLUMNS}`);
    this.names = cols.map((_, i) => columnName(i));
    const view = this.header
      ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/></sheetView></sheetViews>'
      : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
    let xml = `${SHEET_PROLOG}<worksheet xmlns="${SHEET_NS}">${view}<sheetFormatPr defaultRowHeight="15"/>`;
    if (cols.length) xml += this.widths(batch);
    xml += '<sheetData>';
    if (this.header && cols.length > 0) {
      this.headerRows = 1;
      this.rows = 1;
      this.lastRow = 1;
      const cells = cols.map((name, i) => {
        if (name.length > MAX_CELL_CHARS) throw new ExcelError(`the column name "${name.slice(0, 20)}..." is too long for an Excel cell`);
        return `<c r="${this.names[i]}1" s="${STYLE_HEADER}" t="inlineStr"><is><t xml:space="preserve">${xmlText(name)}</t></is></c>`;
      });
      xml += `<row r="1">${cells.join('')}</row>`;
    }
    return xml;
  }

  /** XML for a batch (the start of the sheet with the first one). Throws on a row with a column that is not in the header. */
  encode(batch: readonly Row[]): string {
    this.columns ??= columnsOf(batch);
    const cols = this.columns;
    let xml = '';
    if (!this.started) {
      xml = this.head(batch);
      this.started = true;
    }
    for (const row of batch) {
      for (const k of Object.keys(row)) {
        if (!cols.includes(k)) {
          throw new ExcelError(`a row has the column "${k}", which is not in the header (${cols.join(', ')}): list every column in columns`);
        }
      }
      if (this.rows >= MAX_ROWS) throw new ExcelError(`more than ${MAX_ROWS} rows: an Excel sheet holds no more`);
      const r = ++this.rows;
      this.lastRow = r;
      const cells = cols.map((name, i) => this.cell(i, r, row[name], `${name} in row ${r}`)).join('');
      xml += cells ? `<row r="${r}">${cells}</row>` : `<row r="${r}"/>`;
    }
    return xml;
  }

  /** The end of the sheet (and its start when no row came). */
  finish(): string {
    let xml = '';
    if (!this.started) {
      this.columns ??= [];
      xml = this.head([]);
      this.started = true;
    }
    xml += '</sheetData>';
    if (this.header && this.columns && this.columns.length > 0 && this.lastRow > this.headerRows) {
      xml += `<autoFilter ref="A1:${this.names[this.columns.length - 1]}${this.lastRow}"/>`;
    }
    return `${xml}<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
  }
}
