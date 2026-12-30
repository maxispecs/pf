import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRIDGE_PROTOCOL, FocusClock, handle, isChromeId, parseRequest, shapeList, type ChromeApi, type TabInfo, type WindowInfo } from '../src/bridge.ts';

const tab = (id: number, windowId: number, over: Partial<TabInfo> = {}): TabInfo => ({ id, windowId, title: `Tab ${id}`, url: `https://site${id}.example/path?token=x`, active: false, ...over });

/** A fake Chrome: the windows it has, and what was asked of it. */
function fakeApi(windows: WindowInfo[]): ChromeApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listWindows() {
      return windows;
    },
    async getWindow(id) {
      return windows.find((w) => w.id === id) ?? null;
    },
    async getTab(id) {
      return windows.flatMap((w) => w.tabs ?? []).find((t) => t.id === id) ?? null;
    },
    async activateTab(id) {
      calls.push(`tab ${id}`);
    },
    async focusWindow(id) {
      calls.push(`window ${id}`);
    },
  };
}

const sample = (): WindowInfo[] => [
  { id: 1, type: 'normal', focused: false, tabs: [tab(11, 1), tab(12, 1, { active: true })] },
  { id: 2, type: 'normal', focused: true, tabs: [tab(21, 2, { active: true })] },
];

test('isChromeId accepts digit strings only', () => {
  assert.ok(isChromeId('7'));
  assert.ok(isChromeId('123456789012345'));
  for (const bad of ['', '-1', '1.5', '1e3', 'abc', '1234567890123456', 7, null, undefined]) assert.ok(!isChromeId(bad), String(bad));
});

test('parseRequest passes only the fixed operations with digit ids', () => {
  assert.deepEqual(parseRequest({ op: 'list' }), { op: 'list' });
  assert.deepEqual(parseRequest({ op: 'focus', window: '5' }), { op: 'focus', window: '5' });
  assert.deepEqual(parseRequest({ op: 'focus', window: '5', tab: '9', extra: 'dropped' }), { op: 'focus', window: '5', tab: '9' });
  for (const bad of [null, [], 'list', { op: 'eval', code: 'x' }, { op: 'focus' }, { op: 'focus', window: 'x' }, { op: 'focus', window: '1', tab: '../x' }, { op: 'focus', window: 1 }]) {
    assert.ok('error' in (parseRequest(bad) as object), JSON.stringify(bad));
  }
});

test('list shapes windows the way pf parses them: digit ids, the visible tab, the window in focus first', async () => {
  const reply = await handle({ op: 'list' }, fakeApi(sample()), new FocusClock(), 5000);
  assert.ok(reply.ok && 'windows' in reply);
  if (!reply.ok || !('windows' in reply)) return;
  assert.equal(reply.protocol, BRIDGE_PROTOCOL);
  assert.deepEqual(reply.windows.map((w) => w.id), ['2', '1']);
  assert.equal(reply.windows[0]!.focusedAt, 5000);
  assert.equal(reply.windows[1]!.active, 1);
  assert.deepEqual(reply.windows[1]!.tabs[1], { id: '12', title: 'Tab 12', url: 'https://site12.example/path?token=x' });
  assert.equal(reply.windows[0]!.mode, 'normal');
});

test('windows that lost the focus keep their order by when they last had it', () => {
  const clock = new FocusClock();
  clock.note(1, 100);
  clock.note(3, 300);
  clock.note(2, 200);
  const windows: WindowInfo[] = [1, 2, 3, 4].map((id) => ({ id, type: 'normal', tabs: [tab(id * 10, id)] }));
  const listed = shapeList(windows, clock, 999);
  assert.deepEqual(listed.map((w) => w.id), ['3', '2', '1', '4'], 'a window never seen goes last, in Chrome\'s order');
});

test('the clock forgets windows that are gone', () => {
  const clock = new FocusClock();
  clock.note(1, 10);
  clock.note(9, 20);
  shapeList([{ id: 1, type: 'normal', tabs: [] }], clock, 30);
  assert.equal(clock.at(9), 0);
  assert.equal(clock.at(1), 10);
});

test('an incognito window keeps ids but no title or address; popups and bad ids are left out', async () => {
  const windows: WindowInfo[] = [
    { id: 1, type: 'normal', incognito: true, tabs: [tab(11, 1, { active: true, title: 'Private', url: 'https://secret.example/x' })] },
    { id: 2, type: 'popup', tabs: [tab(21, 2)] },
    { id: -1, type: 'normal', tabs: [] },
    { type: 'normal', tabs: [] },
    { id: 3, type: 'normal', tabs: [tab(31, 3), { windowId: 3, title: 'no id' }] },
  ];
  const reply = await handle({ op: 'list' }, fakeApi(windows), new FocusClock(), 1);
  assert.ok(reply.ok && 'windows' in reply);
  if (!reply.ok || !('windows' in reply)) return;
  assert.deepEqual(reply.windows.map((w) => w.id), ['1', '3']);
  assert.equal(reply.windows[0]!.mode, 'incognito');
  assert.deepEqual(reply.windows[0]!.tabs, [{ id: '11', title: '', url: '' }]);
  assert.equal(reply.windows[1]!.tabs.length, 1);
  assert.ok(!JSON.stringify(reply).includes('secret.example'));
});

test('a very long title or address is cut', async () => {
  const windows: WindowInfo[] = [{ id: 1, type: 'normal', tabs: [tab(11, 1, { title: 'T'.repeat(5000), url: 'https://a.example/' + 'x'.repeat(9000) })] }];
  const reply = await handle({ op: 'list' }, fakeApi(windows), new FocusClock(), 1);
  assert.ok(reply.ok && 'windows' in reply);
  if (!reply.ok || !('windows' in reply)) return;
  assert.equal(reply.windows[0]!.tabs[0]!.title.length, 500);
  assert.equal(reply.windows[0]!.tabs[0]!.url.length, 4096);
});

test('focus makes the tab visible, then focuses its window, and notes the focus', async () => {
  const api = fakeApi(sample());
  const clock = new FocusClock();
  const reply = await handle({ op: 'focus', window: '1', tab: '11' }, api, clock, 777);
  assert.deepEqual(reply, { ok: true, protocol: BRIDGE_PROTOCOL });
  assert.deepEqual(api.calls, ['tab 11', 'window 1']);
  assert.equal(clock.at(1), 777);
});

test('focus without a tab only focuses the window', async () => {
  const api = fakeApi(sample());
  assert.deepEqual(await handle({ op: 'focus', window: '2' }, api, new FocusClock()), { ok: true, protocol: BRIDGE_PROTOCOL });
  assert.deepEqual(api.calls, ['window 2']);
});

test('focus says which part is missing and touches nothing', async () => {
  const api = fakeApi(sample());
  const clock = new FocusClock();
  const noWindow = await handle({ op: 'focus', window: '99' }, api, clock);
  assert.ok(!noWindow.ok && noWindow.error === 'no-window');
  const noTab = await handle({ op: 'focus', window: '1', tab: '99' }, api, clock);
  assert.ok(!noTab.ok && noTab.error === 'no-tab');
  const wrongWindow = await handle({ op: 'focus', window: '1', tab: '21' }, api, clock); // tab 21 is in window 2
  assert.ok(!wrongWindow.ok && wrongWindow.error === 'no-tab');
  assert.deepEqual(api.calls, []);
});

test('a failing Chrome call is an answer, not a throw', async () => {
  const api = fakeApi(sample());
  api.focusWindow = async () => {
    throw new Error('window closed');
  };
  const reply = await handle({ op: 'focus', window: '1' }, api, new FocusClock());
  assert.deepEqual(reply, { ok: false, error: 'failed', message: 'window closed' });
  api.listWindows = async () => {
    throw new Error('boom');
  };
  assert.deepEqual(await handle({ op: 'list' }, api, new FocusClock()), { ok: false, error: 'failed', message: 'boom' });
});
