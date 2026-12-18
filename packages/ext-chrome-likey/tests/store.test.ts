import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/store/memory.ts';
import { isAfter, newestFirst } from '../src/store/types.ts';
import { item } from './helpers.ts';

test('list is newest first, by savedAt then id', async () => {
  const store = new MemoryStore();
  await store.put(item({ id: 'a', savedAt: 100 }));
  await store.put(item({ id: 'c', savedAt: 300 }));
  await store.put(item({ id: 'b', savedAt: 200 }));
  await store.put(item({ id: 'd', savedAt: 200 }));
  assert.deepEqual((await store.list({ limit: 10 })).items.map((i) => i.id), ['c', 'd', 'b', 'a']);
  assert.deepEqual((await store.all()).map((i) => i.id), ['c', 'd', 'b', 'a']);
});

test('paging with a cursor visits every item once, in order, even with equal times', async () => {
  const store = new MemoryStore();
  for (let n = 0; n < 11; n++) await store.put(item({ id: `i${String(n).padStart(2, '0')}`, savedAt: 1000 + Math.floor(n / 3) }));
  const seen: string[] = [];
  let after;
  for (let guard = 0; guard < 10; guard++) {
    const page = await store.list({ limit: 4, after });
    seen.push(...page.items.map((i) => i.id));
    after = page.next;
    if (!after) break;
  }
  assert.equal(seen.length, 11);
  assert.equal(new Set(seen).size, 11);
  const all = (await store.all()).map((i) => i.id);
  assert.deepEqual(seen, all);
});

test('no next cursor when the last page is exactly full', async () => {
  const store = new MemoryStore();
  for (let n = 0; n < 4; n++) await store.put(item());
  const page = await store.list({ limit: 4 });
  assert.equal(page.items.length, 4);
  assert.equal(page.next, undefined);
});

test('match filters before the limit applies', async () => {
  const store = new MemoryStore();
  for (let n = 0; n < 6; n++) await store.put(item({ kind: n % 2 ? 'selection' : 'page', selection: n % 2 ? { text: 't' } : undefined }));
  const page = await store.list({ limit: 2, match: (i) => i.kind === 'selection' });
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every((i) => i.kind === 'selection'));
  assert.ok(page.next);
});

test('put replaces by id, delete removes, findByUrl is exact', async () => {
  const store = new MemoryStore();
  await store.put(item({ id: 'x', url: 'https://e.com/a', title: 'one' }));
  await store.put(item({ id: 'x', url: 'https://e.com/a', title: 'two' }));
  assert.equal(await store.count(), 1);
  assert.equal((await store.get('x'))?.title, 'two');
  assert.equal((await store.findByUrl('https://e.com/a')).length, 1);
  assert.equal((await store.findByUrl('https://e.com/a/')).length, 0);
  await store.delete('x');
  assert.equal(await store.get('x'), undefined);
});

test('isAfter agrees with newestFirst', () => {
  const a = { savedAt: 5, id: 'b' };
  assert.ok(isAfter({ savedAt: 4, id: 'z' }, a));
  assert.ok(isAfter({ savedAt: 5, id: 'a' }, a));
  assert.ok(!isAfter({ savedAt: 5, id: 'b' }, a));
  assert.ok(!isAfter({ savedAt: 6, id: 'a' }, a));
});
