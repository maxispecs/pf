import { ExcelError } from '../errors.js';
import { decodeEscapes, parseXml } from '../xml.js';
import type { ZipReader } from '../zip.js';

/** Parts other than sheets are small; a bigger one is refused rather than held in memory. */
export const MAX_PART = 32 * 1024 * 1024;
export const MAX_SHARED_STRINGS = 512 * 1024 * 1024;
export const MAX_SHEET = 4 * 1024 * 1024 * 1024;

export interface SheetInfo {
  /** Name as the workbook shows it. */
  name: string;
  /** 1-based position in the workbook. */
  index: number;
  /** `visible` (default), `hidden` or `veryHidden`. */
  state: string;
  /** Entry name inside the zip. */
  path: string;
}

export interface Workbook {
  sheets: SheetInfo[];
  date1904: boolean;
  sharedStringsPath: string | null;
  stylesPath: string | null;
}

interface Rel {
  id: string;
  type: string;
  target: string;
}

/** Resolve a relationship target against the folder of the part that holds it. */
export function resolveTarget(baseDir: string, target: string): string {
  const parts = (target.startsWith('/') ? target.slice(1) : `${baseDir}${target}`).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

async function readRels(zip: ZipReader, name: string): Promise<Rel[]> {
  if (!zip.has(name)) return [];
  const rels: Rel[] = [];
  await parseXml(zip.chunks(name, MAX_PART), {
    open(tag, a) {
      if (tag === 'Relationship' && a.Id && a.Target && a.Type && a.TargetMode !== 'External') rels.push({ id: a.Id, type: a.Type, target: a.Target });
    },
  });
  return rels;
}

const typeEnds = (r: Rel, kind: string): boolean => r.type.endsWith(`/${kind}`);

/** What the workbook is made of: its sheets in order, the date system and the helper parts. */
export async function readWorkbook(zip: ZipReader, shown: string): Promise<Workbook> {
  const root = await readRels(zip, '_rels/.rels');
  const main = root.find((r) => typeEnds(r, 'officeDocument'));
  const workbookPath = main ? resolveTarget('', main.target) : 'xl/workbook.xml';
  if (!zip.has(workbookPath)) {
    const hint = zip.names().some((n) => n.endsWith('workbook.bin')) ? ' (this looks like an .xlsb; save it as .xlsx)' : '';
    throw new ExcelError(`${shown} is not an Excel workbook: it has no ${workbookPath}${hint}`);
  }
  const slash = workbookPath.lastIndexOf('/');
  const dir = slash < 0 ? '' : workbookPath.slice(0, slash + 1);
  const base = workbookPath.slice(slash + 1);
  const rels = await readRels(zip, `${dir}_rels/${base}.rels`);

  const listed: { name: string; state: string; rid: string }[] = [];
  let date1904 = false;
  await parseXml(zip.chunks(workbookPath, MAX_PART), {
    open(tag, a) {
      if (tag === 'workbookPr') date1904 = a.date1904 === '1' || a.date1904 === 'true';
      else if (tag === 'sheet' && a.name !== undefined) listed.push({ name: a.name, state: a.state ?? 'visible', rid: a.id ?? '' });
    },
  });

  const sheets: SheetInfo[] = [];
  listed.forEach((s, i) => {
    const rel = rels.find((r) => r.id === s.rid && typeEnds(r, 'worksheet'));
    if (rel) sheets.push({ name: s.name, index: i + 1, state: s.state, path: resolveTarget(dir, rel.target) });
  });
  if (sheets.length === 0) throw new ExcelError(`${shown} has no worksheets`);

  const shared = rels.find((r) => typeEnds(r, 'sharedStrings'));
  const styles = rels.find((r) => typeEnds(r, 'styles'));
  return {
    sheets,
    date1904,
    sharedStringsPath: shared ? resolveTarget(dir, shared.target) : null,
    stylesPath: styles ? resolveTarget(dir, styles.target) : null,
  };
}

/** Pick a sheet: a number is a 1-based position; a text is a name (case ignored when exact fails), or a position written in digits. */
export function pickSheet(wb: Workbook, sel: string | number | undefined, shown: string): SheetInfo {
  const names = wb.sheets.map((s) => `"${s.name}"`).join(', ');
  if (sel === undefined) return wb.sheets[0]!;
  if (typeof sel === 'number') {
    const s = Number.isInteger(sel) ? wb.sheets[sel - 1] : undefined;
    if (!s) throw new ExcelError(`${shown} has no sheet number ${sel} (it has ${wb.sheets.length}: ${names})`);
    return s;
  }
  const exact = wb.sheets.find((s) => s.name === sel);
  if (exact) return exact;
  const folded = wb.sheets.filter((s) => s.name.toLowerCase() === sel.toLowerCase());
  if (folded.length === 1) return folded[0]!;
  if (/^\d+$/.test(sel)) {
    const s = wb.sheets[Number(sel) - 1];
    if (s) return s;
  }
  throw new ExcelError(`${shown} has no sheet "${sel}" (it has: ${names})`);
}

/** The shared string table, with rich text runs joined and phonetic hints left out. */
export async function readSharedStrings(zip: ZipReader, path: string | null): Promise<string[]> {
  if (!path || !zip.has(path)) return [];
  const out: string[] = [];
  let inSi = false;
  let inT = false;
  let skip = 0; // inside <rPh> (phonetic runs)
  let cur = '';
  await parseXml(zip.chunks(path, MAX_SHARED_STRINGS), {
    open(tag) {
      if (tag === 'si') {
        inSi = true;
        cur = '';
      } else if (inSi && tag === 'rPh') skip++;
      else if (inSi && tag === 't' && skip === 0) inT = true;
    },
    close(tag) {
      if (tag === 'si') {
        out.push(decodeEscapes(cur));
        inSi = false;
      } else if (tag === 'rPh') skip = Math.max(0, skip - 1);
      else if (tag === 't') inT = false;
    },
    text(t) {
      if (inT) cur += t;
    },
  });
  return out;
}
