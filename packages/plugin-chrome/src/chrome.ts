import { capture } from '@pulpfixer/kit/exec';

/** The JSON of `pf chrome windows --json` carries this; raise it when a field changes meaning (the switcher panel checks it). */
export const CHROME_SCHEMA = 1;

/** The one app this plugin talks to. Another Chromium browser would be another name here. */
export const CHROME_APP = 'Google Chrome';
export const CHROME_BUNDLE_ID = 'com.google.Chrome';

export interface ChromeTab {
  /** Chrome's tab id, digits only. */
  id: string;
  title: string;
  /** The site only (`github.com`, `chrome://settings`): never the full URL, which can hold tokens. */
  host: string;
}

export interface ChromeWindow {
  /** Chrome's window id, digits only. */
  id: string;
  /** 1 = frontmost window. */
  index: number;
  incognito: boolean;
  tabCount: number;
  /** The visible tab. An incognito window has no titles or hosts, only ids. */
  activeTab: ChromeTab | null;
  tabs: ChromeTab[];
}

export interface ChromeList {
  schema: number;
  /** false when Chrome is not running or not installed: the list is then empty and Chrome was not started. */
  running: boolean;
  windows: ChromeWindow[];
}

/** An id that pf prints and the panel hands back: digits only, so it can never be read as an option. */
export const checkId = (value: string): boolean => /^\d{1,15}$/.test(value);

/** `github.com` for a web page (a leading `www.` dropped), `chrome://settings` for an internal page, else ''. */
export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname.replace(/^www\./, '');
    if (u.protocol === 'chrome:' || u.protocol === 'chrome-untrusted:') return `chrome://${u.hostname}`;
    if (u.protocol === 'file:') return 'file';
    return '';
  } catch {
    return '';
  }
}

/**
 * Lists the windows front to back. The scripts are fixed text: nothing a user or a page controls is ever put into
 * them, ids go in as arguments. `running()` is asked first so listing never starts Chrome.
 */
const LIST_SCRIPT = `
function run() {
  var chrome = Application('${CHROME_APP}');
  if (!chrome.running()) return JSON.stringify({ running: false, windows: [] });
  var wins = chrome.windows();
  var result = [];
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    var ids = w.tabs.id();
    var titles = w.tabs.title();
    var urls = w.tabs.url();
    var tabs = [];
    for (var j = 0; j < ids.length; j++) tabs.push({ id: String(ids[j]), title: String(titles[j]), url: String(urls[j]) });
    result.push({ id: String(w.id()), mode: String(w.mode()), active: Number(w.activeTabIndex()) - 1, tabs: tabs });
  }
  return JSON.stringify({ running: true, windows: result });
}
`;

/** Makes a tab (when given) the visible one, then brings the window and Chrome to the front. */
const FOCUS_SCRIPT = `
function run(argv) {
  var chrome = Application('${CHROME_APP}');
  if (!chrome.running()) return 'not-running';
  var wins = chrome.windows();
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    if (String(w.id()) !== argv[0]) continue;
    if (argv.length > 1) {
      var ids = w.tabs.id();
      var at = -1;
      for (var j = 0; j < ids.length; j++) if (String(ids[j]) === argv[1]) at = j;
      if (at < 0) return 'no-tab';
      w.activeTabIndex = at + 1;
    }
    w.index = 1;
    chrome.activate();
    return 'ok';
  }
  return 'no-window';
}
`;

export const listArgv = (): string[] => ['/usr/bin/osascript', '-l', 'JavaScript', '-e', LIST_SCRIPT];

export function focusArgv(windowId: string, tabId?: string): string[] {
  return ['/usr/bin/osascript', '-l', 'JavaScript', '-e', FOCUS_SCRIPT, windowId, ...(tabId !== undefined ? [tabId] : [])];
}

/** A failure with something to do about it. */
export interface ChromeError {
  error: string;
  hint?: string;
  /** 2 for a bad argument, 1 otherwise. */
  code: number;
}

const AUTOMATION_HINT = 'allow it in System Settings > Privacy & Security > Automation (the app that runs pf, or pulpfixer, needs "Google Chrome")';

/** Turns osascript's stderr into a message and a hint. */
export function describeFailure(stderr: string): ChromeError {
  if (/-1743|not authorized/i.test(stderr)) return { error: 'macOS does not let this app control Google Chrome', hint: AUTOMATION_HINT, code: 1 };
  if (/-1712|timed out/i.test(stderr)) return { error: 'Google Chrome did not answer in time', hint: 'is a dialog open in Chrome? try again', code: 1 };
  if (/-2700|-10814|can.t be found|application isn.t running/i.test(stderr)) return { error: 'Google Chrome is not installed', code: 1 };
  const first = stderr.split('\n').map((l) => l.trim()).find(Boolean);
  return { error: first ? `osascript failed: ${first.slice(0, 200)}` : 'osascript failed', code: 1 };
}

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Checks what the list script printed and shapes it: hosts instead of URLs, no titles or hosts for an incognito
 * window, ids digits only (an entry with another id is dropped). Pure.
 */
export function parseChromeList(raw: string): ChromeList | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: 'Chrome gave an answer pf could not read' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Chrome gave an answer pf could not read' };
  const o = data as Record<string, unknown>;
  if (o.running !== true) return { schema: CHROME_SCHEMA, running: false, windows: [] };
  if (!Array.isArray(o.windows)) return { error: 'Chrome gave an answer pf could not read' };
  const windows: ChromeWindow[] = [];
  for (const entry of o.windows) {
    if (!entry || typeof entry !== 'object') continue;
    const w = entry as Record<string, unknown>;
    const id = asString(w.id);
    if (!checkId(id) || !Array.isArray(w.tabs)) continue;
    const incognito = w.mode === 'incognito';
    const tabs: ChromeTab[] = [];
    for (const t of w.tabs) {
      if (!t || typeof t !== 'object') continue;
      const x = t as Record<string, unknown>;
      const tabId = asString(x.id);
      if (!checkId(tabId)) continue;
      tabs.push(incognito ? { id: tabId, title: '', host: '' } : { id: tabId, title: asString(x.title).trim(), host: hostOf(asString(x.url)) });
    }
    const at = typeof w.active === 'number' && Number.isInteger(w.active) ? w.active : -1;
    windows.push({ id, index: windows.length + 1, incognito, tabCount: tabs.length, activeTab: tabs[at] ?? tabs[0] ?? null, tabs });
  }
  return { schema: CHROME_SCHEMA, running: true, windows };
}

function notMac(): ChromeError | null {
  return process.platform === 'darwin' ? null : { error: 'the Chrome plugin works on macOS only (it uses AppleScript)', code: 1 };
}

/** Chrome's windows with their tabs, front to back. Does not start Chrome. */
export function listChrome(): ChromeList | ChromeError {
  const bad = notMac();
  if (bad) return bad;
  const r = capture(listArgv(), { timeout: 20_000 });
  if (!r.ok) {
    const f = describeFailure(r.stderr);
    // Chrome missing is the same as Chrome not running for a list: nothing to switch to
    if (f.error === 'Google Chrome is not installed') return { schema: CHROME_SCHEMA, running: false, windows: [] };
    return f;
  }
  const parsed = parseChromeList(r.stdout.trim());
  return 'error' in parsed ? { error: parsed.error, code: 1 } : parsed;
}

/** Brings a window (and a tab of it) to the front. Returns null on success. */
export function focusChrome(windowId: string, tabId?: string): ChromeError | null {
  if (!checkId(windowId)) return { error: `"${windowId}" is not a window id (digits, from pf chrome windows)`, code: 2 };
  if (tabId !== undefined && !checkId(tabId)) return { error: `"${tabId}" is not a tab id (digits, from pf chrome windows)`, code: 2 };
  const bad = notMac();
  if (bad) return bad;
  const r = capture(focusArgv(windowId, tabId), { timeout: 20_000 });
  if (!r.ok) return describeFailure(r.stderr);
  switch (r.stdout.trim()) {
    case 'ok':
      return null;
    case 'not-running':
      return { error: 'Google Chrome is not running', code: 1 };
    case 'no-tab':
      return { error: `window ${windowId} has no tab ${tabId}`, hint: 'it may have been closed: pf chrome windows', code: 1 };
    case 'no-window':
      return { error: `no Chrome window ${windowId}`, hint: 'it may have been closed: pf chrome windows', code: 1 };
    default:
      return { error: 'unexpected answer from Chrome', code: 1 };
  }
}
