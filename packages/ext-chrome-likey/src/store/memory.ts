import type { LikeyItem } from '../types.ts';
import { isAfter, newestFirst, type LikeyStore, type ListOptions, type ListResult } from './types.ts';

/** In-memory store: the tests' stand-in for IndexedDB, with the same ordering and paging rules. */
export class MemoryStore implements LikeyStore {
  private readonly items = new Map<string, LikeyItem>();

  async put(item: LikeyItem): Promise<void> {
    this.items.set(item.id, structuredClone(item));
  }

  async get(id: string): Promise<LikeyItem | undefined> {
    const item = this.items.get(id);
    return item ? structuredClone(item) : undefined;
  }

  async delete(id: string): Promise<void> {
    this.items.delete(id);
  }

  async findByUrl(url: string): Promise<LikeyItem[]> {
    return [...this.items.values()].filter((i) => i.url === url).map((i) => structuredClone(i));
  }

  async list({ limit, after, match }: ListOptions): Promise<ListResult> {
    const sorted = [...this.items.values()].sort(newestFirst);
    const out: LikeyItem[] = [];
    for (const item of sorted) {
      if (after && !isAfter(item, after)) continue;
      if (match && !match(item)) continue;
      if (out.length === limit) return { items: out, next: last(out) };
      out.push(structuredClone(item));
    }
    return { items: out };
  }

  async all(): Promise<LikeyItem[]> {
    return [...this.items.values()].sort(newestFirst).map((i) => structuredClone(i));
  }

  async count(): Promise<number> {
    return this.items.size;
  }
}

const last = (items: LikeyItem[]) => {
  const item = items[items.length - 1]!;
  return { savedAt: item.savedAt, id: item.id };
};
