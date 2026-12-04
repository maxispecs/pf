import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';

/**
 * The window use log: which Cursor window or folder was used last, so the switcher lists them in order of last use.
 * `~/.pf/switcher/history.jsonl`, one JSON object per line: `{ "at": ISO time, "path": absolute folder or
 * `.code-workspace` file, "via": "focus" | "switcher" }`. The Background Tone extension appends a `focus` line each
 * time its Cursor window gains focus (it writes the same format itself: `ext-pulpfixer-vscode/src/windowLog.ts`), the switcher
 * a `switcher` line through `pf switcher record` when a row is chosen. Only folder paths, nothing about their content.
 */

export type ActivityVia = 'focus' | 'switcher';

export interface ActivityEntry {
  /** Epoch ms. */
  at: number;
  path: string;
  via: ActivityVia;
}

/** Past this size the log is rewritten with only the latest line per folder. */
export const MAX_ACTIVITY_BYTES = 256 * 1024;

export function activityFile(): string {
  return path.join(pfHome(), 'switcher', 'history.jsonl');
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** An absolute path without a trailing separator, or null. */
export function cleanActivityPath(p: unknown): string | null {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0') || !path.isAbsolute(p)) return null;
  return path.normalize(p).replace(/(.)[\\/]+$/, '$1');
}

export function activityLine(folder: string, via: ActivityVia, at: number = Date.now()): string {
  return JSON.stringify({ at: new Date(at).toISOString(), path: folder, via }) + '\n';
}

/** The latest entry per folder out of the log text; broken lines are skipped. */
export function parseActivity(text: string | null): Map<string, ActivityEntry> {
  const latest = new Map<string, ActivityEntry>();
  if (!text) return latest;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(o)) continue;
    const p = cleanActivityPath(o.path);
    const at = typeof o.at === 'string' ? Date.parse(o.at) : NaN;
    if (!p || !Number.isFinite(at)) continue;
    const via: ActivityVia = o.via === 'switcher' ? 'switcher' : 'focus';
    const prev = latest.get(p);
    if (!prev || at >= prev.at) latest.set(p, { at, path: p, via });
  }
  return latest;
}

/** The log with one line per folder, oldest first (what a compaction writes). */
export function compactActivity(latest: Map<string, ActivityEntry>): string {
  return [...latest.values()]
    .sort((a, b) => a.at - b.at)
    .map((e) => activityLine(e.path, e.via, e.at))
    .join('');
}

/** Read the log; a file past `MAX_ACTIVITY_BYTES` is compacted in place (atomic rename). Empty when there is none. */
export function readActivity(file: string = activityFile()): Map<string, ActivityEntry> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return new Map();
  }
  const latest = parseActivity(text);
  if (Buffer.byteLength(text) > MAX_ACTIVITY_BYTES) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, compactActivity(latest), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }
  return latest;
}

/** Append one use to the log (folder 0700, file 0600). */
export function recordActivity(folder: string, via: ActivityVia, file: string = activityFile(), at: number = Date.now()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, activityLine(folder, via, at), { mode: 0o600 });
}

/**
 * Most recently used first. Items the log does not know keep their order after the ones it does (a stable sort),
 * so without a log the order is Cursor's own.
 */
export function byLastUse<T extends { path: string }>(items: T[], latest: Map<string, ActivityEntry>): T[] {
  const at = (item: T): number => latest.get(item.path)?.at ?? -Infinity;
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => at(b.item) - at(a.item) || a.i - b.i)
    .map((x) => x.item);
}
