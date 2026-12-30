import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeItem, pageDraft, selectionDraft, CaptureError } from '../src/capture.ts';
import { mergeSaved, newItem, parseItem, sameThing, saveItem } from '../src/items.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { LIMITS } from '../src/types.ts';
import { item } from './helpers.ts';

test('parseItem round-trips a valid item', () => {
  const i = item({ kind: 'selection', selection: { text: 'hello', heading: 'Intro', fragmentUrl: 'https://example.com/a#:~:text=hello' }, extra: { brand: 'Acme', reviews: 3, inStock: true } });
  assert.deepEqual(parseItem(structuredClone(i)), i);
});

test('parseItem refuses what is not an item', () => {
  assert.equal(parseItem(null), null);
  assert.equal(parseItem([]), null);
  assert.equal(parseItem({ ...item(), schema: 2 }), null);
  assert.equal(parseItem({ ...item(), id: 'bad id/with slash' }), null);
  assert.equal(parseItem({ ...item(), kind: 'video' }), null);
  assert.equal(parseItem({ ...item(), savedAt: 'yesterday' }), null);
  assert.equal(parseItem({ ...item(), url: 'javascript:alert(1)' }), null);
  assert.equal(parseItem({ ...item(), kind: 'selection' }), null, 'a selection needs its text');
});

test('parseItem drops unsafe links, unknown fields and cuts long text', () => {
  const parsed = parseItem({
    ...item(),
    favicon: 'javascript:alert(1)',
    title: 'x'.repeat(LIMITS.title + 50),
    note: '   ',
    page: { image: 'data:image/png;base64,AAAA', description: 'ok' },
    extra: { fine: 'yes', nested: { a: 1 }, nan: Number.NaN },
    stray: 'ignored',
  });
  assert.ok(parsed);
  assert.equal(parsed.favicon, undefined);
  assert.equal(parsed.title.length, LIMITS.title);
  assert.equal(parsed.note, undefined);
  assert.deepEqual(parsed.page, { description: 'ok' });
  assert.deepEqual(parsed.extra, { fine: 'yes' });
  assert.equal('stray' in parsed, false);
});

test('sameThing: pages by address, selections by address and text', () => {
  const a = item({ url: 'https://e.com/a' });
  assert.ok(sameThing(a, item({ url: 'https://e.com/a' })));
  assert.ok(!sameThing(a, item({ url: 'https://e.com/b' })));
  const s1 = item({ kind: 'selection', url: 'https://e.com/a', selection: { text: 'one' } });
  assert.ok(!sameThing(s1, a), 'a selection is not the page');
  assert.ok(sameThing(s1, item({ kind: 'selection', url: 'https://e.com/a', selection: { text: 'one' } })));
  assert.ok(!sameThing(s1, item({ kind: 'selection', url: 'https://e.com/a', selection: { text: 'two' } })));
});

test('saveItem adds, then updates the same page keeping its id and note', async () => {
  const store = new MemoryStore();
  const first = newItem({ kind: 'page', url: 'https://e.com/a', sourceUrl: 'https://e.com/a', title: 'Old', site: 'e.com', note: 'for later' }, 1000, 'one');
  assert.equal((await saveItem(store, first)).updated, false);

  const again = newItem({ kind: 'page', url: 'https://e.com/a', sourceUrl: 'https://e.com/a?utm_source=x', title: 'New', site: 'e.com' }, 5000, 'two');
  const saved = await saveItem(store, again);
  assert.equal(saved.updated, true);
  assert.equal(saved.item.id, 'one');
  assert.equal(saved.item.title, 'New');
  assert.equal(saved.item.note, 'for later');
  assert.equal(saved.item.savedAt, 5000);
  assert.equal(await store.count(), 1);
});

test('two selections from one page are two items', async () => {
  const store = new MemoryStore();
  const make = (text: string, id: string) => newItem({ kind: 'selection', url: 'https://e.com/a', sourceUrl: 'https://e.com/a', title: 'T', site: 'e.com', selection: { text } }, 1, id);
  await saveItem(store, make('first', 'a'));
  await saveItem(store, make('second', 'b'));
  await saveItem(store, make('first', 'c'));
  assert.equal(await store.count(), 2);
});

test('mergeSaved keeps nothing but the id and the note of the old item', () => {
  const old = item({ id: 'keep', note: 'n', title: 'old' });
  const merged = mergeSaved(old, item({ id: 'drop', title: 'fresh' }));
  assert.equal(merged.id, 'keep');
  assert.equal(merged.note, 'n');
  assert.equal(merged.title, 'fresh');
});

test('pageDraft and selectionDraft build checked items and refuse non-web pages', () => {
  const extraction = { url: 'https://shop.example/p/1', sourceUrl: 'https://shop.example/p/1?utm_source=x', title: 'Chair', page: { description: 'A chair' }, preset: 'product', extra: { brand: 'Acme' } };
  const p = makeItem(pageDraft(extraction, { url: 'https://shop.example/p/1?utm_source=x', title: 'tab title', favIconUrl: 'https://shop.example/f.ico' }), 10, 'p1');
  assert.equal(p.kind, 'page');
  assert.equal(p.site, 'shop.example');
  assert.equal(p.favicon, 'https://shop.example/f.ico');
  assert.equal(p.preset, 'product');

  const s = makeItem(selectionDraft({ text: '  a passage  ', heading: 'Why' }, { url: 'https://shop.example/blog/x#frag', title: 'Blog' }), 11, 's1');
  assert.equal(s.url, 'https://shop.example/blog/x');
  assert.equal(s.selection?.text, 'a passage');
  assert.equal(s.selection?.heading, 'Why');
  assert.ok(s.selection?.fragmentUrl?.endsWith('#:~:text=a%20passage'));

  assert.throws(() => pageDraft(extraction, { url: 'chrome://extensions' }), CaptureError);
  assert.throws(() => selectionDraft({ text: '   ' }, { url: 'https://a.example/' }), CaptureError);
});
