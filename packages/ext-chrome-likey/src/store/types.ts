import type { LikeyItem } from '../types.ts';

/** Where a page of the list resumes: just after the item with this time and id (newest first). */
export type Cursor = { savedAt: number; id: string };

export type ListOptions = {
  limit: number;
  /** Continue after this item (the `next` of the previous page). */
  after?: Cursor;
  /** Keep only items this accepts (the page's filter). */
  match?: (item: LikeyItem) => boolean;
};

export type ListResult = {
  items: LikeyItem[];
  /** Present when there may be more; pass it as `after` for the next page. */
  next?: Cursor;
};

/** The storage Likey needs. Two implementations: IndexedDB in the browser, memory in tests. */
export interface LikeyStore {
  /** Add or replace the item with this id. */
  put(item: LikeyItem): Promise<void>;
  get(id: string): Promise<LikeyItem | undefined>;
  delete(id: string): Promise<void>;
  /** Items whose `url` is exactly this (the dedupe lookup). */
  findByUrl(url: string): Promise<LikeyItem[]>;
  /** Newest first: by `savedAt` descending, then by id descending, so paging is stable. */
  list(options: ListOptions): Promise<ListResult>;
  /** Every item, newest first (export). */
  all(): Promise<LikeyItem[]>;
  count(): Promise<number>;
}

/** True when `item` comes after `cursor` in the newest-first order. */
export function isAfter(item: Pick<LikeyItem, 'savedAt' | 'id'>, cursor: Cursor): boolean {
  if (item.savedAt !== cursor.savedAt) return item.savedAt < cursor.savedAt;
  return item.id < cursor.id;
}

/** The newest-first comparison used by every store. */
export function newestFirst(a: Pick<LikeyItem, 'savedAt' | 'id'>, b: Pick<LikeyItem, 'savedAt' | 'id'>): number {
  if (a.savedAt !== b.savedAt) return b.savedAt - a.savedAt;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
