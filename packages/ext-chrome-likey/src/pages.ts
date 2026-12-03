/**
 * Show one of the extension's own pages from an extension page (the popup, the saved page): the tab that already
 * has it, else a new tab. It does not go through the service worker, so it works even when the worker is the
 * previous version (an unpacked extension that was changed on disk but not reloaded in chrome://extensions).
 */
export async function openExtensionPage(page: string): Promise<void> {
  const url = chrome.runtime.getURL(page);
  const [existing] = await chrome.tabs.query({ url }).catch(() => []);
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== undefined) await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url });
}
