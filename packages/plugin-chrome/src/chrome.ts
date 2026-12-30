import { capture } from '@pulpfixer/kit/exec';
import { pluginSettings } from '@pulpfixer/kit/plugin-settings';
import { bridgeFocus, bridgeListJson, type BridgeOptions } from './bridge.js';
import { addPin, checkPinId, matchPins, pinnableUrl, readPins, writePins, type ChromePin, type MatchTab } from './pins.js';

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
  /** The pin this tab is (pins added to the list only): the pin id, or null. Never a URL. */
  pinned?: string | null;
  /** The site's icon: the absolute path of a small PNG pf kept under `~/.pf/chrome/icons/` (additive, `withIcons` only, never for incognito). */
  icon?: string;
}

/** A pinned tab as the panel sees it: title and site, never the URL. */
export interface ChromePinView {
  id: string;
  title: string;
  host: string;
  /** Epoch ms. */
  pinnedAt: number;
  /** Where the pin is open now, or null (Chrome closed, or the tab is gone: Enter opens the page again). */
  open: { window: string; tab: string } | null;
  /** The site's icon, as on a tab (additive). */
  icon?: string;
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
  /** Pinned tabs, oldest first (additive: absent when pins were not asked for). */
  pins?: ChromePinView[];
  /** Why the pins could not be read (a file that is not ours); the list then has no pins. */
  pinsError?: string;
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
 * What the list script printed, checked. This is the only place a full URL exists: it stays inside pf (pin matching and
 * the pin file) and `shapeList` leaves it out. An incognito tab has no title, URL or site, only ids.
 */
export interface RawTab {
  id: string;
  title: string;
  url: string;
  host: string;
}

export interface RawWindow {
  id: string;
  incognito: boolean;
  /** Index of the visible tab, or -1. */
  active: number;
  tabs: RawTab[];
}

export interface RawList {
  running: boolean;
  windows: RawWindow[];
}

/** Checks the list script's output: ids digits only (an entry with another id is dropped). Pure. */
export function parseRawList(raw: string): RawList | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: 'Chrome gave an answer pf could not read' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Chrome gave an answer pf could not read' };
  const o = data as Record<string, unknown>;
  if (o.running !== true) return { running: false, windows: [] };
  if (!Array.isArray(o.windows)) return { error: 'Chrome gave an answer pf could not read' };
  const windows: RawWindow[] = [];
  for (const entry of o.windows) {
    if (!entry || typeof entry !== 'object') continue;
    const w = entry as Record<string, unknown>;
    const id = asString(w.id);
    if (!checkId(id) || !Array.isArray(w.tabs)) continue;
    const incognito = w.mode === 'incognito';
    const tabs: RawTab[] = [];
    for (const t of w.tabs) {
      if (!t || typeof t !== 'object') continue;
      const x = t as Record<string, unknown>;
      const tabId = asString(x.id);
      if (!checkId(tabId)) continue;
      if (incognito) tabs.push({ id: tabId, title: '', url: '', host: '' });
      else {
        const url = asString(x.url);
        tabs.push({ id: tabId, title: asString(x.title).trim(), url, host: hostOf(url) });
      }
    }
    const active = typeof w.active === 'number' && Number.isInteger(w.active) ? w.active : -1;
    windows.push({ id, incognito, active, tabs });
  }
  return { running: true, windows };
}

const tabKey = (windowId: string, tabId: string): string => `${windowId}:${tabId}`;

/** Every open tab for the matcher, front window first. */
const matchTabs = (list: RawList): MatchTab[] =>
  list.windows.flatMap((w) => w.tabs.map((t) => ({ key: tabKey(w.id, t.id), url: t.url, title: t.title, host: t.host })));

/**
 * Shapes the checked list for output: hosts instead of URLs, ids digits only. With `pins` it also marks the pinned tabs
 * and lists the pins (title and site, where each is open). Pure.
 */
export function shapeList(list: RawList, pins?: ChromePin[]): ChromeList {
  const matched = pins ? matchPins(pins, matchTabs(list)) : new Map<string, string>();
  const pinOf = new Map<string, string>();
  for (const [pinId, key] of matched) pinOf.set(key, pinId);
  const windows: ChromeWindow[] = list.windows.map((w, i) => {
    const tabs: ChromeTab[] = w.tabs.map((t) => {
      const base = { id: t.id, title: t.title, host: t.host };
      return pins ? { ...base, pinned: pinOf.get(tabKey(w.id, t.id)) ?? null } : base;
    });
    return { id: w.id, index: i + 1, incognito: w.incognito, tabCount: tabs.length, activeTab: tabs[w.active] ?? tabs[0] ?? null, tabs };
  });
  const out: ChromeList = { schema: CHROME_SCHEMA, running: list.running, windows };
  if (pins) {
    out.pins = pins.map((p) => {
      const key = matched.get(p.id);
      const at = key ? key.indexOf(':') : -1;
      return {
        id: p.id,
        title: p.title,
        host: p.host,
        pinnedAt: p.pinnedAt,
        open: key ? { window: key.slice(0, at), tab: key.slice(at + 1) } : null,
      };
    });
  }
  return out;
}

/** Checks what the list script printed and shapes it (see `shapeList`). Pure. */
export function parseChromeList(raw: string, pins?: ChromePin[]): ChromeList | { error: string } {
  const list = parseRawList(raw);
  return 'error' in list ? list : shapeList(list, pins);
}

function notMac(): ChromeError | null {
  return process.platform === 'darwin' ? null : { error: 'the Chrome plugin works on macOS only (it uses AppleScript)', code: 1 };
}

// MARK: drivers

/**
 * How pf reads and focuses Chrome. `auto` (the default) uses the Chrome bridge extension when a host is connected
 * (`bridge.ts`: no macOS permission needed) and AppleScript otherwise; `bridge` never uses AppleScript; `applescript` never
 * uses the bridge. `PF_CHROME_DRIVER` overrides the saved setting (`pf chrome driver`, `plugins.chrome.driver`).
 */
export type Driver = 'auto' | 'bridge' | 'applescript';
export const DRIVERS: readonly Driver[] = ['auto', 'bridge', 'applescript'];

export const isDriver = (value: unknown): value is Driver => typeof value === 'string' && (DRIVERS as readonly string[]).includes(value);

export function chromeDriver(env: NodeJS.ProcessEnv = process.env): Driver {
  if (isDriver(env.PF_CHROME_DRIVER)) return env.PF_CHROME_DRIVER;
  const saved = pluginSettings('chrome').driver;
  return isDriver(saved) ? saved : 'auto';
}

/** Which way to read Chrome, and the test hooks for each. */
export interface DriverOptions extends BridgeOptions {
  driver?: Driver;
  /** Tests: what brings Chrome to the front after a bridge focus (default `open -a`, which needs no Automation). */
  activate?: () => void;
  /** Tests: is Chrome running (default: the process list). */
  running?: () => boolean | null;
}

const BRIDGE_HINT = 'load the Chrome bridge extension (pf suite enable chrome), or let pf use AppleScript: pf chrome driver auto';

const activateChrome = (): void => {
  if (process.platform === 'darwin') capture(['/usr/bin/open', '-a', CHROME_APP], { timeout: 10_000 });
};

/** Is Google Chrome running? null when that could not be found out. Asked of the process list, so it never triggers a macOS permission prompt. */
export function chromeRunning(): boolean | null {
  if (process.platform !== 'darwin') return null;
  const r = capture(['/usr/bin/pgrep', '-x', CHROME_APP], { timeout: 5000 });
  if (r.status === 0) return true;
  return r.status === 1 ? false : null;
}

/** Chrome's windows with their tabs and URLs (inside pf only), front to back. Does not start Chrome. */
export function listChromeRaw(opts: DriverOptions = {}): RawList | ChromeError {
  const driver = opts.driver ?? chromeDriver();
  if (driver !== 'applescript') {
    const json = bridgeListJson(opts);
    if (json !== null) {
      const parsed = parseRawList(json);
      return 'error' in parsed ? { error: parsed.error, code: 1 } : parsed;
    }
    if (driver === 'bridge') {
      if ((opts.running ?? chromeRunning)() === false) return { running: false, windows: [] };
      return { error: 'the Chrome bridge is not connected', hint: BRIDGE_HINT, code: 1 };
    }
  }
  const bad = notMac();
  if (bad) return bad;
  // asked of the process list first: AppleScript's own "is it running" may ask macOS for permission
  if ((opts.running ?? chromeRunning)() === false) return { running: false, windows: [] };
  const r = capture(listArgv(), { timeout: 20_000 });
  if (!r.ok) {
    const f = describeFailure(r.stderr);
    // Chrome missing is the same as Chrome not running for a list: nothing to switch to
    if (f.error === 'Google Chrome is not installed') return { running: false, windows: [] };
    return f;
  }
  const parsed = parseRawList(r.stdout.trim());
  return 'error' in parsed ? { error: parsed.error, code: 1 } : parsed;
}

/** Chrome's windows with their tabs, front to back, and the pinned tabs. Does not start Chrome. */
export function listChrome(opts: { pinsFile?: string; raw?: RawList } & DriverOptions = {}): ChromeList | ChromeError {
  const raw = opts.raw ?? listChromeRaw(opts);
  if ('error' in raw) return raw;
  const read = readPins(opts.pinsFile);
  // a pins file that is not ours is reported and left alone; the windows still list
  if ('error' in read) return { ...shapeList(raw, []), pinsError: read.error };
  return shapeList(raw, read.pins);
}

/** What a bridge answer of "not there" says, in the words AppleScript's failures use (`focusPin` looks for them). */
function notThere(failure: 'no-window' | 'no-tab', windowId: string, tabId?: string): ChromeError {
  return failure === 'no-tab'
    ? { error: `window ${windowId} has no tab ${tabId}`, hint: 'it may have been closed: pf chrome windows', code: 1 }
    : { error: `no Chrome window ${windowId}`, hint: 'it may have been closed: pf chrome windows', code: 1 };
}

/** Brings a window (and a tab of it) to the front. Returns null on success. */
export function focusChrome(windowId: string, tabId?: string, opts: DriverOptions = {}): ChromeError | null {
  if (!checkId(windowId)) return { error: `"${windowId}" is not a window id (digits, from pf chrome windows)`, code: 2 };
  if (tabId !== undefined && !checkId(tabId)) return { error: `"${tabId}" is not a tab id (digits, from pf chrome windows)`, code: 2 };
  const driver = opts.driver ?? chromeDriver();
  if (driver !== 'applescript') {
    const got = bridgeFocus(windowId, tabId, opts);
    if (got && 'done' in got) {
      // Chrome focused its window; the app itself comes forward through `open -a`, which needs no Automation
      (opts.activate ?? activateChrome)();
      return null;
    }
    // a bridge that answered "not there" is the answer: asking AppleScript too would only make macOS ask for permission
    if (got) return notThere(got.failure, windowId, tabId);
    if (driver === 'bridge') {
      if ((opts.running ?? chromeRunning)() === false) return { error: 'Google Chrome is not running', code: 1 };
      return { error: 'the Chrome bridge is not connected', hint: BRIDGE_HINT, code: 1 };
    }
  }
  const bad = notMac();
  if (bad) return bad;
  if ((opts.running ?? chromeRunning)() === false) return { error: 'Google Chrome is not running', code: 1 };
  const r = capture(focusArgv(windowId, tabId), { timeout: 20_000 });
  if (!r.ok) return describeFailure(r.stderr);
  switch (r.stdout.trim()) {
    case 'ok':
      return null;
    case 'not-running':
      return { error: 'Google Chrome is not running', code: 1 };
    case 'no-tab':
      return notThere('no-tab', windowId, tabId);
    case 'no-window':
      return notThere('no-window', windowId);
    default:
      return { error: 'unexpected answer from Chrome', code: 1 };
  }
}

// MARK: pins

/** Opens a page in Chrome (a new tab, Chrome comes to the front). The URL is a stored pin, checked to be http(s) when read. */
export const openArgv = (url: string): string[] => ['/usr/bin/open', '-a', CHROME_APP, url];

interface PinOptions extends DriverOptions {
  /** Work out the change and write nothing. */
  dryRun?: boolean;
  /** Tests: another pins file, a list that was not asked from Chrome. */
  pinsFile?: string;
  raw?: RawList;
}

function readRaw(opts: PinOptions): RawList | ChromeError {
  return opts.raw ?? listChromeRaw(opts);
}

/**
 * Pins a tab. The URL is taken from Chrome by the ids, never from the caller. An incognito tab and anything that is
 * not a web page (`chrome://`, `file:`) is refused; the same page pinned twice is no change (`added: false`).
 */
export function pinChrome(windowId: string, tabId: string, opts: PinOptions = {}): { pin: ChromePin; added: boolean } | ChromeError {
  if (!checkId(windowId)) return { error: `"${windowId}" is not a window id (digits, from pf chrome windows)`, code: 2 };
  if (!checkId(tabId)) return { error: `"${tabId}" is not a tab id (digits, from pf chrome windows --json)`, code: 2 };
  const raw = readRaw(opts);
  if ('error' in raw) return raw;
  if (!raw.running) return { error: 'Google Chrome is not running', code: 1 };
  const win = raw.windows.find((w) => w.id === windowId);
  if (!win) return { error: `no Chrome window ${windowId}`, hint: 'it may have been closed: pf chrome windows', code: 1 };
  const tab = win.tabs.find((t) => t.id === tabId);
  if (!tab) return { error: `window ${windowId} has no tab ${tabId}`, hint: 'it may have been closed: pf chrome windows', code: 1 };
  if (win.incognito) return { error: 'a tab of an incognito window is never pinned', code: 1 };
  if (!pinnableUrl(tab.url)) return { error: 'only a web page (http or https) can be pinned', hint: 'chrome:// pages and files are not kept', code: 1 };
  const read = readPins(opts.pinsFile);
  if ('error' in read) return { error: read.error, hint: 'pf leaves a pins file it did not write alone: fix or remove it', code: 1 };
  const added = addPin(read.pins, { url: tab.url, title: tab.title || tab.host, host: tab.host });
  if ('error' in added) return added;
  if (added.added && !opts.dryRun) {
    const failed = writePins(added.pins, opts.pinsFile);
    if (failed) return { error: failed, code: 1 };
  }
  return { pin: added.pin, added: added.added };
}

/** What `unpin` takes: a pin id, or the tab it is open in. */
export type UnpinTarget = { pinId: string } | { windowId: string; tabId: string };

/** Takes a pin away. Returns the pin that was removed. */
export function unpinChrome(target: UnpinTarget, opts: PinOptions = {}): { pin: ChromePin } | ChromeError {
  let pinId: string;
  const read = readPins(opts.pinsFile);
  if ('error' in read) return { error: read.error, hint: 'pf leaves a pins file it did not write alone: fix or remove it', code: 1 };
  if ('pinId' in target) {
    if (!checkPinId(target.pinId)) return { error: `"${target.pinId}" is not a pin id (from pf chrome pins)`, code: 2 };
    pinId = target.pinId;
  } else {
    if (!checkId(target.windowId)) return { error: `"${target.windowId}" is not a window id (digits, from pf chrome windows)`, code: 2 };
    if (!checkId(target.tabId)) return { error: `"${target.tabId}" is not a tab id (digits, from pf chrome windows --json)`, code: 2 };
    const raw = readRaw(opts);
    if ('error' in raw) return raw;
    const at = matchPins(read.pins, matchTabs(raw));
    const key = tabKey(target.windowId, target.tabId);
    const found = [...at].find(([, k]) => k === key);
    if (!found) return { error: `that tab (${target.windowId} ${target.tabId}) is not pinned`, hint: 'pinned tabs: pf chrome pins', code: 1 };
    pinId = found[0];
  }
  const pin = read.pins.find((p) => p.id === pinId);
  if (!pin) return { error: `no pinned tab ${pinId}`, hint: 'pinned tabs: pf chrome pins', code: 1 };
  if (!opts.dryRun) {
    const failed = writePins(read.pins.filter((p) => p.id !== pinId), opts.pinsFile);
    if (failed) return { error: failed, code: 1 };
  }
  return { pin };
}

/** Brings a pinned tab up: focuses the open tab of the pin, else opens its page again in Chrome. */
export function focusPin(pinId: string, opts: PinOptions & { run?: (argv: string[]) => { ok: boolean; stderr: string } } = {}): { opened: boolean } | ChromeError {
  if (!checkPinId(pinId)) return { error: `"${pinId}" is not a pin id (from pf chrome pins)`, code: 2 };
  const bad = opts.raw ? null : notMac();
  if (bad) return bad;
  const read = readPins(opts.pinsFile);
  if ('error' in read) return { error: read.error, hint: 'pf leaves a pins file it did not write alone: fix or remove it', code: 1 };
  const pin = read.pins.find((p) => p.id === pinId);
  if (!pin) return { error: `no pinned tab ${pinId}`, hint: 'pinned tabs: pf chrome pins', code: 1 };
  const raw = readRaw(opts);
  if ('error' in raw) return raw;
  const key = matchPins(read.pins, matchTabs(raw)).get(pin.id);
  if (key) {
    const at = key.indexOf(':');
    const failed = focusChrome(key.slice(0, at), key.slice(at + 1), opts);
    // the tab closed between the list and the focus: fall through and open the page again
    if (!failed) return { opened: false };
    if (!/no tab|no Chrome window/.test(failed.error)) return failed;
  }
  if (!pinnableUrl(pin.url)) return { error: 'the pinned page is not a web page', code: 1 };
  const r = (opts.run ?? ((argv) => capture(argv, { timeout: 20_000 })))(openArgv(pin.url));
  if (!r.ok) return { error: 'Chrome could not open the pinned page', hint: r.stderr.split('\n').find(Boolean)?.slice(0, 200), code: 1 };
  return { opened: true };
}
