/**
 * The shared state Likey writes for pf: one JSON file per saved thing in `<dir>/items/<key>.json`, where the key
 * is a hash of what makes two saves "the same thing" (kind, address and, for a selection, its text), so every
 * browser profile that saves the same page writes the same file. One file per item means two profiles never fight
 * over a shared file: each write is a temporary file renamed into place. A delete leaves a small note in
 * `<dir>/deleted/` so a profile that still has the item does not bring it back.
 *
 * This is the whole "native host" logic, pure over a folder, so the tests run it without Chrome.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mergeSaved, parseItem } from '../items.ts';
import { isAfter, newestFirst, type Cursor } from '../store/types.ts';
import type { LikeyItem } from '../types.ts';
import { MAX_OUT } from './framing.ts';

export const HOST_PROTOCOL = 1;
const TOMBSTONE_DAYS = 180;
/** What a `list` reply may hold: under the browser's 1 MiB with room for the envelope. */
const LIST_BUDGET = MAX_OUT - 64 * 1024;

export type Request =
  | { op: 'ping' }
  /** `merge`: a save (fresh facts, the stored note kept); otherwise the item replaces the stored one (a note edit, an undo). */
  | { op: 'put'; item: unknown; merge?: boolean }
  | { op: 'delete'; item: unknown }
  /** Adds what pf does not have yet and never overwrites or resurrects. */
  | { op: 'import'; items: unknown[] }
  | { op: 'list'; after?: Cursor };

export type Reply =
  | { ok: true; protocol: number; count: number }
  | { ok: true; item: LikeyItem }
  | { ok: true; deleted: boolean }
  | { ok: true; added: number; existing: number; skipped: number; deleted: number }
  | { ok: true; items: LikeyItem[]; next?: Cursor }
  | { ok: false; error: string };

/** The identity of a saved thing. Hex only, so it is a safe file name. */
export function itemKey(item: Pick<LikeyItem, 'kind' | 'url' | 'selection'>): string {
  return createHash('sha256').update(`${item.kind}\n${item.url}\n${item.selection?.text ?? ''}`).digest('hex').slice(0, 32);
}

const itemsDir = (dir: string): string => path.join(dir, 'items');
const deletedDir = (dir: string): string => path.join(dir, 'deleted');

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The stored item of this key, or null when there is none or the file is damaged (a damaged file is replaced, never trusted). */
function readStored(dir: string, key: string): LikeyItem | null {
  try {
    return parseItem(JSON.parse(fs.readFileSync(path.join(itemsDir(dir), `${key}.json`), 'utf8')));
  } catch {
    return null;
  }
}

function deletedAt(dir: string, key: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(deletedDir(dir), `${key}.json`), 'utf8')) as { deletedAt?: unknown };
    return typeof raw.deletedAt === 'number' ? raw.deletedAt : null;
  } catch {
    return null;
  }
}

export function putItem(dir: string, raw: unknown, merge: boolean): LikeyItem {
  const item = parseItem(raw);
  if (!item) throw new Error('not a valid Likey item');
  const key = itemKey(item);
  const existing = readStored(dir, key);
  const stored = existing ? (merge ? mergeSaved(existing, item) : { ...item, id: existing.id }) : item;
  writeAtomic(path.join(itemsDir(dir), `${key}.json`), JSON.stringify(stored) + '\n');
  fs.rmSync(path.join(deletedDir(dir), `${key}.json`), { force: true }); // an explicit save or undo wins over an earlier delete
  return stored;
}

export function deleteItem(dir: string, raw: unknown, now: number = Date.now()): boolean {
  const item = parseItem(raw);
  if (!item) throw new Error('not a valid Likey item');
  const key = itemKey(item);
  const file = path.join(itemsDir(dir), `${key}.json`);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  writeAtomic(path.join(deletedDir(dir), `${key}.json`), JSON.stringify({ key, deletedAt: now }) + '\n');
  pruneNotes(dir, now);
  return existed;
}

function pruneNotes(dir: string, now: number): void {
  const limit = now - TOMBSTONE_DAYS * 86_400_000;
  try {
    for (const name of fs.readdirSync(deletedDir(dir))) {
      if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
      const at = deletedAt(dir, name.slice(0, -5));
      if (at !== null && at < limit) fs.rmSync(path.join(deletedDir(dir), name), { force: true });
    }
  } catch {
    // nothing deleted yet
  }
}

export function importItems(dir: string, raws: unknown[]): { added: number; existing: number; skipped: number; deleted: number } {
  const result = { added: 0, existing: 0, skipped: 0, deleted: 0 };
  for (const raw of raws) {
    const item = parseItem(raw);
    if (!item) {
      result.skipped++;
      continue;
    }
    const key = itemKey(item);
    if (readStored(dir, key)) {
      result.existing++;
      continue;
    }
    const gone = deletedAt(dir, key);
    if (gone !== null && gone >= item.savedAt) {
      result.deleted++;
      continue;
    }
    writeAtomic(path.join(itemsDir(dir), `${key}.json`), JSON.stringify(item) + '\n');
    result.added++;
  }
  return result;
}

/** Every stored item, newest first (damaged files are skipped). */
export function readAll(dir: string): LikeyItem[] {
  let names: string[];
  try {
    names = fs.readdirSync(itemsDir(dir));
  } catch {
    return [];
  }
  const items: LikeyItem[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    const item = readStored(dir, name.slice(0, -5));
    if (item) items.push(item);
  }
  return items.sort(newestFirst);
}

/** One reply's worth of the list, after `after`; `next` is set when more remain. */
export function listItems(dir: string, after?: Cursor): { items: LikeyItem[]; next?: Cursor } {
  const out: LikeyItem[] = [];
  let bytes = 0;
  for (const item of readAll(dir)) {
    if (after && !isAfter(item, after)) continue;
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + size > LIST_BUDGET && out.length) {
      const last = out[out.length - 1]!;
      return { items: out, next: { savedAt: last.savedAt, id: last.id } };
    }
    out.push(item);
    bytes += size;
  }
  return { items: out };
}

const isCursor = (v: unknown): v is Cursor => typeof v === 'object' && v !== null && typeof (v as Cursor).savedAt === 'number' && typeof (v as Cursor).id === 'string';

/** Answer one request. Never throws: a failure is `{ ok: false, error }`. */
export function handleMessage(dir: string, message: unknown): Reply {
  try {
    if (typeof message !== 'object' || message === null) return { ok: false, error: 'a request is an object' };
    const request = message as Record<string, unknown>;
    switch (request.op) {
      case 'ping':
        return { ok: true, protocol: HOST_PROTOCOL, count: readAll(dir).length };
      case 'put':
        return { ok: true, item: putItem(dir, request.item, request.merge === true) };
      case 'delete':
        return { ok: true, deleted: deleteItem(dir, request.item) };
      case 'import':
        if (!Array.isArray(request.items)) return { ok: false, error: 'import needs an items list' };
        return { ok: true, ...importItems(dir, request.items) };
      case 'list':
        return { ok: true, ...listItems(dir, isCursor(request.after) ? request.after : undefined) };
      default:
        return { ok: false, error: `unknown request ${String(request.op)}` };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
