/**
 * Likey's service worker: the toolbar button, the keyboard shortcuts and the context menu all end in `save`.
 *
 * Nothing runs on a page until you ask: on a save the worker injects `content.js` into that tab (permitted by
 * `activeTab`, which a click, a shortcut or a menu item grants), asks it for the page or the selection, and stores
 * the result in IndexedDB.
 */
import { CaptureError, makeItem, pageDraft, selectionDraft, type SelectionRead, type TabInfo } from './capture.ts';
import type { PageExtraction } from './extract/index.ts';
import { saveItem } from './items.ts';
import { mirror } from './mirror.ts';
import { IdbStore } from './store/idb.ts';
import type { LikeyHooks } from './content.ts';
import type { ItemKind } from './types.ts';

export type SaveReply = { ok: true; message: string; updated: boolean } | { ok: false; message: string };
export type OpenSavedRequest = { type: 'open-saved' } | { type: 'open-settings' };
export type SavedBroadcast = { type: 'item-saved' };

const SAVED_PAGE = 'saved.html';
const SETTINGS_PAGE = 'options.html';
const MENU_PAGE = 'likey-save-page';
const MENU_SELECTION = 'likey-save-selection';
const MENU_OPEN = 'likey-open-saved';
const MENU_SETTINGS = 'likey-open-settings';
const BADGE_MS = 2000;

const store = new IdbStore();

// The functions below run inside the page's isolated world: they must be self-contained (no closures), because
// Chrome serializes them. They only call what `content.js` published on `globalThis.__likey`.
const callPage = () => (globalThis as { __likey?: LikeyHooks }).__likey?.page() ?? null;
const callSelection = () => (globalThis as { __likey?: LikeyHooks }).__likey?.selection() ?? null;

// ---- reading the page --------------------------------------------------------------------------------------

async function readPage(tabId: number): Promise<PageExtraction> {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  const [first] = await chrome.scripting.executeScript({ target: { tabId }, func: callPage });
  const result = first?.result as PageExtraction | null | undefined;
  if (!result) throw new CaptureError('Likey could not read this page');
  return result;
}

/**
 * The selection of the frame the menu was used in. A shortcut does not say which frame, so the top frame is tried
 * first, then every frame. If the page cannot be read, the text the menu gave is used without heading or link.
 */
async function readSelection(tabId: number, frameId: number | undefined, fallbackText: string | undefined): Promise<SelectionRead> {
  const targets: chrome.scripting.InjectionTarget[] = frameId === undefined ? [{ tabId, frameIds: [0] }, { tabId, allFrames: true }] : [{ tabId, frameIds: [frameId] }];
  for (const target of targets) {
    try {
      await chrome.scripting.executeScript({ target, files: ['content.js'] });
      const results = await chrome.scripting.executeScript({ target, func: callSelection });
      for (const r of results) {
        const read = r.result as SelectionRead | null | undefined;
        if (read?.text) return read;
      }
    } catch {
      // a frame the extension may not read: try the next target, then the menu's own text
    }
  }
  if (fallbackText?.trim()) return { text: fallbackText };
  throw new CaptureError('Select some text on the page first');
}

// ---- saving ------------------------------------------------------------------------------------------------

async function save(tab: chrome.tabs.Tab | undefined, kind: ItemKind, menu?: { frameId?: number; selectionText?: string }): Promise<SaveReply> {
  try {
    if (!tab?.id) throw new CaptureError('There is no page to save');
    const info: TabInfo = { url: tab.url, title: tab.title, favIconUrl: tab.favIconUrl };
    const draft = kind === 'page' ? pageDraft(await readPage(tab.id), info) : selectionDraft(await readSelection(tab.id, menu?.frameId, menu?.selectionText), info);
    const { item, updated } = await saveItem(store, makeItem(draft, Date.now(), crypto.randomUUID()));
    const message = `${kind === 'page' ? 'Page' : 'Selection'} ${updated ? 'updated' : 'saved'}`;
    void flash(tab.id, '✓', '#2e9d57', message);
    void chrome.runtime.sendMessage({ type: 'item-saved' } satisfies SavedBroadcast).catch(() => undefined); // nobody listening is fine
    await mirror((remote) => remote.put(item, true), 'Save'); // waited for, so the worker is not stopped midway
    return { ok: true, message, updated };
  } catch (e) {
    const message = e instanceof CaptureError ? e.message : `Likey could not save: ${e instanceof Error ? e.message : String(e)}`;
    if (tab?.id) void flash(tab.id, '!', '#d1453b', message);
    return { ok: false, message };
  }
}

/** Whether the tab has selected text the extension can read (any frame). A page it cannot read has none. */
async function hasSelection(tab: chrome.tabs.Tab | undefined): Promise<boolean> {
  if (!tab?.id) return false;
  try {
    await readSelection(tab.id, undefined, undefined);
    return true;
  } catch {
    return false;
  }
}

/** Show a short result on the toolbar icon of that tab. */
async function flash(tabId: number, text: string, color: string, title: string): Promise<void> {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setTitle({ tabId, title: `Likey: ${title}` });
    setTimeout(() => {
      void chrome.action.setBadgeText({ tabId, text: '' }).catch(() => undefined);
      void chrome.action.setTitle({ tabId, title: 'Likey' }).catch(() => undefined);
    }, BADGE_MS);
  } catch {
    // the tab closed meanwhile
  }
}

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

/** Show one of the extension's own pages: the tab that already has it, else a new tab. */
async function openPage(page: string): Promise<void> {
  const url = chrome.runtime.getURL(page);
  const [existing] = await chrome.tabs.query({ url }).catch(() => []);
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== undefined) await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url });
}

const openSaved = (): Promise<void> => openPage(SAVED_PAGE);
const openSettings = (): Promise<void> => openPage(SETTINGS_PAGE);

// ---- wiring ------------------------------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_SELECTION, title: 'Likey: save selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: MENU_PAGE, title: 'Likey: save page', contexts: ['page', 'frame', 'link', 'image'] });
    chrome.contextMenus.create({ id: MENU_OPEN, title: 'Open saved', contexts: ['action'] });
    chrome.contextMenus.create({ id: MENU_SETTINGS, title: 'Settings', contexts: ['action'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SELECTION) void save(tab, 'selection', { frameId: info.frameId, selectionText: info.selectionText });
  else if (info.menuItemId === MENU_PAGE) void save(tab, 'page');
  else if (info.menuItemId === MENU_OPEN) void openSaved();
  else if (info.menuItemId === MENU_SETTINGS) void openSettings();
});

chrome.commands.onCommand.addListener((command, tab) => {
  void (async () => {
    if (command === 'open-saved') return openSaved();
    const target = tab ?? (await activeTab());
    if (command === 'save-page') await save(target, 'page');
    else if (command === 'save-selection') await save(target, 'selection');
  })();
});

/**
 * The toolbar button saves at once (there is no popup): the selected text when there is some, else the page.
 * Opening the saved page and the settings stay in the button's right-click menu.
 */
chrome.action.onClicked.addListener((tab) => {
  void (async () => {
    const target = tab ?? (await activeTab());
    if (await hasSelection(target)) await save(target, 'selection');
    else await save(target, 'page');
  })();
});

chrome.runtime.onMessage.addListener((message: OpenSavedRequest, sender, sendResponse) => {
  // only this extension's own pages may ask
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === 'open-saved' || message?.type === 'open-settings') {
    void (message.type === 'open-saved' ? openSaved() : openSettings()).then(
      () => sendResponse({ ok: true }),
      (e: unknown) => sendResponse({ ok: false, message: e instanceof Error ? e.message : String(e) }),
    );
    return true;
  }
  return false;
});
