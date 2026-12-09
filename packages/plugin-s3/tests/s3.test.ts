import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { registerIoAdapters, type IoAdapter, type IoContext, type Row } from '@pulpfixer/kit/io';
import { S3Client } from '../src/client.js';
import { s3Adapter, s3Sink, s3Source } from '../src/index.js';
import { ACCESS_KEY, SECRET_KEY, startFakeS3, type FakeS3 } from './fake-s3.js';

// A file format for the tests: one comma-separated line per row, the first line names the columns.
const lines = (id: string): IoAdapter<{ path: string; mode?: string }> => ({
  id,
  label: id,
  describe: (c) => `${id} ${c.path}`,
  async source(c) {
    return {
      async *batches() {
        const [head, ...rest] = fs.readFileSync(c.path, 'utf8').split('\n').filter(Boolean);
        const cols = head!.split(',');
        yield rest.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i]!, v])) as Row);
      },
      close: async () => undefined,
    };
  },
  async sink(c) {
    const rows: Row[] = [];
    return {
      write: async (b) => void rows.push(...b),
      async close(ok) {
        if (!ok) return;
        const cols = Object.keys(rows[0] ?? {});
        fs.writeFileSync(c.path, [cols.join(','), ...rows.map((r) => cols.map((k) => String(r[k])).join(','))].join('\n') + '\n', { flag: 'wx' });
      },
    };
  },
});
registerIoAdapters([lines('csv'), lines('lines')], 'test');

let s3: FakeS3;
const BUCKET = 'anon-data';
const messages: string[] = [];

before(async () => {
  s3 = await startFakeS3(BUCKET);
  process.env.AWS_ACCESS_KEY_ID = ACCESS_KEY;
  process.env.AWS_SECRET_ACCESS_KEY = SECRET_KEY;
  process.env.AWS_REGION = 'us-east-1';
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_SESSION_TOKEN;
});
after(() => s3.close());
beforeEach(() => {
  s3.objects.clear();
  s3.log.length = 0;
  s3.throttle = 0;
  s3.pageSize = 1000;
  messages.length = 0;
});

const io = (dryRun = false): IoContext => ({ ctx: buildContext(process.cwd()), dryRun, log: (l) => void messages.push(l), batchSize: 100 });
const conn = () => ({ bucket: BUCKET, endpoint: s3.endpoint });

async function readAll(config: ReturnType<typeof s3Source>['config']): Promise<Row[]> {
  const src = await s3Adapter.source!(config, io());
  const rows: Row[] = [];
  try {
    for await (const b of src.batches()) rows.push(...b);
  } finally {
    await src.close();
  }
  return rows;
}

async function writeAll(config: ReturnType<typeof s3Sink>['config'], rows: Row[], opts: { ok?: boolean; dryRun?: boolean } = {}): Promise<void> {
  const sink = await s3Adapter.sink!(config, io(opts.dryRun ?? false));
  await sink.write(rows);
  await sink.close(opts.ok ?? true);
}

const tempLeft = (): string[] => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('pf-s3-'));

test('a sink uploads one object when the pipe has worked, and a source reads it back (by extension)', async () => {
  const before = tempLeft().length;
  await writeAll(s3Sink({ ...conn(), key: 'out/users.csv' }).config, [
    { id: '1', name: 'Ada' },
    { id: '2', name: 'Grace' },
  ]);
  assert.equal(s3.objects.get('out/users.csv')!.toString(), 'id,name\n1,Ada\n2,Grace\n');
  assert.ok(messages.some((m) => m.includes('wrote 2 rows to s3://anon-data/out/users.csv')));
  assert.deepEqual(await readAll(s3Source({ ...conn(), key: 'out/users.csv' }).config), [
    { id: '1', name: 'Ada' },
    { id: '2', name: 'Grace' },
  ]);
  assert.equal(tempLeft().length, before, 'temporary files are removed');
});

test('a failed pipe and a dry run upload nothing', async () => {
  await writeAll(s3Sink({ ...conn(), key: 'a.csv' }).config, [{ id: '1' }], { ok: false });
  await writeAll(s3Sink({ ...conn(), key: 'b.csv' }).config, [{ id: '1' }], { dryRun: true });
  assert.equal(s3.objects.size, 0);
  assert.ok(messages.some((m) => m.includes('would write 1 row to s3://anon-data/b.csv')));
  assert.ok(!s3.log.some((l) => l.startsWith('PUT')));
});

test('mode create never replaces an object, mode overwrite does', async () => {
  s3.objects.set('x.csv', Buffer.from('id\nold\n'));
  await assert.rejects(writeAll(s3Sink({ ...conn(), key: 'x.csv' }).config, [{ id: 'new' }]), /already exists.*never replaces/);
  assert.equal(s3.objects.get('x.csv')!.toString(), 'id\nold\n');
  await writeAll(s3Sink({ ...conn(), key: 'x.csv', mode: 'overwrite' }).config, [{ id: 'new' }]);
  assert.equal(s3.objects.get('x.csv')!.toString(), 'id\nnew\n');
});

test('create is conditional on the request too, so a race cannot replace an object', async () => {
  const client = new S3Client({ bucket: BUCKET, region: 'us-east-1', endpoint: s3.endpoint, credentials: async () => ({ accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY }) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3up-'));
  const file = path.join(dir, 'f');
  fs.writeFileSync(file, 'data');
  try {
    s3.objects.set('k', Buffer.from('old'));
    await assert.rejects(client.upload('k', file, { create: true }), /already exists/);
    assert.equal(s3.objects.get('k')!.toString(), 'old');
    await client.upload('k', file, { create: false });
    assert.equal(s3.objects.get('k')!.toString(), 'data');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a prefix reads every object in key order across pages, and suffix selects', async () => {
  s3.pageSize = 2;
  for (const [k, body] of [
    ['in/b.csv', 'id\n2\n'],
    ['in/a.csv', 'id\n1\n'],
    ['in/c.csv', 'id\n3\n'],
    ['in/notes.txt', 'ignore me'],
    ['other/z.csv', 'id\n9\n'],
  ] as const) s3.objects.set(k, Buffer.from(body));
  const rows = await readAll({ ...conn(), prefix: 'in/', suffix: '.csv' });
  assert.deepEqual(rows, [{ id: '1' }, { id: '2' }, { id: '3' }]);
  assert.ok(s3.log.filter((l) => l.includes('list-type=2')).length >= 2, 'the listing was followed through its pages');
  // without a suffix the .txt is a format problem, said before anything is downloaded
  s3.log.length = 0;
  await assert.rejects(readAll({ ...conn(), prefix: 'in/' }), /cannot tell the format of "in\/notes.txt"/);
  assert.ok(!s3.log.some((l) => l.includes('/in/a.csv')), 'nothing was downloaded');
  await assert.rejects(readAll({ ...conn(), prefix: 'empty/' }), /no objects under "empty\/"/);
  await assert.rejects(readAll({ ...conn(), prefix: 'in/', maxObjects: 2 }), /more than 2 objects/);
});

test('format and options name the adapter; keys with odd characters work', async () => {
  s3.objects.set('weird key/ü & ~(1).dat', Buffer.from('id,n\n1,x\n'));
  assert.deepEqual(await readAll({ ...conn(), key: 'weird key/ü & ~(1).dat', format: 'lines' }), [{ id: '1', n: 'x' }]);
  await assert.rejects(readAll({ ...conn(), key: 'weird key/ü & ~(1).dat' }), /set format/);
  await assert.rejects(readAll({ ...conn(), key: 'weird key/ü & ~(1).dat', format: 'nope' }), /"nope" adapter is not loaded/);
  await assert.rejects(readAll({ ...conn(), key: 'weird key/ü & ~(1).dat', format: 'db' }), /cannot be the format/);
});

test('a missing object, a wrong key and a size limit are errors', async () => {
  await assert.rejects(readAll({ ...conn(), key: 'nope.csv' }), /NoSuchKey/);
  s3.objects.set('big.csv', Buffer.from('id\n' + '1\n'.repeat(100)));
  await assert.rejects(readAll({ ...conn(), key: 'big.csv', maxBytes: 50 }), /more than maxBytes|maxBytes/);
  assert.equal(tempLeft().length, 0);
});

test('throttling is retried, and the signature is verified by the server', async () => {
  s3.objects.set('t.csv', Buffer.from('id\n1\n'));
  s3.throttle = 2;
  assert.deepEqual(await readAll({ ...conn(), key: 't.csv' }), [{ id: '1' }]);
  process.env.AWS_SECRET_ACCESS_KEY = 'wrong';
  try {
    await assert.rejects(readAll({ ...conn(), key: 't.csv' }), /SignatureDoesNotMatch/);
  } finally {
    process.env.AWS_SECRET_ACCESS_KEY = SECRET_KEY;
  }
});

test('a session token is sent', async () => {
  s3.objects.set('s.csv', Buffer.from('id\n1\n'));
  process.env.AWS_SESSION_TOKEN = 'FAKESESSIONTOKEN';
  try {
    assert.deepEqual(await readAll({ ...conn(), key: 's.csv' }), [{ id: '1' }]);
  } finally {
    delete process.env.AWS_SESSION_TOKEN;
  }
});

test('a big file goes up in parts and is assembled; a failing completion aborts the upload', async () => {
  const client = new S3Client({ bucket: BUCKET, region: 'us-east-1', endpoint: s3.endpoint, partSize: 5 * 1024 * 1024, credentials: async () => ({ accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY }) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3big-'));
  const file = path.join(dir, 'big.bin');
  const data = Buffer.alloc(11 * 1024 * 1024);
  for (let i = 0; i < data.length; i += 4096) data.writeUInt32LE(i / 4096, i);
  fs.writeFileSync(file, data);
  try {
    const r = await client.upload('big/object.bin', file, { create: true });
    assert.deepEqual(r, { bytes: data.length, parts: 3 });
    assert.ok(s3.objects.get('big/object.bin')!.equals(data));
    await assert.rejects(client.upload('big/object.bin', file, { create: true }), /already exists/);
    assert.ok(s3.log.some((l) => l.startsWith('DELETE ') && l.includes('uploadId')), 'the failed upload was aborted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('configuration is checked, and keys never belong in it', async () => {
  const open = (c: object) => s3Adapter.source!(c as never, io());
  await assert.rejects(open({ bucket: BUCKET }), /exactly one of key/);
  await assert.rejects(open({ bucket: BUCKET, key: 'a', prefix: 'b' }), /exactly one of key/);
  await assert.rejects(open({ bucket: 'BAD', key: 'a.csv' }), /not a valid bucket/);
  await assert.rejects(open({ bucket: BUCKET, key: 'a.csv', secretAccessKey: 'x' }), /does not belong in the configuration/);
  await assert.rejects(open({ bucket: BUCKET, key: 'a.csv', options: { path: '/etc/passwd' } }), /may not set path/);
  await assert.rejects(open({ bucket: BUCKET, key: 'a.csv', profile: '--evil' }), /not a valid AWS profile/);
  await assert.rejects(open({ bucket: BUCKET, key: 'a.csv', endpoint: 'http://example.com' }), /localhost/);
  await assert.rejects(s3Adapter.sink!({ bucket: BUCKET, key: 'dir/' } as never, io()), /must not end in "\/"/);
  await assert.rejects(s3Adapter.sink!({ bucket: BUCKET, key: 'a.csv', mode: 'append' } as never, io()), /mode must be one of create, overwrite/);
  assert.equal(s3Adapter.describe({ bucket: BUCKET, key: 'a/b.csv', mode: 'create' }), 's3://anon-data/a/b.csv (create)');
  assert.equal(s3Adapter.describe({ bucket: BUCKET, prefix: 'in/' }), 's3://anon-data/in/*');
});

test('the credentials never reach the log or an error', async () => {
  s3.objects.set('c.csv', Buffer.from('id\n1\n'));
  await readAll({ ...conn(), key: 'c.csv' });
  await assert.rejects(readAll({ ...conn(), key: 'missing.csv' }), (e: Error) => !e.message.includes(SECRET_KEY));
  assert.ok(![...messages, ...s3.log].some((l) => l.includes(SECRET_KEY)));
});
