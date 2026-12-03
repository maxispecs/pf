import type { Cursor } from './store/types.ts';
import type { LikeyItem } from './types.ts';

/** The name pf registers the native messaging host under (`com.pulpfixer.likey.json` in the browser's NativeMessagingHosts folder). */
export const HOST_NAME = 'com.pulpfixer.likey';

/** pf's copy of the saved items: the same operations the host answers (`host/state.ts`). */
export interface Remote {
  ping(): Promise<{ protocol: number; count: number }>;
  /** `merge` for a save, otherwise the item replaces the stored one. Resolves with the item pf now holds. */
  put(item: LikeyItem, merge: boolean): Promise<LikeyItem>;
  delete(item: LikeyItem): Promise<void>;
  import(items: LikeyItem[]): Promise<{ added: number; existing: number; skipped: number; deleted: number }>;
  list(after?: Cursor): Promise<{ items: LikeyItem[]; next?: Cursor }>;
}

type Send = (message: unknown) => Promise<unknown>;

/** Turn the browser's messages about a missing or forbidden host into something that says what to do. */
export function describeHostError(message: string): string {
  if (/not found/i.test(message)) return "pf's helper is not registered in this browser: run pf suite enable likey";
  if (/forbidden/i.test(message)) return "pf's helper does not accept this extension: run pf suite enable likey again";
  if (/exited|disconnected/i.test(message)) return "pf's helper stopped (is node installed?): run pf suite enable likey again";
  return message;
}

/** A `Remote` over any request function (the browser's `sendNativeMessage` in the extension, the host's handler in tests). */
export function remoteOver(send: Send): Remote {
  const call = async (message: unknown): Promise<Record<string, unknown>> => {
    const reply = (await send(message)) as { ok?: unknown; error?: unknown } | undefined;
    if (!reply || typeof reply !== 'object') throw new Error('pf did not answer');
    if (reply.ok !== true) throw new Error(typeof reply.error === 'string' ? reply.error : 'pf refused the request');
    return reply as Record<string, unknown>;
  };
  return {
    async ping() {
      const r = await call({ op: 'ping' });
      return { protocol: Number(r.protocol), count: Number(r.count) };
    },
    async put(item, merge) {
      const r = await call({ op: 'put', item, merge });
      return r.item as LikeyItem;
    },
    async delete(item) {
      await call({ op: 'delete', item });
    },
    async import(items) {
      const r = await call({ op: 'import', items });
      return { added: Number(r.added), existing: Number(r.existing), skipped: Number(r.skipped), deleted: Number(r.deleted) };
    },
    async list(after) {
      const r = await call(after ? { op: 'list', after } : { op: 'list' });
      return { items: r.items as LikeyItem[], ...(r.next ? { next: r.next as Cursor } : {}) };
    },
  };
}

/** The remote the extension uses: Chrome starts pf's helper for each request. Needs the `nativeMessaging` permission. */
export function nativeRemote(): Remote {
  return remoteOver(async (message) => {
    try {
      return await chrome.runtime.sendNativeMessage(HOST_NAME, message as object);
    } catch (e) {
      throw new Error(describeHostError(e instanceof Error ? e.message : String(e)));
    }
  });
}
