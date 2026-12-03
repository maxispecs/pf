import { parseItem } from './items.ts';
import type { LikeyStore } from './store/types.ts';
import { ITEM_SCHEMA, type LikeyItem } from './types.ts';

/** The export file: what Likey writes, what import reads, and what a later pf bridge will read. */
export type ExportFile = {
  app: 'likey';
  schema: typeof ITEM_SCHEMA;
  exportedAt: string;
  items: LikeyItem[];
};

export function buildExport(items: LikeyItem[], now: number): ExportFile {
  return { app: 'likey', schema: ITEM_SCHEMA, exportedAt: new Date(now).toISOString(), items };
}

export function exportFileName(now: number): string {
  return `likey-${new Date(now).toISOString().slice(0, 10)}.json`;
}

/** Read an export file's text. Throws a readable error when it is not a Likey export; bad items are counted, not fatal. */
export function parseExport(text: string): { items: LikeyItem[]; skipped: number } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('not a JSON file');
  }
  if (typeof data !== 'object' || data === null || (data as { app?: unknown }).app !== 'likey') throw new Error('not a Likey export');
  const file = data as { schema?: unknown; items?: unknown };
  if (file.schema !== ITEM_SCHEMA) throw new Error(`unsupported export schema ${String(file.schema)} (this Likey reads ${ITEM_SCHEMA})`);
  if (!Array.isArray(file.items)) throw new Error('the export has no items list');
  const items: LikeyItem[] = [];
  let skipped = 0;
  for (const raw of file.items) {
    const item = parseItem(raw);
    if (item) items.push(item);
    else skipped++;
  }
  return { items, skipped };
}

/** Add imported items whose id is not stored yet; an existing item is never overwritten. */
export async function importItems(store: LikeyStore, items: LikeyItem[]): Promise<{ added: number; existing: number }> {
  let added = 0;
  let existing = 0;
  for (const item of items) {
    if (await store.get(item.id)) {
      existing++;
      continue;
    }
    await store.put(item);
    added++;
  }
  return { added, existing };
}
