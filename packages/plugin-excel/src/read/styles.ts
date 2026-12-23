import { parseXml } from '../xml.js';
import type { ZipReader } from '../zip.js';
import { MAX_PART } from './workbook.js';

/** Built-in number formats that show a date or a time. */
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** Whether a custom format code shows a date or a time: a y, m, d, h or s outside quotes, escapes and brackets. */
export function isDateFormat(code: string): boolean {
  const stripped = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi, '')
    .replace(/[_*]./g, '');
  return /[ymdhs]/i.test(stripped);
}

/** For each cell format (`s` on a cell), whether its values are dates. */
export async function readDateStyles(zip: ZipReader, path: string | null): Promise<boolean[]> {
  if (!path || !zip.has(path)) return [];
  const custom = new Map<number, boolean>();
  const xfs: boolean[] = [];
  let inCellXfs = false;
  await parseXml(zip.chunks(path, MAX_PART), {
    open(tag, a) {
      if (tag === 'numFmt' && a.numFmtId !== undefined && a.formatCode !== undefined) custom.set(Number(a.numFmtId), isDateFormat(a.formatCode));
      else if (tag === 'cellXfs') inCellXfs = true;
      else if (inCellXfs && tag === 'xf') {
        const id = Number(a.numFmtId ?? 0);
        xfs.push(custom.has(id) ? custom.get(id)! : BUILTIN_DATE.has(id));
      }
    },
    close(tag) {
      if (tag === 'cellXfs') inCellXfs = false;
    },
  });
  return xfs;
}
