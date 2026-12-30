import { parseItem } from '../items.ts';
import type { LikeyItem } from '../types.ts';
import { isAfter, newestFirst, type LikeyStore, type ListOptions, type ListResult } from './types.ts';

const DB_NAME = 'likey';
const DB_VERSION = 1;
const STORE = 'items';

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });

/** What a record read back must pass: a record that does not parse (damaged or from a newer schema) is left out. */
const checked = (raw: unknown): LikeyItem | undefined => parseItem(raw) ?? undefined;

/**
 * The browser store: one IndexedDB database in the extension's origin, so it stays with this Chrome profile.
 * Items are keyed by id, with an index on `savedAt` (the list, newest first) and one on `url` (the dedupe lookup).
 */
export class IdbStore implements LikeyStore {
  private dbPromise: Promise<IDBDatabase> | undefined;

  constructor(private readonly factory: IDBFactory = indexedDB) {}

  private db(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise((resolve, reject) => {
      const open = this.factory.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        const db = open.result;
        const items = db.createObjectStore(STORE, { keyPath: 'id' });
        items.createIndex('savedAt', 'savedAt');
        items.createIndex('url', 'url');
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error ?? new Error('could not open the Likey database'));
    });
    return this.dbPromise;
  }

  private async store(mode: IDBTransactionMode): Promise<{ store: IDBObjectStore; tx: IDBTransaction }> {
    const tx = (await this.db()).transaction(STORE, mode);
    return { store: tx.objectStore(STORE), tx };
  }

  async put(item: LikeyItem): Promise<void> {
    const { store, tx } = await this.store('readwrite');
    store.put(item);
    await done(tx);
  }

  async get(id: string): Promise<LikeyItem | undefined> {
    const { store } = await this.store('readonly');
    return checked(await request(store.get(id)));
  }

  async delete(id: string): Promise<void> {
    const { store, tx } = await this.store('readwrite');
    store.delete(id);
    await done(tx);
  }

  async findByUrl(url: string): Promise<LikeyItem[]> {
    const { store } = await this.store('readonly');
    const rows = await request(store.index('url').getAll(url));
    return rows.map(checked).filter((i): i is LikeyItem => Boolean(i));
  }

  async list({ limit, after, match }: ListOptions): Promise<ListResult> {
    const { store } = await this.store('readonly');
    const range = after ? IDBKeyRange.upperBound(after.savedAt) : undefined;
    const out: LikeyItem[] = [];
    return new Promise((resolve, reject) => {
      const req = store.index('savedAt').openCursor(range, 'prev');
      req.onerror = () => reject(req.error ?? new Error('IndexedDB cursor failed'));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve({ items: out });
        const item = checked(cursor.value);
        if (item && (!after || isAfter(item, after)) && (!match || match(item))) {
          if (out.length === limit) {
            const last = out[out.length - 1]!;
            return resolve({ items: out, next: { savedAt: last.savedAt, id: last.id } });
          }
          out.push(item);
        }
        cursor.continue();
      };
    });
  }

  async all(): Promise<LikeyItem[]> {
    const { store } = await this.store('readonly');
    const rows = await request(store.getAll());
    return rows.map(checked).filter((i): i is LikeyItem => Boolean(i)).sort(newestFirst);
  }

  async count(): Promise<number> {
    const { store } = await this.store('readonly');
    return request(store.count());
  }
}
