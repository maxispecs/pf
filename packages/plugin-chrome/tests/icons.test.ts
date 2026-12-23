import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseChromeList } from '../src/chrome.js';
import { faviconFiles, iconFileName, iconHost, iconQuery, isPng, loadIcons, parseIconRows, withIcons } from '../src/icons.js';

/** A valid PNG header (signature + IHDR) padded to look like a small file. */
function fakePng(width = 32, height = 32, size = 200): Buffer {
  const b = Buffer.alloc(size);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pf-icons-test-'));
const hasSqlite = fs.existsSync('/usr/bin/sqlite3');

test('iconHost accepts site names only', () => {
  assert.ok(iconHost('github.com'));
  assert.ok(iconHost('localhost'));
  assert.ok(iconHost('192.168.0.1'));
  assert.ok(!iconHost(''));
  assert.ok(!iconHost('file'));
  assert.ok(!iconHost('chrome://settings'));
  assert.ok(!iconHost("a'; drop table x; --"));
  assert.ok(!iconHost('-bad.com'));
  assert.ok(!iconHost('a b.com'));
});

test('iconFileName is a hash: stable, no site name in it', () => {
  assert.equal(iconFileName('github.com'), iconFileName('GitHub.com'));
  assert.match(iconFileName('github.com'), /^[0-9a-f]{24}\.png$/);
  assert.ok(!iconFileName('github.com').includes('github'));
});

test('isPng checks the signature, IHDR and the size', () => {
  assert.ok(isPng(fakePng()));
  assert.ok(!isPng(Buffer.from('GIF89a'.padEnd(200, 'x'))));
  assert.ok(!isPng(fakePng(4000, 4000)));
  assert.ok(!isPng(fakePng(0, 10)));
  assert.ok(!isPng(Buffer.alloc(10)));
});

test('iconQuery matches page URLs by index range, never a wildcard, and skips bad hosts', () => {
  const sql = iconQuery(['github.com', "x';--"]);
  assert.ok(sql.includes("'https://github.com/'") && sql.includes("'https://github.com0'"));
  assert.ok(sql.includes("'http://www.github.com:'") && sql.includes("'http://www.github.com;'"));
  assert.ok(!/like/i.test(sql));
  assert.ok(!sql.includes('drop') && !sql.includes('x--'));
  assert.equal(sql.split('\n').length, 1);
});

test('parseIconRows keeps PNGs for valid hosts and drops everything else', () => {
  const png = fakePng();
  const text = [`github.com|${png.toString('hex').toUpperCase()}`, `bad host|${png.toString('hex')}`, `gif.com|${Buffer.from('GIF89a'.padEnd(200, 'x')).toString('hex')}`, 'nohex.com|zz', 'x'].join('\n');
  const got = parseIconRows(text);
  assert.deepEqual([...got.keys()], ['github.com']);
  assert.ok(got.get('github.com')!.equals(png));
});

test('faviconFiles lists the profiles that have a Favicons file, Default first', () => {
  const dir = tmp();
  for (const p of ['Profile 10', 'Profile 2', 'Default', 'Guest Profile', 'Empty']) fs.mkdirSync(path.join(dir, p));
  for (const p of ['Profile 10', 'Profile 2', 'Default', 'Guest Profile']) fs.writeFileSync(path.join(dir, p, 'Favicons'), '');
  assert.deepEqual(faviconFiles(dir).map((f) => path.basename(path.dirname(f))), ['Default', 'Profile 2', 'Profile 10']);
  assert.deepEqual(faviconFiles(path.join(dir, 'missing')), []);
});

test('loadIcons keeps what Chrome has, uses the cache after, and remembers a miss', () => {
  const chromeDir = tmp();
  const dir = path.join(tmp(), 'icons');
  fs.mkdirSync(path.join(chromeDir, 'Default'));
  fs.writeFileSync(path.join(chromeDir, 'Default', 'Favicons'), 'not a database');
  const png = fakePng();
  let calls = 0;
  const run = (argv: string[]) => {
    calls++;
    assert.equal(argv[1], '-readonly');
    // the live file is never the one that is read
    assert.notEqual(argv[2], path.join(chromeDir, 'Default', 'Favicons'));
    return { ok: true, stdout: `github.com|${png.toString('hex')}\n` };
  };
  const first = loadIcons(['github.com', 'nothing.example'], { dir, chromeDir, run });
  assert.deepEqual([...first.keys()], ['github.com']);
  assert.ok(fs.readFileSync(first.get('github.com')!).equals(png));
  assert.equal(fs.statSync(first.get('github.com')!).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(calls, 1);
  // a second look asks Chrome for nothing: one has an icon, the other a fresh "none"
  const second = loadIcons(['github.com', 'nothing.example'], { dir, chromeDir, run });
  assert.deepEqual([...second.keys()], ['github.com']);
  assert.equal(calls, 1);
  // a day later the miss is tried again
  loadIcons(['nothing.example'], { dir, chromeDir, run, now: Date.now() + 2 * 24 * 60 * 60 * 1000 });
  assert.equal(calls, 2);
});

test('loadIcons gives nothing (and writes nothing) when Chrome has no favicon file', () => {
  const dir = path.join(tmp(), 'icons');
  const got = loadIcons(['github.com'], { dir, chromeDir: path.join(tmp(), 'none'), run: () => assert.fail('no run') });
  assert.equal(got.size, 0);
  assert.ok(!fs.existsSync(dir));
});

test('loadIcons reads a real Chrome-shaped database through sqlite3', { skip: !hasSqlite }, () => {
  const chromeDir = tmp();
  const dir = path.join(tmp(), 'icons');
  fs.mkdirSync(path.join(chromeDir, 'Default'));
  const db = path.join(chromeDir, 'Default', 'Favicons');
  const small = fakePng(16, 16, 100);
  const big = fakePng(64, 64, 300);
  const sql = [
    'create table icon_mapping (id integer primary key, page_url longvarchar not null, icon_id integer);',
    'create table favicon_bitmaps (id integer primary key, icon_id integer not null, last_updated integer, image_data blob, width integer, height integer);',
    "insert into icon_mapping (page_url, icon_id) values ('https://github.com/org/repo/pulls?x=1', 1), ('http://localhost:3000/app', 2), ('https://githubx.com/', 3), ('https://www.example.org/a', 4);",
    `insert into favicon_bitmaps (icon_id, image_data, width, height) values (1, x'${small.toString('hex')}', 16, 16), (1, x'${big.toString('hex')}', 64, 64), (2, x'${small.toString('hex')}', 16, 16), (3, x'${big.toString('hex')}', 64, 64), (4, x'${small.toString('hex')}', 16, 16);`,
  ].join('\n');
  const made = spawnSync('/usr/bin/sqlite3', [db, sql]);
  assert.equal(made.status, 0, String(made.stderr));
  const got = loadIcons(['github.com', 'localhost', 'example.org', 'gitlab.com'], { dir, chromeDir });
  assert.deepEqual([...got.keys()].sort(), ['example.org', 'github.com', 'localhost']);
  // the 64 px bitmap wins over the 16 px one, and githubx.com is not github.com
  assert.ok(fs.readFileSync(got.get('github.com')!).equals(big));
  assert.ok(fs.readFileSync(got.get('localhost')!).equals(small));
  assert.ok(fs.readFileSync(got.get('example.org')!).equals(small));
});

test('withIcons adds the icon path to tabs and pins, never to an incognito tab, and keeps the list otherwise', () => {
  const chromeDir = tmp();
  const dir = path.join(tmp(), 'icons');
  fs.mkdirSync(path.join(chromeDir, 'Default'));
  fs.writeFileSync(path.join(chromeDir, 'Default', 'Favicons'), '');
  const png = fakePng();
  const run = () => ({ ok: true, stdout: `github.com|${png.toString('hex')}\n` });
  const raw = JSON.stringify({
    running: true,
    windows: [
      { id: '1', mode: 'normal', active: 0, tabs: [{ id: '11', title: 'PRs', url: 'https://github.com/org/repo?token=abc' }, { id: '12', title: 'Other', url: 'https://example.com/' }] },
      { id: '2', mode: 'incognito', active: 0, tabs: [{ id: '21', title: 'x', url: 'https://github.com/secret' }] },
    ],
  });
  const list = parseChromeList(raw);
  assert.ok(!('error' in list));
  const withPins = { ...list, pins: [{ id: 'abcdef12', title: 'PRs', host: 'github.com', pinnedAt: 1, open: null }] };
  const got = withIcons(withPins, { dir, chromeDir, run });
  const icon = path.join(dir, iconFileName('github.com'));
  assert.equal(got.windows[0]!.tabs[0]!.icon, icon);
  assert.equal(got.windows[0]!.activeTab!.icon, icon);
  assert.equal(got.windows[0]!.tabs[1]!.icon, undefined);
  assert.equal(got.windows[1]!.tabs[0]!.icon, undefined);
  assert.equal(got.windows[1]!.activeTab!.icon, undefined);
  assert.equal(got.pins![0]!.icon, icon);
  // no URL, path or token ends up in the answer
  const text = JSON.stringify(got);
  assert.ok(!text.includes('token=abc') && !text.includes('/org/repo') && !text.includes('/secret'));
  // the shape is the same as before otherwise
  assert.deepEqual(got.windows.map((w) => [w.id, w.tabCount, w.incognito]), withPins.windows.map((w) => [w.id, w.tabCount, w.incognito]));
});

test('withIcons does nothing under PF_CHROME_ICONS=0', () => {
  const list = parseChromeList(JSON.stringify({ running: true, windows: [{ id: '1', mode: 'normal', active: 0, tabs: [{ id: '2', title: 't', url: 'https://github.com/' }] }] }));
  assert.ok(!('error' in list));
  process.env.PF_CHROME_ICONS = '0';
  try {
    assert.equal(withIcons(list, { run: () => assert.fail('no run') }), list);
  } finally {
    delete process.env.PF_CHROME_ICONS;
  }
});
