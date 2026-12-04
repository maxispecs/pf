import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { focusPin, listChrome, parseChromeList, parseRawList, pinChrome, unpinChrome, openArgv, type RawList } from '../src/chrome.js';
import { MAX_PINS, addPin, checkPinId, matchPins, parsePins, pinnableUrl, readPins, writePins, type ChromePin } from '../src/pins.js';

const TOKEN_URL = 'https://mail.example.com/u/0/?token=SECRET123#inbox';

const raw = (): RawList => ({
  running: true,
  windows: [
    {
      id: '101',
      incognito: false,
      active: 0,
      tabs: [
        { id: '11', title: 'Inbox', url: TOKEN_URL, host: 'mail.example.com' },
        { id: '12', title: 'Pull requests', url: 'https://github.com/org/repo/pulls', host: 'github.com' },
        { id: '13', title: 'Settings', url: 'chrome://settings/', host: 'chrome://settings' },
      ],
    },
    { id: '102', incognito: true, active: 0, tabs: [{ id: '21', title: '', url: '', host: '' }] },
  ],
});

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-chrome-pins-')), 'chrome', 'pins.json');
}

const pin = (over: Partial<ChromePin> = {}): ChromePin => ({
  id: 'aaaaaaaaaaaaaaaa',
  url: 'https://github.com/org/repo/pulls',
  title: 'Pull requests',
  host: 'github.com',
  pinnedAt: 1,
  ...over,
});

test('pin ids are lowercase hex and nothing that reads as an option', () => {
  assert.ok(checkPinId('0123456789abcdef'));
  assert.ok(!checkPinId('--tab'));
  assert.ok(!checkPinId('ABCDEF0123456789'));
  assert.ok(!checkPinId('abc'));
  assert.ok(!checkPinId('a'.repeat(40)));
  assert.ok(!checkPinId('-abcdef012345'));
});

test('only web pages can be pinned', () => {
  assert.ok(pinnableUrl('https://a.test/x?y=1#z'));
  assert.ok(pinnableUrl('http://localhost:3000/'));
  assert.ok(!pinnableUrl('chrome://settings'));
  assert.ok(!pinnableUrl('file:///etc/passwd'));
  assert.ok(!pinnableUrl('javascript:alert(1)'));
  assert.ok(!pinnableUrl('-a'));
  assert.ok(!pinnableUrl(''));
  assert.ok(!pinnableUrl('https://a.test/' + 'x'.repeat(3000)));
});

test('matchPins: same URL, then without the fragment, then site and title; a tab answers to one pin', () => {
  const tabs = [
    { key: '1:1', url: 'https://a.test/page#top', title: 'A', host: 'a.test' },
    { key: '1:2', url: 'https://a.test/page', title: 'A', host: 'a.test' },
    { key: '1:3', url: 'https://b.test/new-path', title: 'B', host: 'b.test' },
  ];
  const pins = [
    pin({ id: '1111111111111111', url: 'https://a.test/page', host: 'a.test', title: 'A' }),
    pin({ id: '2222222222222222', url: 'https://a.test/page#other', host: 'a.test', title: 'A' }),
    pin({ id: '3333333333333333', url: 'https://b.test/old-path', host: 'b.test', title: 'B' }),
    pin({ id: '4444444444444444', url: 'https://gone.test/', host: 'gone.test', title: 'Gone' }),
  ];
  const got = matchPins(pins, tabs);
  assert.equal(got.get('1111111111111111'), '1:2'); // the exact URL wins over the first tab in order
  assert.equal(got.get('2222222222222222'), '1:1'); // the fragment ignored
  assert.equal(got.get('3333333333333333'), '1:3'); // site and title
  assert.equal(got.has('4444444444444444'), false);
});

test('an incognito tab (no URL) never matches', () => {
  const got = matchPins([pin({ url: 'https://a.test/', host: '', title: '' })], [{ key: '2:1', url: '', title: '', host: '' }]);
  assert.equal(got.size, 0);
});

test('the file round trips, is 0600 in a 0700 folder, and is atomic', () => {
  const file = tmpFile();
  assert.deepEqual(readPins(file), { pins: [] });
  const pins = [pin(), pin({ id: 'bbbbbbbbbbbbbbbb', url: 'https://x.test/', host: 'x.test', title: 'X', pinnedAt: 5 })];
  assert.equal(writePins(pins, file), null);
  assert.deepEqual(readPins(file), { pins });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['pins.json']);
});

test('a file that is not ours is an error and is left alone', () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"pins":[{"id":"zz","url":"https://a.test/"}]}');
  assert.ok('error' in readPins(file));
  assert.ok('error' in parsePins('nope'));
  assert.ok('error' in parsePins('[]'));
  assert.ok('error' in parsePins(JSON.stringify({ pins: [{ ...pin(), url: 'javascript:alert(1)' }] })));
  const before = fs.readFileSync(file, 'utf8');
  const got = pinChrome('101', '12', { pinsFile: file, raw: raw() });
  assert.ok('error' in got);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('addPin: the same page again is no change, and there is a cap', () => {
  const first = addPin([], { url: 'https://a.test/', title: 'A', host: 'a.test' }, 10, 'cccccccccccccccc');
  assert.ok(!('error' in first));
  assert.equal(first.added, true);
  const again = addPin(first.pins, { url: 'https://a.test/', title: 'A2', host: 'a.test' });
  assert.ok(!('error' in again));
  assert.equal(again.added, false);
  assert.equal(again.pins.length, 1);
  const full = Array.from({ length: MAX_PINS }, (_, i) => pin({ id: String(i).padStart(16, '0'), url: `https://a.test/${i}` }));
  const over = addPin(full, { url: 'https://new.test/', title: 'N', host: 'new.test' });
  assert.ok('error' in over);
});

test('pinChrome takes the URL from Chrome by ids and refuses what cannot be pinned', () => {
  const file = tmpFile();
  const got = pinChrome('101', '11', { pinsFile: file, raw: raw() });
  assert.ok(!('error' in got));
  assert.equal(got.added, true);
  assert.equal(got.pin.url, TOKEN_URL);
  assert.equal(got.pin.title, 'Inbox');
  assert.equal(got.pin.host, 'mail.example.com');
  assert.ok(checkPinId(got.pin.id));
  const again = pinChrome('101', '11', { pinsFile: file, raw: raw() });
  assert.ok(!('error' in again));
  assert.equal(again.added, false);
  assert.equal((readPins(file) as { pins: ChromePin[] }).pins.length, 1);

  assert.match((pinChrome('101', '13', { pinsFile: file, raw: raw() }) as { error: string }).error, /web page/);
  assert.match((pinChrome('102', '21', { pinsFile: file, raw: raw() }) as { error: string }).error, /incognito/);
  assert.match((pinChrome('999', '1', { pinsFile: file, raw: raw() }) as { error: string }).error, /no Chrome window/);
  assert.match((pinChrome('101', '99', { pinsFile: file, raw: raw() }) as { error: string }).error, /no tab/);
  assert.equal((pinChrome('--x', '1', { pinsFile: file, raw: raw() }) as { code: number }).code, 2);
  assert.match((pinChrome('101', '11', { pinsFile: file, raw: { running: false, windows: [] } }) as { error: string }).error, /not running/);
});

test('a dry run pins nothing', () => {
  const file = tmpFile();
  const got = pinChrome('101', '12', { pinsFile: file, raw: raw(), dryRun: true });
  assert.ok(!('error' in got));
  assert.equal(fs.existsSync(file), false);
});

test('unpin by pin id or by the tab it is open in', () => {
  const file = tmpFile();
  const a = pinChrome('101', '11', { pinsFile: file, raw: raw() }) as { pin: ChromePin };
  const b = pinChrome('101', '12', { pinsFile: file, raw: raw() }) as { pin: ChromePin };
  const byTab = unpinChrome({ windowId: '101', tabId: '11' }, { pinsFile: file, raw: raw() });
  assert.ok(!('error' in byTab));
  assert.equal(byTab.pin.id, a.pin.id);
  assert.equal((unpinChrome({ windowId: '101', tabId: '11' }, { pinsFile: file, raw: raw() }) as { error: string }).error.includes('not pinned'), true);
  assert.equal((unpinChrome({ pinId: 'nothex' }, { pinsFile: file }) as { code: number }).code, 2);
  assert.match((unpinChrome({ pinId: 'dddddddddddddddd' }, { pinsFile: file }) as { error: string }).error, /no pinned tab/);
  const dry = unpinChrome({ pinId: b.pin.id }, { pinsFile: file, dryRun: true });
  assert.ok(!('error' in dry));
  assert.equal((readPins(file) as { pins: ChromePin[] }).pins.length, 1);
  assert.ok(!('error' in unpinChrome({ pinId: b.pin.id }, { pinsFile: file })));
  assert.deepEqual(readPins(file), { pins: [] });
});

test('the list marks pinned tabs and lists pins with title and site, and never a URL', () => {
  const file = tmpFile();
  pinChrome('101', '11', { pinsFile: file, raw: raw() });
  writePins([...(readPins(file) as { pins: ChromePin[] }).pins, pin({ id: 'eeeeeeeeeeeeeeee', url: 'https://closed.test/p?k=SECRET456', host: 'closed.test', title: 'Closed' })], file);
  const got = listChrome({ pinsFile: file, raw: raw() });
  assert.ok(!('error' in got));
  assert.equal(got.pins?.length, 2);
  const open = got.pins![0]!;
  assert.deepEqual(open.open, { window: '101', tab: '11' });
  assert.equal(got.windows[0]!.tabs[0]!.pinned, open.id);
  assert.equal(got.windows[0]!.tabs[1]!.pinned, null);
  assert.equal(got.pins![1]!.open, null);
  const json = JSON.stringify(got);
  assert.ok(!json.includes('SECRET'));
  assert.ok(!json.includes('https://'));
});

test('pins show even when Chrome is not running', () => {
  const file = tmpFile();
  writePins([pin()], file);
  const got = listChrome({ pinsFile: file, raw: { running: false, windows: [] } });
  assert.ok(!('error' in got));
  assert.equal(got.running, false);
  assert.equal(got.pins?.length, 1);
  assert.equal(got.pins![0]!.open, null);
});

test('a pins file that is not ours does not stop the list', () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'garbage');
  const got = listChrome({ pinsFile: file, raw: raw() });
  assert.ok(!('error' in got));
  assert.equal(got.windows.length, 2);
  assert.match(got.pinsError ?? '', /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'garbage');
});

test('parseChromeList without pins has no pin fields; with pins it does', () => {
  const text = JSON.stringify({ running: true, windows: [{ id: '5', mode: 'normal', active: 0, tabs: [{ id: '1', title: 'A', url: 'https://a.test/' }] }] });
  const plain = parseChromeList(text);
  assert.ok(!('error' in plain));
  assert.equal('pins' in plain, false);
  assert.equal('pinned' in plain.windows[0]!.tabs[0]!, false);
  const pinned = parseChromeList(text, [pin({ url: 'https://a.test/', host: 'a.test', title: 'A' })]);
  assert.ok(!('error' in pinned));
  assert.equal(pinned.windows[0]!.tabs[0]!.pinned, 'aaaaaaaaaaaaaaaa');
  assert.ok('error' in parseRawList('nope'));
});

test('focusPin focuses an open tab, else opens the page again with a fixed argv', () => {
  const file = tmpFile();
  const a = pinChrome('101', '12', { pinsFile: file, raw: raw() }) as { pin: ChromePin };
  writePins([...(readPins(file) as { pins: ChromePin[] }).pins, pin({ id: 'ffffffffffffffff', url: 'https://closed.test/p', host: 'closed.test', title: 'Closed' })], file);
  const calls: string[][] = [];
  const run = (argv: string[]) => {
    calls.push(argv);
    return { ok: true, stderr: '' };
  };
  // not open: the page is opened again
  const reopened = focusPin('ffffffffffffffff', { pinsFile: file, raw: raw(), run });
  assert.deepEqual(reopened, { opened: true });
  assert.deepEqual(calls, [['/usr/bin/open', '-a', 'Google Chrome', 'https://closed.test/p']]);
  assert.deepEqual(openArgv('https://x.test/').slice(0, 3), ['/usr/bin/open', '-a', 'Google Chrome']);
  // bad and unknown ids
  assert.equal((focusPin('--tab', { pinsFile: file, raw: raw(), run }) as { code: number }).code, 2);
  assert.match((focusPin('dddddddddddddddd', { pinsFile: file, raw: raw(), run }) as { error: string }).error, /no pinned tab/);
  assert.ok(a.pin.id);
});
