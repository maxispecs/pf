import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { encodeFrame, FrameReader, MAX_OUT } from '../src/host/framing.ts';
import { handleMessage, itemKey, readAll } from '../src/host/state.ts';
import { describeHostError, remoteOver } from '../src/remote.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { pullAll, pushAll, syncNow } from '../src/sync.ts';
import { item } from './helpers.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'likey-host-'));
/** A remote that talks to the host's handler over a state folder, the way Chrome would through the host process. */
const remoteFor = (dir: string) => remoteOver(async (m) => handleMessage(dir, m));

test('frames: a 4-byte length then JSON, split across chunks, several in one chunk', () => {
  const a = encodeFrame({ op: 'ping' });
  const b = encodeFrame({ op: 'list' });
  assert.equal(a.readUInt32LE(0), a.length - 4);
  const reader = new FrameReader();
  const joined = Buffer.concat([a, b]);
  assert.deepEqual(reader.push(joined.subarray(0, 3)), []);
  assert.deepEqual(reader.push(joined.subarray(3, a.length + 2)), [{ op: 'ping' }]);
  assert.deepEqual(reader.push(joined.subarray(a.length + 2)), [{ op: 'list' }]);
});

test('frames: oversize and invalid input are errors, an oversize reply is refused', () => {
  const big = Buffer.alloc(4);
  big.writeUInt32LE(40 * 1024 * 1024, 0);
  assert.throws(() => new FrameReader().push(big), /too large/);
  const bad = Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.from('{x}')]);
  assert.throws(() => new FrameReader().push(bad), /not valid JSON/);
  assert.throws(() => encodeFrame({ text: 'x'.repeat(MAX_OUT) }), /1 MiB/);
});

test('the key is the same for the same thing, and differs by kind, address and selection text', () => {
  const page = item({ url: 'https://a.example/x' });
  assert.equal(itemKey(page), itemKey({ ...page, id: 'other', savedAt: 5 } as typeof page));
  assert.match(itemKey(page), /^[0-9a-f]{32}$/);
  const sel = (text: string) => item({ kind: 'selection', url: page.url, selection: { text } });
  assert.notEqual(itemKey(page), itemKey(sel('hello')));
  assert.notEqual(itemKey(sel('hello')), itemKey(sel('bye')));
});

test('put stores one file per thing; a second profile saving it again merges and keeps the note', () => {
  const dir = tmp();
  const first = item({ id: 'p1', url: 'https://a.example/x', title: 'Old', savedAt: 1000 });
  const r1 = handleMessage(dir, { op: 'put', item: first, merge: true });
  assert.ok(r1.ok);
  handleMessage(dir, { op: 'put', item: { ...first, note: 'why' }, merge: false });
  const second = item({ id: 'p2', url: 'https://a.example/x', title: 'New', savedAt: 2000 });
  const r2 = handleMessage(dir, { op: 'put', item: second, merge: true });
  assert.ok(r2.ok && 'item' in r2);
  if ('item' in r2) {
    assert.equal(r2.item.id, 'p1');
    assert.equal(r2.item.title, 'New');
    assert.equal(r2.item.note, 'why');
  }
  assert.equal(readAll(dir).length, 1);
  assert.equal(fs.statSync(path.join(dir, 'items', `${itemKey(first)}.json`)).mode & 0o777, 0o600);
});

test('delete removes the item and leaves a note that stops an import bringing it back; a put clears it', () => {
  const dir = tmp();
  const it = item({ savedAt: 1000 });
  handleMessage(dir, { op: 'put', item: it, merge: true });
  assert.deepEqual(handleMessage(dir, { op: 'delete', item: it }), { ok: true, deleted: true });
  assert.equal(readAll(dir).length, 0);
  assert.deepEqual(handleMessage(dir, { op: 'import', items: [it] }), { ok: true, added: 0, existing: 0, skipped: 0, deleted: 1 });
  const newer = { ...it, savedAt: Date.now() + 10_000 }; // saved again after the delete
  assert.deepEqual(handleMessage(dir, { op: 'import', items: [newer] }), { ok: true, added: 1, existing: 0, skipped: 0, deleted: 0 });
  handleMessage(dir, { op: 'delete', item: it });
  handleMessage(dir, { op: 'put', item: it, merge: false }); // an undo
  assert.equal(readAll(dir).length, 1);
});

test('import adds only unknown things, counts invalid ones and never overwrites', () => {
  const dir = tmp();
  const a = item({ title: 'Mine' });
  handleMessage(dir, { op: 'put', item: a, merge: true });
  const r = handleMessage(dir, { op: 'import', items: [{ ...a, title: 'Other copy', id: 'zz' }, item(), { nonsense: true }] });
  assert.deepEqual(r, { ok: true, added: 1, existing: 1, skipped: 1, deleted: 0 });
  assert.equal(readAll(dir).find((i) => i.url === a.url)?.title, 'Mine');
});

test('list pages by size and cursor, newest first', () => {
  const dir = tmp();
  const items = Array.from({ length: 12 }, (_, i) => item({ kind: 'selection', savedAt: 1000 + i, selection: { text: `${i} ` + 'x'.repeat(19_000) } }));
  handleMessage(dir, { op: 'import', items });
  const seen: number[] = [];
  let after: unknown;
  for (let guard = 0; guard < 10; guard++) {
    const r = handleMessage(dir, { op: 'list', after });
    assert.ok(r.ok && 'items' in r);
    if (!('items' in r)) break;
    assert.ok(Buffer.byteLength(JSON.stringify(r)) < MAX_OUT);
    seen.push(...r.items.map((i) => i.savedAt));
    if (!r.next) break;
    after = r.next;
  }
  assert.equal(seen.length, 12);
  assert.deepEqual(seen, [...seen].sort((x, y) => y - x));
});

test('bad requests are answers, not crashes; a damaged file is skipped and replaced', () => {
  const dir = tmp();
  assert.deepEqual(handleMessage(dir, { op: 'nope' }), { ok: false, error: 'unknown request nope' });
  assert.equal(handleMessage(dir, 'x').ok, false);
  assert.equal(handleMessage(dir, { op: 'put', item: { id: 1 } }).ok, false);
  const it = item();
  fs.mkdirSync(path.join(dir, 'items'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'items', `${itemKey(it)}.json`), '{broken');
  assert.equal(readAll(dir).length, 0);
  assert.equal(handleMessage(dir, { op: 'put', item: it, merge: true }).ok, true);
  assert.equal(readAll(dir).length, 1);
});

test('two profiles end up with the same items after syncing through pf', async () => {
  const dir = tmp();
  const a = new MemoryStore();
  const b = new MemoryStore();
  const onlyA = item({ url: 'https://a.example/only-a', savedAt: 1000 });
  const onlyB = item({ url: 'https://a.example/only-b', savedAt: 2000 });
  const both = item({ url: 'https://a.example/both', savedAt: 3000 });
  await a.put(onlyA);
  await a.put(both);
  await b.put(onlyB);
  await b.put({ ...both, id: 'b-copy' });
  assert.deepEqual(await syncNow(a, remoteFor(dir)), { pulled: 0, pushed: 2 });
  assert.deepEqual(await syncNow(b, remoteFor(dir)), { pulled: 1, pushed: 1 });
  assert.deepEqual(await syncNow(a, remoteFor(dir)), { pulled: 1, pushed: 0 });
  const urls = async (s: MemoryStore) => (await s.all()).map((i) => i.url).sort();
  assert.deepEqual(await urls(a), await urls(b));
  assert.equal((await a.all()).length, 3);
  assert.equal(readAll(dir).length, 3);
});

test('pullAll does not bring back what the profile already has, push and pull are repeatable', async () => {
  const dir = tmp();
  const store = new MemoryStore();
  await store.put(item({ url: 'https://a.example/1' }));
  const remote = remoteFor(dir);
  assert.deepEqual(await pushAll(store, remote), { sent: 1, added: 1 });
  assert.deepEqual(await pushAll(store, remote), { sent: 1, added: 0 });
  assert.deepEqual(await pullAll(store, remote), { added: 0 });
});

test('the remote turns a refusal into an error and the browser\'s host errors into hints', async () => {
  const remote = remoteOver(async () => ({ ok: false, error: 'nope' }));
  await assert.rejects(remote.ping(), /nope/);
  await assert.rejects(remoteOver(async () => undefined).ping(), /did not answer/);
  assert.match(describeHostError('Specified native messaging host not found.'), /pf suite enable likey/);
  assert.match(describeHostError('Access to the specified native messaging host is forbidden.'), /pf suite enable likey/);
});

test('the built host process answers a framed request on stdin', () => {
  const host = path.resolve(import.meta.dirname, '..', 'dist', 'host', 'likey-host.mjs');
  if (!fs.existsSync(host)) return; // `pnpm build` makes it; the unit tests above cover the logic
  const dir = tmp();
  const it = item();
  const input = Buffer.concat([encodeFrame({ op: 'put', item: it, merge: true }), encodeFrame({ op: 'ping' })]);
  const run = spawnSync(process.execPath, [host, dir], { input });
  assert.equal(run.status, 0, run.stderr.toString());
  const replies = new FrameReader().push(run.stdout) as Array<{ ok: boolean; count?: number }>;
  assert.equal(replies.length, 2);
  assert.equal(replies[1]?.count, 1);
  const bad = spawnSync(process.execPath, [host, 'relative']);
  assert.equal(bad.status, 2);
});
