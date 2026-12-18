/**
 * What the extension answers when pf asks (through the host and its local socket): the open Chrome windows with
 * their tabs, and "bring this window (and tab) to the front". Pure over a small `ChromeApi`, so the tests run it
 * without Chrome; `background.ts` is the one place that touches `chrome.*`.
 *
 * The reply of `list` has the shape `pf chrome` already parses from AppleScript (`parseRawList` in plugin-chrome):
 * ids are digit strings, `mode` is `normal` or `incognito`, `active` is the index of the visible tab. An incognito
 * window keeps ids but no title or address. Nothing here reads a page: titles and addresses are what Chrome's
 * `tabs` permission gives.
 */

/** Raise it when the meaning of a field changes; the host and plugin-chrome say which they speak. */
export const BRIDGE_PROTOCOL = 1;

/** Chrome's ids are positive integers; pf and the host pass them as digit strings. */
export const isChromeId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,15}$/.test(value);

export type BridgeRequest = { op: 'list' } | { op: 'focus'; window: string; tab?: string };

/** Checks what the host forwarded. Only the fixed operations pass, ids must be digits. */
export function parseRequest(raw: unknown): BridgeRequest | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'a request is an object' };
  const r = raw as Record<string, unknown>;
  if (r.op === 'list') return { op: 'list' };
  if (r.op === 'focus') {
    if (!isChromeId(r.window)) return { error: 'focus needs a window id (digits)' };
    if (r.tab !== undefined && !isChromeId(r.tab)) return { error: 'a tab id is digits' };
    return r.tab === undefined ? { op: 'focus', window: r.window } : { op: 'focus', window: r.window, tab: r.tab };
  }
  return { error: `unknown request ${String(r.op)}` };
}

export interface TabInfo {
  id?: number;
  windowId?: number;
  title?: string;
  url?: string;
  pendingUrl?: string;
  active?: boolean;
}

export interface WindowInfo {
  id?: number;
  incognito?: boolean;
  focused?: boolean;
  type?: string;
  tabs?: TabInfo[];
}

/** The part of `chrome.windows` / `chrome.tabs` this needs. */
export interface ChromeApi {
  /** Every normal window with its tabs. */
  listWindows(): Promise<WindowInfo[]>;
  getWindow(id: number): Promise<WindowInfo | null>;
  getTab(id: number): Promise<TabInfo | null>;
  activateTab(id: number): Promise<void>;
  focusWindow(id: number): Promise<void>;
}

/** When each window last had the focus (epoch ms), so pf can order windows front to back: `windows.getAll` has no z-order. */
export class FocusClock {
  private readonly seen = new Map<number, number>();

  note(windowId: number, at: number): void {
    this.seen.set(windowId, at);
  }

  at(windowId: number): number {
    return this.seen.get(windowId) ?? 0;
  }

  /** Forget windows that are gone, so the map does not grow for ever. */
  keepOnly(ids: Iterable<number>): void {
    const keep = new Set(ids);
    for (const id of [...this.seen.keys()]) if (!keep.has(id)) this.seen.delete(id);
  }
}

export interface ListedTab {
  id: string;
  title: string;
  url: string;
}

export interface ListedWindow {
  id: string;
  mode: 'normal' | 'incognito';
  /** Index of the visible tab, or -1. */
  active: number;
  /** When the window last had the focus, epoch ms (0 = not seen yet). */
  focusedAt: number;
  tabs: ListedTab[];
}

export type Reply = { ok: true; protocol: number; windows: ListedWindow[] } | { ok: true; protocol: number } | { ok: false; error: string; message: string };

const LIMITS = { title: 500, url: 4096 };
const cut = (text: unknown, max: number): string => (typeof text === 'string' ? text.slice(0, max) : '');
const validId = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/** Shape Chrome's windows for pf, front to back by last focus (a window in focus now is first). */
export function shapeList(windows: WindowInfo[], clock: FocusClock, now: number): ListedWindow[] {
  const listed: ListedWindow[] = [];
  for (const w of windows) {
    if (!validId(w.id)) continue;
    if (w.type !== undefined && w.type !== 'normal') continue;
    const incognito = w.incognito === true;
    if (w.focused) clock.note(w.id, now);
    const tabs: ListedTab[] = [];
    let active = -1;
    for (const t of w.tabs ?? []) {
      if (!validId(t.id)) continue;
      if (t.active) active = tabs.length;
      tabs.push(incognito ? { id: String(t.id), title: '', url: '' } : { id: String(t.id), title: cut(t.title, LIMITS.title), url: cut(t.url ?? t.pendingUrl, LIMITS.url) });
    }
    listed.push({ id: String(w.id), mode: incognito ? 'incognito' : 'normal', active, focusedAt: clock.at(w.id), tabs });
  }
  clock.keepOnly(listed.map((w) => Number(w.id)));
  return listed
    .map((w, i) => ({ w, i }))
    .sort((a, b) => b.w.focusedAt - a.w.focusedAt || a.i - b.i)
    .map((x) => x.w);
}

const fail = (error: string, message: string): Reply => ({ ok: false, error, message });

/** Answer one request. Never throws: a failure is `{ ok: false, error, message }`. */
export async function handle(request: BridgeRequest, api: ChromeApi, clock: FocusClock, now: number = Date.now()): Promise<Reply> {
  try {
    if (request.op === 'list') return { ok: true, protocol: BRIDGE_PROTOCOL, windows: shapeList(await api.listWindows(), clock, now) };
    const windowId = Number(request.window);
    const win = await api.getWindow(windowId);
    if (!win) return fail('no-window', `no Chrome window ${request.window}`);
    if (request.tab !== undefined) {
      const tabId = Number(request.tab);
      const tab = await api.getTab(tabId);
      if (!tab || tab.windowId !== windowId) return fail('no-tab', `window ${request.window} has no tab ${request.tab}`);
      await api.activateTab(tabId);
    }
    await api.focusWindow(windowId);
    clock.note(windowId, now);
    return { ok: true, protocol: BRIDGE_PROTOCOL };
  } catch (e) {
    return fail('failed', e instanceof Error ? e.message : String(e));
  }
}
