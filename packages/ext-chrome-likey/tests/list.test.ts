import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayKey, dayLabel, groupByDay, timeLabel } from '../src/dates.ts';
import { chipsOf, copyText, matchItem, openUrl, priceLabel } from '../src/display.ts';
import { buildExport, exportFileName, importItems, parseExport } from '../src/exchange.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { item } from './helpers.ts';

// local-time dates, so the tests hold in any time zone
const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 12, 3, 9, 30);

test('dayKey and dayLabel', () => {
  assert.equal(dayKey(at(2026, 1, 5)), '2026-01-05');
  assert.equal(dayLabel(at(2026, 12, 3, 0, 5), NOW), 'Today');
  assert.equal(dayLabel(at(2026, 12, 2, 23, 59), NOW), 'Yesterday');
  assert.equal(dayLabel(at(2026, 11, 20), NOW, 'en-US'), 'Fri, Nov 20');
  assert.equal(dayLabel(at(2025, 11, 20), NOW, 'en-US'), 'Thu, Nov 20, 2025');
  assert.match(timeLabel(at(2026, 12, 3, 9, 5), 'en-US'), /9:05/);
});

test('dayLabel: yesterday works across a month boundary', () => {
  assert.equal(dayLabel(at(2026, 11, 30), at(2026, 12, 1, 8)), 'Yesterday');
});

test('groupByDay keeps newest-first order and merges the same day', () => {
  const items = [at(2026, 12, 3, 9), at(2026, 12, 3, 8), at(2026, 12, 2, 20), at(2026, 11, 1)].map((savedAt) => item({ savedAt }));
  const groups = groupByDay(items, NOW, 'en-US');
  assert.deepEqual(groups.map((g) => [g.label, g.items.length]), [['Today', 2], ['Yesterday', 1], ['Sun, Nov 1', 1]]);
  assert.deepEqual(groupByDay([], NOW), []);
});

test('matchItem: every word, any field, and the kind filter', () => {
  const sel = item({ kind: 'selection', title: 'On chairs', site: 'blog.example', selection: { text: 'Oak is strong', heading: 'Materials' }, note: 'for the office', extra: { brand: 'Acme' } });
  assert.ok(matchItem(sel, ''));
  assert.ok(matchItem(sel, 'oak strong'));
  assert.ok(matchItem(sel, 'materials blog'));
  assert.ok(matchItem(sel, 'OFFICE acme'));
  assert.ok(!matchItem(sel, 'oak pine'));
  assert.ok(matchItem(sel, 'oak', 'selection'));
  assert.ok(!matchItem(sel, 'oak', 'page'));
});

test('chips, price label, copy text and the link a row opens', () => {
  const page = item({ title: 'Oak chair', url: 'https://s.example/p', page: { price: { amount: '129.5', currency: 'EUR' }, author: 'Ann' }, extra: { brand: 'Acme', rating: 4.6, reviews: 87, readingMinutes: 4, custom: 'x' } });
  assert.equal(priceLabel({ amount: '5' }), '5');
  assert.deepEqual(chipsOf(page), ['129.5 EUR', 'by Ann', 'Acme', '★ 4.6', '87 reviews', '4 min read', 'custom: x']);
  assert.equal(copyText(page), 'Oak chair\nhttps://s.example/p');
  assert.equal(openUrl(page), 'https://s.example/p');

  const sel = item({ kind: 'selection', title: 'Post', url: 'https://s.example/b', selection: { text: 'quoted', fragmentUrl: 'https://s.example/b#:~:text=quoted' } });
  assert.equal(copyText(sel), '“quoted”\nPost\nhttps://s.example/b#:~:text=quoted');
  assert.equal(openUrl(sel), 'https://s.example/b#:~:text=quoted');
});

test('export then import round-trips; import adds only new ids and counts bad items', async () => {
  const a = item({ id: 'a' });
  const b = item({ kind: 'selection', id: 'b', selection: { text: 'x' } });
  const file = buildExport([a, b], NOW);
  assert.equal(file.app, 'likey');
  assert.match(exportFileName(NOW), /^likey-\d{4}-\d{2}-\d{2}\.json$/);

  const text = JSON.stringify({ ...file, items: [...file.items, { nonsense: true }] });
  const parsed = parseExport(text);
  assert.equal(parsed.skipped, 1);
  assert.deepEqual(parsed.items, [a, b]);

  const store = new MemoryStore();
  await store.put({ ...a, title: 'kept as is' });
  assert.deepEqual(await importItems(store, parsed.items), { added: 1, existing: 1 });
  assert.equal((await store.get('a'))?.title, 'kept as is');
  assert.ok(await store.get('b'));
});

test('parseExport explains what is wrong with a file', () => {
  assert.throws(() => parseExport('not json'), /not a JSON file/);
  assert.throws(() => parseExport('{"app":"other"}'), /not a Likey export/);
  assert.throws(() => parseExport('{"app":"likey","schema":9,"items":[]}'), /unsupported export schema 9/);
  assert.throws(() => parseExport('{"app":"likey","schema":1}'), /no items list/);
});
