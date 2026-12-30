/** Likey's settings, in this profile's `chrome.storage.local` (the extension's own, never synced to a Google account). */
const SYNC_KEY = 'pfSync';
const STATUS_KEY = 'pfSyncStatus';

export type SyncStatus = { at: number; ok: boolean; message: string };

export async function syncEnabled(): Promise<boolean> {
  const got = await chrome.storage.local.get(SYNC_KEY);
  return got[SYNC_KEY] === true;
}

export async function setSyncEnabled(on: boolean): Promise<void> {
  await chrome.storage.local.set({ [SYNC_KEY]: on });
}

export async function readSyncStatus(): Promise<SyncStatus | null> {
  const got = await chrome.storage.local.get(STATUS_KEY);
  const s = got[STATUS_KEY] as Partial<SyncStatus> | undefined;
  return s && typeof s.at === 'number' && typeof s.ok === 'boolean' && typeof s.message === 'string' ? { at: s.at, ok: s.ok, message: s.message } : null;
}

export async function recordSyncStatus(status: SyncStatus): Promise<void> {
  await chrome.storage.local.set({ [STATUS_KEY]: status });
}
