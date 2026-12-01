import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  NOTES_SCHEMA,
  appliedVaults,
  cleanNotePath,
  findNotes,
  listNotes,
  matchRank,
  noteUrl,
  parseBookmarks,
  parseLastOpen,
  parsePins,
  pinNote,
  readPins,
  unpinNote,
} from '../src/switcher/notes.js';

const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pf-${name}-`)));
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

interface Fixture {
  obsidianDir: string;
  vault: string;
  other: string;
  pins: string;
  state: { features: Record<string, { targets: string[]; version: string; at: string }> };
}

/** Two vaults Obsidian lists; the suite was applied to the first only. */
function fixture(): Fixture {
  const root = tmp('notes');
  const obsidianDir = path.join(root, 'obsidian');
  const vault = path.join(root, 'work');
  const other = path.join(root, 'private');
  for (const v of [vault, other]) fs.mkdirSync(path.join(v, '.obsidian'), { recursive: true });
  write(path.join(obsidianDir, 'obsidian.json'), JSON.stringify({ vaults: { aaa111: { path: vault }, bbb222: { path: other } } }));
  write(path.join(vault, 'Plans', 'Roadmap.md'), '# roadmap');
  write(path.join(vault, 'Daily.md'), '# daily');
  write(path.join(vault, 'Board.canvas'), '{}');
  write(path.join(other, 'Secret.md'), 'secret');
  return {
    obsidianDir,
    vault,
    other,
    pins: path.join(root, 'pins.json'),
    state: { features: { obsidian: { targets: [vault], version: '1.0', at: '' } } },
  };
}

test('cleanNotePath accepts notes inside the vault only', () => {
  assert.equal(cleanNotePath('Plans/Roadmap.md'), 'Plans/Roadmap.md');
  assert.equal(cleanNotePath('Board.canvas'), 'Board.canvas');
  assert.equal(cleanNotePath('a\\b.md'), 'a/b.md');
  for (const bad of ['../x.md', 'a/../x.md', '/etc/x.md', 'C:/x.md', '.obsidian/x.md', 'a/.hidden/x.md', 'x.txt', '', 'a//b.md', 'a\0b.md', 5, null]) {
    assert.equal(cleanNotePath(bad), null, String(bad));
  }
});

test('noteUrl percent-encodes the vault and the path', () => {
  assert.equal(noteUrl('aaa111', 'Plans/My note & more.md'), 'obsidian://open?vault=aaa111&file=Plans%2FMy%20note%20%26%20more.md');
  assert.ok(!noteUrl('a&b=c', 'x.md').includes('&b=c'));
});

test('parseBookmarks keeps file items, flattens groups and skips the rest', () => {
  const text = JSON.stringify({
    items: [
      { type: 'file', path: 'Daily.md', ctime: 1 },
      { type: 'group', title: 'Work', items: [{ type: 'file', path: 'Plans/Roadmap.md', title: 'The plan' }, { type: 'group', title: 'Deep', items: [{ type: 'file', path: 'Board.canvas' }] }] },
      { type: 'folder', path: 'Plans' },
      { type: 'search', query: 'x' },
      { type: 'url', url: 'https://example.com' },
      { type: 'file', path: '../escape.md' },
    ],
  });
  assert.deepEqual(parseBookmarks(text), [
    { path: 'Daily.md', title: null },
    { path: 'Plans/Roadmap.md', title: 'The plan', group: 'Work' },
    { path: 'Board.canvas', title: null, group: 'Work / Deep' },
  ]);
  assert.deepEqual(parseBookmarks(null), []);
  assert.deepEqual(parseBookmarks('not json'), []);
  assert.deepEqual(parseBookmarks('{"items":5}'), []);
});

test('parseLastOpen keeps notes in order, once, up to the limit', () => {
  const text = JSON.stringify({ lastOpenFiles: ['Daily.md', 'image.png', 'Plans/Roadmap.md', 'Daily.md', '../x.md', 'Board.canvas'] });
  assert.deepEqual(parseLastOpen(text), ['Daily.md', 'Plans/Roadmap.md', 'Board.canvas']);
  assert.deepEqual(parseLastOpen(text, 2), ['Daily.md', 'Plans/Roadmap.md']);
  assert.deepEqual(parseLastOpen('{}'), []);
  assert.deepEqual(parseLastOpen('nope'), []);
});

test('parsePins: missing is empty, anything not ours is an error', () => {
  assert.deepEqual(parsePins(null), { pins: [] });
  assert.ok('error' in parsePins('nope'));
  assert.ok('error' in parsePins('{"pins":5}'));
  assert.ok('error' in parsePins('{"pins":[{"vaultPath":"rel","path":"a.md","pinnedAt":"2026-01-01T00:00:00Z"}]}'));
  assert.ok('error' in parsePins('{"pins":[{"vaultPath":"/v","path":"../a.md","pinnedAt":"2026-01-01T00:00:00Z"}]}'));
  const ok = parsePins('{"pins":[{"vaultPath":"/v","path":"a.md","pinnedAt":"2026-01-01T00:00:00Z"}]}');
  assert.deepEqual(ok, { pins: [{ vaultPath: '/v', path: 'a.md', pinnedAt: Date.parse('2026-01-01T00:00:00Z') }] });
});

test('appliedVaults is limited to the vaults the suite was applied to', () => {
  const f = fixture();
  assert.deepEqual(appliedVaults(f).map((v) => v.id), ['aaa111']);
  assert.deepEqual(appliedVaults({ ...f, state: { features: {} } }), []);
  fs.rmSync(f.vault, { recursive: true });
  assert.deepEqual(appliedVaults(f), []);
});

test('listNotes: pins, then bookmarks, then recent; one row per note; other vaults left out', () => {
  const f = fixture();
  write(path.join(f.vault, '.obsidian', 'bookmarks.json'), JSON.stringify({ items: [{ type: 'file', path: 'Daily.md' }, { type: 'file', path: 'Gone.md' }] }));
  write(path.join(f.vault, '.obsidian', 'workspace.json'), JSON.stringify({ lastOpenFiles: ['Board.canvas', 'Daily.md', 'Missing.md'] }));
  write(path.join(f.other, '.obsidian', 'bookmarks.json'), JSON.stringify({ items: [{ type: 'file', path: 'Secret.md' }] }));
  assert.equal((pinNote('Plans/Roadmap.md', undefined, f) as { ok: boolean }).ok, true);

  const got = listNotes(f);
  assert.ok(!('error' in got));
  if ('error' in got) return;
  assert.equal(got.schema, NOTES_SCHEMA);
  assert.deepEqual(got.vaults, [{ id: 'aaa111', name: 'work', path: f.vault }]);
  assert.deepEqual(got.notes.map((n) => [n.path, n.source, n.pinned, n.bookmarked]), [
    ['Plans/Roadmap.md', 'pin', true, false],
    ['Daily.md', 'bookmark', false, true],
    ['Board.canvas', 'recent', false, false],
  ]);
  const roadmap = got.notes[0]!;
  assert.equal(roadmap.title, 'Roadmap');
  assert.equal(roadmap.folder, 'Plans');
  assert.equal(roadmap.vault, 'work');
  assert.equal(roadmap.url, 'obsidian://open?vault=aaa111&file=Plans%2FRoadmap.md');
});

test('listNotes: a pinned bookmark is one row, marked both ways', () => {
  const f = fixture();
  write(path.join(f.vault, '.obsidian', 'bookmarks.json'), JSON.stringify({ items: [{ type: 'group', title: 'G', items: [{ type: 'file', path: 'Daily.md' }] }] }));
  pinNote('Daily.md', undefined, f);
  const got = listNotes(f);
  assert.ok(!('error' in got));
  if ('error' in got) return;
  assert.equal(got.notes.length, 1);
  assert.deepEqual([got.notes[0]!.source, got.notes[0]!.pinned, got.notes[0]!.bookmarked, got.notes[0]!.group], ['pin', true, true, 'G']);
});

test('listNotes: a symlink that leaves the vault is not listed', () => {
  const f = fixture();
  const outside = path.join(path.dirname(f.vault), 'outside.md');
  write(outside, 'x');
  fs.symlinkSync(outside, path.join(f.vault, 'Link.md'));
  write(path.join(f.vault, '.obsidian', 'workspace.json'), JSON.stringify({ lastOpenFiles: ['Link.md'] }));
  const got = listNotes(f);
  assert.ok(!('error' in got));
  if ('error' in got) return;
  assert.deepEqual(got.notes, []);
});

test('listNotes with no applied vault is empty, and a broken pins file is an error', () => {
  const f = fixture();
  assert.deepEqual(listNotes({ ...f, state: { features: {} } }), { schema: NOTES_SCHEMA, vaults: [], notes: [] });
  write(f.pins, 'not json');
  const got = listNotes(f);
  assert.ok('error' in got);
  assert.equal(fs.readFileSync(f.pins, 'utf8'), 'not json');
});

test('pin and unpin: write the file with mode 0600, are idempotent and honor --dry-run', () => {
  const f = fixture();
  const first = pinNote('Daily.md', 'work', f);
  assert.ok(first.ok && first.changed);
  assert.equal(fs.statSync(f.pins).mode & 0o777, 0o600);
  const again = pinNote(path.join(f.vault, 'Daily.md'), undefined, f);
  assert.ok(again.ok && !again.changed);
  assert.equal((readPins(f.pins) as { pins: unknown[] }).pins.length, 1);

  const dry = unpinNote('Daily.md', undefined, { ...f, dryRun: true });
  assert.ok(dry.ok && dry.changed);
  assert.equal((readPins(f.pins) as { pins: unknown[] }).pins.length, 1);

  const gone = unpinNote('Daily.md', undefined, f);
  assert.ok(gone.ok && gone.changed);
  assert.equal((readPins(f.pins) as { pins: unknown[] }).pins.length, 0);
  const none = unpinNote('Daily.md', undefined, f);
  assert.ok(none.ok && !none.changed);
});

test('pin refuses what is not a note of an applied vault', () => {
  const f = fixture();
  for (const [input, vault] of [
    ['Nope.md', undefined],
    ['../private/Secret.md', undefined],
    ['notes.txt', undefined],
    [path.join(f.other, 'Secret.md'), undefined],
    ['Secret.md', 'private'],
    ['Daily.md', 'nosuch'],
  ] as const) {
    const got = pinNote(input, vault, f);
    assert.ok(!got.ok, input);
    if (!got.ok) assert.equal(got.code, 2, input);
  }
  assert.ok(!fs.existsSync(f.pins));
});

test('pin needs --vault when several vaults were set up', () => {
  const f = fixture();
  f.state.features.obsidian!.targets.push(f.other);
  const got = pinNote('Daily.md', undefined, f);
  assert.ok(!got.ok && /--vault/.test(got.error));
  const ok = pinNote('Secret.md', 'private', f);
  assert.ok(ok.ok);
});

test('a broken pins file is never replaced by pin', () => {
  const f = fixture();
  write(f.pins, '{"pins": "mine"}');
  const got = pinNote('Daily.md', undefined, f);
  assert.ok(!got.ok);
  if (!got.ok) assert.equal(got.code, 1);
  assert.equal(fs.readFileSync(f.pins, 'utf8'), '{"pins": "mine"}');
});

test('matchRank: exact, prefix, contains, path, letters in order', () => {
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'roadmap'), 0);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'road'), 1);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'map'), 2);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'plans'), 3);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'rdmp'), 4);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'xyz'), null);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', '  '), null);
  assert.equal(matchRank('Roadmap', 'Plans/Roadmap.md', 'z'), null);
});

test('findNotes: any note of an applied vault by name, best first (pinned first among equals), with pins marked', () => {
  const f = fixture();
  write(path.join(f.vault, 'Plans', 'Road trip.md'), 'x');
  write(path.join(f.vault, 'Misc', 'The road.md'), 'x');
  write(path.join(f.vault, 'notes.txt'), 'x');
  write(path.join(f.vault, '.obsidian', 'Hidden road.md'), 'x');
  write(path.join(f.vault, '.trash', 'Old road.md'), 'x');
  pinNote('Plans/Roadmap.md', undefined, f);
  const got = findNotes('road', f);
  assert.ok(!('error' in got));
  if ('error' in got) return;
  assert.deepEqual(got.notes.map((n) => [n.path, n.source, n.pinned]), [
    ['Plans/Roadmap.md', 'found', true],
    ['Plans/Road trip.md', 'found', false],
    ['Misc/The road.md', 'found', false],
  ]);
  assert.equal(got.notes[1]!.url, 'obsidian://open?vault=aaa111&file=Plans%2FRoad%20trip.md');
  // the other vault is never searched
  const other = findNotes('secret', f);
  assert.ok(!('error' in other) && other.notes.length === 0);
});

test('findNotes: empty search, no vault, symlinks and a broken pins file', () => {
  const f = fixture();
  const none = findNotes('  ', f);
  assert.ok(!('error' in none) && none.notes.length === 0 && none.vaults.length === 1);
  const novault = findNotes('daily', { ...f, state: { features: {} } });
  assert.ok(!('error' in novault) && novault.notes.length === 0 && novault.vaults.length === 0);
  const outside = path.join(path.dirname(f.vault), 'outside');
  write(path.join(outside, 'Leak.md'), 'x');
  fs.symlinkSync(outside, path.join(f.vault, 'link'));
  fs.symlinkSync(path.join(outside, 'Leak.md'), path.join(f.vault, 'Leak2.md'));
  const leak = findNotes('leak', f);
  assert.ok(!('error' in leak) && leak.notes.length === 0);
  write(f.pins, 'not json');
  assert.ok('error' in findNotes('daily', f));
});
