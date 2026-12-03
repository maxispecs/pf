import { parseItem, sameThing } from './items.ts';
import type { Remote } from './remote.ts';
import type { Cursor, LikeyStore } from './store/types.ts';

const IMPORT_CHUNK = 100;

/** Send pf every item this profile has that pf lacks (pf never overwrites what it holds, and skips what was deleted there). */
export async function pushAll(store: LikeyStore, remote: Remote): Promise<{ sent: number; added: number }> {
  const items = await store.all();
  let added = 0;
  for (let i = 0; i < items.length; i += IMPORT_CHUNK) {
    added += (await remote.import(items.slice(i, i + IMPORT_CHUNK))).added;
  }
  return { sent: items.length, added };
}

/** Bring in what pf holds that this profile lacks: another profile's saves. An item this profile already has (same thing, or same id) stays as it is. */
export async function pullAll(store: LikeyStore, remote: Remote): Promise<{ added: number }> {
  let added = 0;
  let after: Cursor | undefined;
  for (;;) {
    const page = await remote.list(after);
    for (const raw of page.items) {
      const item = parseItem(raw); // what comes back is checked like an import
      if (!item) continue;
      if (await store.get(item.id)) continue;
      if ((await store.findByUrl(item.url)).some((e) => sameThing(e, item))) continue;
      await store.put(item);
      added++;
    }
    if (!page.next || page.items.length === 0) break;
    after = page.next;
  }
  return { added };
}

/** Both ways: pull what other profiles saved, then push what only this one has. */
export async function syncNow(store: LikeyStore, remote: Remote): Promise<{ pulled: number; pushed: number }> {
  const pulled = (await pullAll(store, remote)).added;
  const pushed = (await pushAll(store, remote)).added;
  return { pulled, pushed };
}
