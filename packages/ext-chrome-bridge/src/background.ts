/**
 * The bridge's service worker. It opens one native messaging port to the helper pf registered
 * (`com.pulpfixer.chrome`) and answers the requests that come back through it: list the windows, focus one.
 * An open native port keeps the worker alive. If the port is not there (Chrome just started, or the helper is not
 * installed yet) the worker tries again whenever Chrome wakes it (a window gets the focus) and once a minute.
 *
 * Nothing runs on a page, no host permission is asked, and the only things sent to pf are window and tab ids,
 * titles and addresses, to a program on this computer that pf started through the browser's own mechanism.
 */
import { BRIDGE_PROTOCOL, FocusClock, handle, parseRequest, type ChromeApi, type Reply, type TabInfo, type WindowInfo } from './bridge.ts';

const HOST_NAME = 'com.pulpfixer.chrome';
const RECONNECT_ALARM = 'pulpfixer-bridge-reconnect';

const clock = new FocusClock();
let port: chrome.runtime.Port | null = null;

const toTab = (t: chrome.tabs.Tab): TabInfo => ({ id: t.id, windowId: t.windowId, title: t.title, url: t.url, pendingUrl: t.pendingUrl, active: t.active });
const toWindow = (w: chrome.windows.Window): WindowInfo => ({ id: w.id, incognito: w.incognito, focused: w.focused, type: w.type, tabs: (w.tabs ?? []).map(toTab) });

const api: ChromeApi = {
  async listWindows() {
    return (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })).map(toWindow);
  },
  async getWindow(id) {
    return chrome.windows.get(id).then(toWindow, () => null);
  },
  async getTab(id) {
    return chrome.tabs.get(id).then(toTab, () => null);
  },
  async activateTab(id) {
    await chrome.tabs.update(id, { active: true });
  },
  async focusWindow(id) {
    await chrome.windows.update(id, { focused: true });
  },
};

function status(text: string): void {
  void chrome.action.setTitle({ title: `pulpfixer Chrome bridge: ${text}` }).catch(() => undefined);
}

function connect(): void {
  if (port) return;
  let p: chrome.runtime.Port;
  try {
    p = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    status('helper not found (pf suite enable chrome)');
    return;
  }
  port = p;
  p.onMessage.addListener((message: unknown) => {
    const m = message as { id?: unknown; op?: unknown; ok?: unknown; error?: unknown } | null;
    if (m?.op === 'hello') {
      status(m.ok === true ? 'connected' : `helper refused: ${typeof m.error === 'string' ? m.error.slice(0, 100) : 'unknown'}`);
      return;
    }
    if (typeof m?.id !== 'number') return;
    const id = m.id;
    const request = parseRequest(message);
    const reply: Promise<Reply> =
      'error' in request ? Promise.resolve({ ok: false, error: 'bad-request', message: request.error }) : handle(request, api, clock);
    void reply.then((r) => {
      try {
        p.postMessage({ id, ...r });
      } catch {
        // the port closed meanwhile: pf asks again
      }
    });
  });
  p.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message; // reading it marks the error as handled
    if (port === p) port = null;
    status(reason && /not found|forbidden/i.test(reason) ? 'helper not found (pf suite enable chrome)' : 'not connected');
  });
  p.postMessage({ op: 'hello', protocol: BRIDGE_PROTOCOL, version: chrome.runtime.getManifest().version });
}

chrome.runtime.onInstalled.addListener(() => connect());
chrome.runtime.onStartup.addListener(() => connect());
chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect();
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) clock.note(windowId, Date.now());
  connect(); // a woken worker with no port opens one
});
connect();
