/** Plain functions with no input or output of their own: the part worth testing. */

export function greet(name?: string): string {
  const who = name?.trim();
  return `Hello, ${who || 'world'}!`;
}

export interface TextCounts {
  lines: number;
  words: number;
  chars: number;
}

/** Lines, words and characters, the way `wc` counts them (a last line without a newline still counts). */
export function countText(text: string): TextCounts {
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  const words = text.split(/\s+/).filter(Boolean).length;
  return { lines, words, chars: [...text].length };
}

/** Rows as aligned text columns, the header first. */
export function table(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (cells: string[]) => cells.map((v, i) => v.padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(cols), line(widths.map((w) => '-'.repeat(w))), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join('\n');
}

/** The names in a folder, files only, sorted, with their sizes in bytes. */
export function listing(entries: { name: string; size: number; isFile: boolean }[]): { file: string; bytes: number }[] {
  return entries
    .filter((e) => e.isFile)
    .map((e) => ({ file: e.name, bytes: e.size }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/** Clean text: each line trimmed, blank lines and repeated lines dropped (the first one stays), order kept. */
export function cleanLines(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

export interface Pack {
  lines: number;
  words: number;
  longest: string;
}

/** What `pack` reports about already clean lines. */
export function pack(lines: string[]): Pack {
  const words = lines.reduce((n, l) => n + l.split(/\s+/).filter(Boolean).length, 0);
  const longest = lines.reduce((a, l) => (l.length > a.length ? l : a), '');
  return { lines: lines.length, words, longest };
}
