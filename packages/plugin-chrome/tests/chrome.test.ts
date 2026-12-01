import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHROME_SCHEMA, checkId, describeFailure, focusArgv, focusChrome, hostOf, listArgv, parseChromeList } from '../src/chrome.js';
import { chromePlugin } from '../src/index.js';

const sample = JSON.stringify({
  running: true,
  windows: [
    {
      id: '101',
      mode: 'normal',
      active: 1,
      tabs: [
        { id: '11', title: 'Inbox', url: 'https://mail.example.com/u/0/#inbox?token=secret' },
        { id: '12', title: ' Pull requests ', url: 'https://www.github.com/org/repo/pulls' },
      ],
    },
    { id: '102', mode: 'incognito', active: 0, tabs: [{ id: '21', title: 'Private thing', url: 'https://secret.example.org/x' }] },
    { id: 'abc', mode: 'normal', active: 0, tabs: [] },
  ],
});

test('hostOf keeps the site and drops the path, query and a leading www', () => {
  assert.equal(hostOf('https://www.github.com/org/repo?x=1#y'), 'github.com');
  assert.equal(hostOf('http://localhost:3000/a'), 'localhost');
  assert.equal(hostOf('chrome://settings/passwords'), 'chrome://settings');
  assert.equal(hostOf('file:///Users/me/secret.pdf'), 'file');
  assert.equal(hostOf('about:blank'), '');
  assert.equal(hostOf('not a url'), '');
});

test('checkId accepts digits only', () => {
  assert.ok(checkId('101'));
  assert.ok(!checkId(''));
  assert.ok(!checkId('-1'));
  assert.ok(!checkId('1 2'));
  assert.ok(!checkId('--tab'));
  assert.ok(!checkId('1'.repeat(40)));
});

test('parseChromeList shapes windows: hosts only, the active tab, front to back, bad ids dropped', () => {
  const got = parseChromeList(sample);
  assert.ok(!('error' in got));
  assert.equal(got.schema, CHROME_SCHEMA);
  assert.equal(got.running, true);
  assert.deepEqual(got.windows.map((w) => [w.id, w.index, w.tabCount]), [['101', 1, 2], ['102', 2, 1]]);
  const first = got.windows[0]!;
  assert.deepEqual(first.activeTab, { id: '12', title: 'Pull requests', host: 'github.com' });
  assert.equal(first.tabs[0]!.host, 'mail.example.com');
  // a full URL (with its token) never leaves the parser
  assert.ok(!JSON.stringify(got).includes('secret'));
});

test('an incognito window has ids but no titles or sites', () => {
  const got = parseChromeList(sample);
  assert.ok(!('error' in got));
  const priv = got.windows[1]!;
  assert.equal(priv.incognito, true);
  assert.deepEqual(priv.activeTab, { id: '21', title: '', host: '' });
  assert.ok(!JSON.stringify(priv).includes('Private'));
});

test('not running is an empty list; garbage is an error', () => {
  assert.deepEqual(parseChromeList('{"running":false,"windows":[]}'), { schema: CHROME_SCHEMA, running: false, windows: [] });
  assert.ok('error' in parseChromeList('nope'));
  assert.ok('error' in parseChromeList('[]'));
  assert.ok('error' in parseChromeList('{"running":true}'));
});

test('a window with no tabs has no active tab; an out of range active index falls back to the first', () => {
  const got = parseChromeList(JSON.stringify({ running: true, windows: [{ id: '5', mode: 'normal', active: 9, tabs: [{ id: '1', title: 'A', url: 'https://a.test/' }] }, { id: '6', mode: 'normal', active: 0, tabs: [] }] }));
  assert.ok(!('error' in got));
  assert.equal(got.windows[0]!.activeTab?.title, 'A');
  assert.equal(got.windows[1]!.activeTab, null);
});

test('the scripts are fixed text and ids travel as arguments', () => {
  assert.deepEqual(focusArgv('101').slice(0, 4), ['/usr/bin/osascript', '-l', 'JavaScript', '-e']);
  assert.deepEqual(focusArgv('101').slice(5), ['101']);
  assert.deepEqual(focusArgv('101', '12').slice(5), ['101', '12']);
  assert.ok(!focusArgv('101', '12')[4]!.includes('101'));
  assert.equal(listArgv().length, 5);
});

test('focusChrome refuses an id that is not digits before running anything', () => {
  assert.equal(focusChrome('1; do shell script "x"')?.code, 2);
  assert.equal(focusChrome('1', '--x')?.code, 2);
});

test('osascript failures say what to do', () => {
  const denied = describeFailure('execution error: Not authorized to send Apple events to Google Chrome. (-1743)');
  assert.match(denied.error, /control Google Chrome/);
  assert.match(denied.hint ?? '', /Automation/);
  assert.match(describeFailure('execution error: Application can\u2019t be found. (-2700)').error, /not installed/);
  assert.match(describeFailure('').error, /osascript failed/);
});

test('the plugin has a command and no agent tools', () => {
  assert.equal(chromePlugin.name, 'chrome');
  assert.deepEqual(chromePlugin.commands.map((c) => c.name), ['chrome']);
  assert.equal(chromePlugin.tools, undefined);
});
