import { nativeRemote, type Remote } from './remote.ts';
import { recordSyncStatus, syncEnabled } from './settings.ts';

/**
 * Run `action` against pf's copy when "Save to pf" is on, and note the outcome for the settings page. A failure
 * never stops the local save: the item is in this profile either way, and Sync now on the settings page catches pf up.
 */
export async function mirror(action: (remote: Remote) => Promise<unknown>, what: string): Promise<void> {
  try {
    if (!(await syncEnabled())) return;
  } catch {
    return;
  }
  try {
    await action(nativeRemote());
    await recordSyncStatus({ at: Date.now(), ok: true, message: `${what}: sent to pf` });
  } catch (e) {
    await recordSyncStatus({ at: Date.now(), ok: false, message: `${what}: ${e instanceof Error ? e.message : String(e)}` }).catch(() => undefined);
  }
}
