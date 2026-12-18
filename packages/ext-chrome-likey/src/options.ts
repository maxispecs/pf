/**
 * The settings page: the one option so far, "Also save to pf". Turning it on asks Chrome for the optional
 * `nativeMessaging` permission (the click is the gesture it needs), checks pf's helper answers, and then brings
 * the two copies together. Turning it off stops sending and gives the permission back.
 */
import { nativeRemote } from './remote.ts';
import { readSyncStatus, recordSyncStatus, setSyncEnabled, syncEnabled } from './settings.ts';
import { IdbStore } from './store/idb.ts';
import { syncNow } from './sync.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const toggle = $<HTMLInputElement>('pf-sync');
const syncBtn = $<HTMLButtonElement>('sync-now');
const result = $('sync-result');
const statusEl = $('status');
const store = new IdbStore();
const PERMISSION: chrome.permissions.Permissions = { permissions: ['nativeMessaging'] };

function say(message: string, ok: boolean): void {
  result.textContent = message;
  result.className = ok ? 'ok' : 'error';
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function showStatus(): Promise<void> {
  const s = await readSyncStatus();
  statusEl.textContent = s ? `Last: ${s.message} (${new Date(s.at).toLocaleString()})` : '';
  statusEl.className = s && !s.ok ? 'error' : 'muted';
  syncBtn.disabled = !toggle.checked;
}

/** Bring this profile and pf level; the text says what moved. */
async function runSync(): Promise<void> {
  const { pulled, pushed } = await syncNow(store, nativeRemote());
  const message = `Synced: ${pulled} from pf, ${pushed} to pf`;
  say(message, true);
  await recordSyncStatus({ at: Date.now(), ok: true, message });
}

async function turnOn(): Promise<void> {
  say('Asking Chrome...', true);
  if (!(await chrome.permissions.request(PERMISSION))) throw new Error('Chrome did not give Likey the permission to talk to pf');
  const info = await nativeRemote().ping(); // fails with a hint when pf's helper is not registered
  await setSyncEnabled(true);
  say(`Connected to pf (${info.count} ${info.count === 1 ? 'item' : 'items'} there). Syncing...`, true);
  await runSync();
}

toggle.addEventListener('change', () => {
  toggle.disabled = true;
  const wanted = toggle.checked;
  void (async () => {
    try {
      if (wanted) await turnOn();
      else {
        await setSyncEnabled(false);
        await chrome.permissions.remove(PERMISSION).catch(() => false);
        say('Saving to pf is off', true);
      }
    } catch (e) {
      toggle.checked = !wanted;
      if (wanted) await setSyncEnabled(false).catch(() => undefined);
      say(messageOf(e), false);
    } finally {
      toggle.disabled = false;
      await showStatus();
    }
  })();
});

syncBtn.addEventListener('click', () => {
  syncBtn.disabled = true;
  void runSync()
    .catch((e: unknown) => say(messageOf(e), false))
    .finally(() => void showStatus());
});

void (async () => {
  toggle.checked = await syncEnabled();
  await showStatus();
})();
