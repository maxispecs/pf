import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { validateIoAdapter, type IoContext, type Row } from '@pulpfixer/kit/io';
import { JsonError, jsonAdapter, jsonSink, jsonSource, type JsonSinkConfig, type JsonSourceConfig } from '../src/adapter.js';
import { jsonPlugin } from '../src/index.js';

const ctx = buildContext(os.tmpdir());
const io = (over: Partial<IoContext> = {}): IoContext => ({ ctx, dryRun: false, log: () => undefined, batchSize: 2, ...over });
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pf-json-'));
const write = (d: string, name: string, text: string): string => {
  const p = path.join(d, name);
  fs.writeFileSync(p, text);
  return p;
};
const read = (p: string): string => fs.readFileSync(p, 'utf8');
const leftovers = (d: string): string[] => fs.readdirSync(d).filter((n) => n.endsWith('.tmp'));

async function readAll(config: JsonSourceConfig, over: Partial<IoContext> = {}): Promise<{ rows: Row[]; sizes: number[] }> {
  const source = await jsonAdapter.source!(config, io(over));
  const rows: Row[] = [];
  const sizes: number[] = [];
  try {
    for await (const b of source.batches()) {
      sizes.push(b.length);
      rows.push(...b);
    }
  } finally {
    await source.close();
  }
  return { rows, sizes };
}

async function writeAll(config: JsonSinkConfig, batches: Row[][], ok = true, over: Partial<IoContext> = {}): Promise<void> {
  const sink = await jsonAdapter.sink!(config, io(over));
  for (const b of batches) await sink.write(b);
  await sink.close(ok);
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  // The test runner reports through stdout with binary chunks; only the text written here is kept.
  process.stdout.write = ((s: string | Uint8Array) => (typeof s === 'string' ? chunks.push(s) : original(s), true)) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join('');
}

test('the plugin carries a valid json adapter and the builders fill in the mode', () => {
  assert.deepEqual(jsonPlugin.ioAdapters!.map((a) => a.id), ['json']);
  assert.equal(validateIoAdapter(jsonAdapter), null);
  assert.equal(jsonPlugin.api, 3);
  assert.deepEqual(jsonPlugin.commands, []);
  assert.deepEqual(jsonSource({ path: 'in.json' }), { adapter: 'json', config: { path: 'in.json' } });
  assert.deepEqual(jsonSink({ path: 'out.json' }), { adapter: 'json', config: { mode: 'create', path: 'out.json' } });
});

test('describe says what and where, without anything else', () => {
  assert.equal(jsonAdapter.describe({ path: 'out.json', mode: 'overwrite' } as never), 'json file out.json (overwrite)');
  assert.equal(jsonAdapter.describe({ path: 'in.json' }), 'json file in.json');
  assert.equal(jsonAdapter.describe({ path: '-' }), 'json on standard input/output');
  assert.equal(jsonAdapter.describe(null as never), 'json file (?)');
});

test('a source reads an array of objects in batches', async () => {
  const d = dir();
  const p = write(d, 'in.json', JSON.stringify([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]));
  const { rows, sizes } = await readAll({ path: p });
  assert.deepEqual(rows, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
  assert.deepEqual(sizes, [2, 2, 1]);
  assert.deepEqual((await readAll({ path: write(d, 'empty.json', '[]') })).rows, []);
});

test('numbers, nested objects and null keep their types', async () => {
  const d = dir();
  const p = write(d, 'in.json', '[{"n":1.5,"big":12345678901234567890,"ok":true,"gone":null,"nested":{"a":[1,{"b":2}]}}]');
  const { rows } = await readAll({ path: p });
  assert.equal(rows[0]!.n, 1.5);
  assert.equal(rows[0]!.ok, true);
  assert.equal(rows[0]!.gone, null);
  assert.deepEqual(rows[0]!.nested, { a: [1, { b: 2 }] });
});

test('the format is found from the name or from what the file starts with', async () => {
  const d = dir();
  const lines = '{"a":1}\n{"a":2}\n';
  assert.deepEqual((await readAll({ path: write(d, 'x.jsonl', lines) })).rows, [{ a: 1 }, { a: 2 }]);
  assert.deepEqual((await readAll({ path: write(d, 'x.ndjson', lines) })).rows, [{ a: 1 }, { a: 2 }]);
  // a .json file that holds JSON Lines starts with "{", not "["
  assert.deepEqual((await readAll({ path: write(d, 'lines.json', lines) })).rows, [{ a: 1 }, { a: 2 }]);
  // an array in a file with another name, after a byte order mark and blank space
  assert.deepEqual((await readAll({ path: write(d, 'data.txt', '﻿  \n[{"a":1}]') })).rows, [{ a: 1 }]);
  // an explicit format wins over the name
  assert.deepEqual((await readAll({ path: write(d, 'odd.jsonl', '[{"a":9}]'), format: 'array' })).rows, [{ a: 9 }]);
});

test('JSON Lines: blank lines and CRLF are fine, and a file without a final newline is read to the end', async () => {
  const d = dir();
  const p = write(d, 'x.jsonl', '﻿{"a":1}\r\n\r\n{"a":2}\n   \n{"a":3}');
  const { rows, sizes } = await readAll({ path: p });
  assert.deepEqual(rows, [{ a: 1 }, { a: 2 }, { a: 3 }]);
  assert.deepEqual(sizes, [2, 1]);
});

test('JSON Lines errors name the line', async () => {
  const d = dir();
  await assert.rejects(readAll({ path: write(d, 'a.jsonl', '{"a":1}\n{"a":\n') }), /line 2 is not valid JSON/);
  await assert.rejects(readAll({ path: write(d, 'b.jsonl', '{"a":1}\n[1,2]\n') }), /line 2 is an array, not an object/);
  await assert.rejects(readAll({ path: write(d, 'c.jsonl', '{"a":1}\n7\n') }), /line 2 is a number, not an object/);
});

test('an array inside an object is found with key', async () => {
  const d = dir();
  const p = write(d, 'wrapped.json', JSON.stringify({ meta: { n: 2 }, data: { items: [{ id: 1 }, { id: 2 }] } }));
  assert.deepEqual((await readAll({ path: p, key: 'data.items' })).rows, [{ id: 1 }, { id: 2 }]);
  await assert.rejects(readAll({ path: p, key: 'data.nope' }), /"data.nope" is not in the file \(nothing at "nope"\)/);
  await assert.rejects(readAll({ path: p, key: 'meta' }), /"meta" is an object, not an array/);
  // one line: valid JSON Lines of a single row. Pretty-printed: it cannot be JSON Lines, and the error says what to do.
  assert.equal((await readAll({ path: p })).rows.length, 1);
  const pretty = write(d, 'pretty.json', JSON.stringify({ data: [{ id: 1 }] }, null, 2));
  await assert.rejects(readAll({ path: pretty }), /line 1 is not valid JSON.*set key/);
  assert.deepEqual((await readAll({ path: pretty, key: 'data' })).rows, [{ id: 1 }]);
  await assert.rejects(jsonAdapter.source!({ path: write(d, 'l.jsonl', '{"a":1}\n'), key: 'a' }, io()), /key only applies to an array file/);
  await assert.rejects(readAll({ path: p, format: 'array' }), /the top level is an object, not an array of objects \(if the array is inside an object, set key\)/);
});

test('array errors say what is wrong and where', async () => {
  const d = dir();
  await assert.rejects(readAll({ path: write(d, 'a.json', '[{"a":1},') }), /is not valid JSON/);
  await assert.rejects(readAll({ path: write(d, 'b.json', '[{"a":1},{"a":2},3]') }), /item 3 is a number, not an object/);
  await assert.rejects(readAll({ path: write(d, 'c.json', '[{"a":1},null]') }), /item 2 is null, not an object/);
  await assert.rejects(readAll({ path: write(d, 'd.json', '[[1,2]]') }), /item 1 is an array, not an object/);
  await assert.rejects(readAll({ path: write(d, 'e.json', '[1]'), format: 'array' }), /item 1 is a number/);
});

test('a file that cannot be read says why', async () => {
  const d = dir();
  await assert.rejects(jsonAdapter.source!({ path: path.join(d, 'nope.json') }, io()), /does not exist/);
  await assert.rejects(jsonAdapter.source!({ path: d }, io()), /not a file/);
  await assert.rejects(jsonAdapter.source!({ path: write(d, 'empty.json', '') }, io()), /is empty/);
  await assert.rejects(jsonAdapter.source!({ path: write(d, 'what.json', 'hello') }, io()), /does not look like JSON \(it starts with "h"\)/);
});

test('an array file over the size limit is refused and points at JSON Lines', async () => {
  const d = dir();
  const p = write(d, 'big.json', JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i }))));
  await assert.rejects(readAll({ path: p, maxBytes: 200 }), /more than the 0 MiB an array file may be: put big data in JSON Lines/);
  const stdinText = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i })));
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { value: Readable.from([stdinText]), configurable: true });
  try {
    await assert.rejects(readAll({ path: '-', format: 'array', maxBytes: 200 }), /is bigger than 0 MiB/);
  } finally {
    Object.defineProperty(process, 'stdin', stdin);
  }
});

test('configuration mistakes are named', async () => {
  await assert.rejects(jsonAdapter.source!(null as never, io()), /configuration object/);
  await assert.rejects(jsonAdapter.source!({ path: '' }, io()), /needs a path/);
  await assert.rejects(jsonAdapter.source!({ path: 'x', format: 'xml' as never }, io()), /format must be one of array, lines/);
  await assert.rejects(jsonAdapter.source!({ path: 'x', key: 'a..b' }, io()), /dotted path/);
  await assert.rejects(jsonAdapter.source!({ path: 'x', maxBytes: -1 }, io()), /positive whole number/);
  await assert.rejects(jsonAdapter.sink!({ path: 'x', pretty: 'yes' as never }, io()), /true or false/);
});

test('a source can be read once', async () => {
  const d = dir();
  const source = await jsonAdapter.source!({ path: write(d, 'x.json', '[{"a":1}]') }, io());
  for await (const b of source.batches()) assert.equal(b.length, 1);
  assert.throws(() => source.batches(), /read once/);
  await source.close();
});

test('"-" reads standard input: JSON Lines by default, an array with format', async () => {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const feed = (text: string) => Object.defineProperty(process, 'stdin', { value: Readable.from([text.slice(0, 5), text.slice(5)]), configurable: true });
  try {
    feed('{"a":1}\n{"a":2}\n');
    assert.deepEqual((await readAll({ path: '-' })).rows, [{ a: 1 }, { a: 2 }]);
    feed('[{"a":1},{"a":2}]');
    assert.deepEqual((await readAll({ path: '-', format: 'array' })).rows, [{ a: 1 }, { a: 2 }]);
  } finally {
    Object.defineProperty(process, 'stdin', stdin);
  }
});

test('a sink writes an array, one object per line, across batches', async () => {
  const d = dir();
  const p = path.join(d, 'out.json');
  await writeAll({ path: p }, [[{ id: 1, name: 'a' }, { id: 2, name: 'b' }], [{ id: 3, name: 'c' }]]);
  assert.equal(read(p), '[\n  {"id":1,"name":"a"},\n  {"id":2,"name":"b"},\n  {"id":3,"name":"c"}\n]\n');
  assert.deepEqual(JSON.parse(read(p)), [{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }]);
  assert.deepEqual(leftovers(d), []);
});

test('a sink with no rows writes an empty array, and pretty spreads the objects out', async () => {
  const d = dir();
  await writeAll({ path: path.join(d, 'none.json') }, []);
  assert.equal(read(path.join(d, 'none.json')), '[]\n');
  const p = path.join(d, 'pretty.json');
  await writeAll({ path: p, pretty: true }, [[{ a: 1, n: { b: 2 } }], [{ a: 2, n: { b: 3 } }]]);
  assert.equal(read(p), '[\n  {\n    "a": 1,\n    "n": {\n      "b": 2\n    }\n  },\n  {\n    "a": 2,\n    "n": {\n      "b": 3\n    }\n  }\n]\n');
  assert.deepEqual(JSON.parse(read(p)), [{ a: 1, n: { b: 2 } }, { a: 2, n: { b: 3 } }]);
});

test('a sink writes JSON Lines for .jsonl, for .ndjson and when asked', async () => {
  const d = dir();
  await writeAll({ path: path.join(d, 'a.jsonl') }, [[{ a: 1 }, { a: 2 }], [{ a: 3 }]]);
  assert.equal(read(path.join(d, 'a.jsonl')), '{"a":1}\n{"a":2}\n{"a":3}\n');
  await writeAll({ path: path.join(d, 'b.ndjson') }, [[{ a: 1 }]]);
  assert.equal(read(path.join(d, 'b.ndjson')), '{"a":1}\n');
  await writeAll({ path: path.join(d, 'c.json'), format: 'lines' }, [[{ a: 1 }]]);
  assert.equal(read(path.join(d, 'c.json')), '{"a":1}\n');
  await writeAll({ path: path.join(d, 'empty.jsonl') }, []);
  assert.equal(read(path.join(d, 'empty.jsonl')), '');
});

test('values JSON cannot hold are written in a form that survives: dates, bigints and bytes', async () => {
  const d = dir();
  const p = path.join(d, 'v.jsonl');
  await writeAll({ path: p }, [[{ when: new Date('2026-01-02T03:04:05Z'), big: 12345678901234567890n, bytes: Buffer.from('hi'), nested: { b: Buffer.from('yo') }, nothing: undefined, none: null }]]);
  assert.deepEqual(JSON.parse(read(p)), { when: '2026-01-02T03:04:05.000Z', big: '12345678901234567890', bytes: 'aGk=', nested: { b: 'eW8=' }, none: null });
});

test('mode create never replaces a file; overwrite does, and keeps the permissions', async () => {
  const d = dir();
  const p = write(d, 'out.json', '["old"]');
  fs.chmodSync(p, 0o640);
  await assert.rejects(jsonAdapter.sink!({ path: p }, io()), /already exists: mode "create" never replaces/);
  await assert.rejects(jsonAdapter.sink!({ path: p, mode: 'create' }, io({ dryRun: true })), /already exists/);
  await writeAll({ path: p, mode: 'overwrite' }, [[{ a: 1 }]]);
  assert.deepEqual(JSON.parse(read(p)), [{ a: 1 }]);
  assert.equal(fs.statSync(p).mode & 0o777, 0o640);
  assert.deepEqual(leftovers(d), []);
});

test('append adds lines to a JSON Lines file, with or without a final newline there', async () => {
  const d = dir();
  const a = write(d, 'a.jsonl', '{"n":1}\n');
  await writeAll({ path: a, mode: 'append' }, [[{ n: 2 }]]);
  assert.equal(read(a), '{"n":1}\n{"n":2}\n');
  const b = write(d, 'b.jsonl', '{"n":1}');
  await writeAll({ path: b, mode: 'append' }, [[{ n: 2 }, { n: 3 }]]);
  assert.equal(read(b), '{"n":1}\n{"n":2}\n{"n":3}\n');
  const fresh = path.join(d, 'fresh.jsonl');
  await writeAll({ path: fresh, mode: 'append' }, [[{ n: 1 }]]);
  assert.equal(read(fresh), '{"n":1}\n');
  assert.deepEqual(leftovers(d), []);
});

test('append to an array file is refused, as is pretty for JSON Lines and a bad mode', async () => {
  const d = dir();
  await assert.rejects(jsonAdapter.sink!({ path: path.join(d, 'x.json'), mode: 'append' }, io()), /a JSON array cannot be added to/);
  await assert.rejects(jsonAdapter.sink!({ path: path.join(d, 'x.jsonl'), pretty: true }, io()), /pretty only applies to an array/);
  await assert.rejects(jsonAdapter.sink!({ path: path.join(d, 'x.json'), mode: 'sideways' as never }, io()), /mode must be one of/);
});

test('a failed pipe leaves the target as it was and no temporary file behind', async () => {
  const d = dir();
  const p = write(d, 'out.json', '["keep"]');
  await writeAll({ path: p, mode: 'overwrite' }, [[{ a: 1 }]], false);
  assert.equal(read(p), '["keep"]');
  const fresh = path.join(d, 'fresh.json');
  await writeAll({ path: fresh }, [[{ a: 1 }]], false);
  assert.equal(fs.existsSync(fresh), false);
  const lines = write(d, 'l.jsonl', '{"a":1}\n');
  await writeAll({ path: lines, mode: 'append' }, [[{ a: 2 }]], false);
  assert.equal(read(lines), '{"a":1}\n');
  assert.deepEqual(leftovers(d), []);
});

test('a sink refuses a missing folder and a target that is not a file', async () => {
  const d = dir();
  await assert.rejects(jsonAdapter.sink!({ path: path.join(d, 'missing-folder', 'x.json') }, io()), /folder .* does not exist/);
  await assert.rejects(jsonAdapter.sink!({ path: d, mode: 'overwrite' }, io()), /not a file/);
});

test('--dry-run writes nothing and says what it would do', async () => {
  const d = dir();
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  const fresh = path.join(d, 'new.json');
  await writeAll({ path: fresh }, [[{ a: 1 }, { a: 2 }]], true, { dryRun: true, log });
  assert.equal(fs.existsSync(fresh), false);
  const old = write(d, 'old.json', '["old"]');
  await writeAll({ path: old, mode: 'overwrite' }, [[{ a: 1 }]], true, { dryRun: true, log });
  assert.equal(read(old), '["old"]');
  const lines = write(d, 'l.jsonl', '{"a":1}\n');
  await writeAll({ path: lines, mode: 'append' }, [[{ a: 1 }], [{ a: 2 }, { a: 3 }]], true, { dryRun: true, log });
  assert.equal(read(lines), '{"a":1}\n');
  assert.deepEqual(logs, [`would write 2 rows to ${fresh}`, `would replace ${old} with 1 row`, `would append 3 rows to ${lines}`]);
  assert.deepEqual(leftovers(d), []);
});

test('"-" writes JSON on standard output: JSON Lines by default, an array with format', async () => {
  const lines = await captureStdout(async () => {
    const sink = await jsonAdapter.sink!({ path: '-' }, io());
    await sink.write([{ a: 1 }]);
    await sink.write([{ a: 2 }]);
    await sink.close(true);
  });
  assert.equal(lines, '{"a":1}\n{"a":2}\n');
  const array = await captureStdout(async () => {
    const sink = await jsonAdapter.sink!({ path: '-', format: 'array' }, io());
    await sink.write([{ a: 1 }]);
    await sink.write([{ a: 2 }]);
    await sink.close(true);
  });
  assert.equal(array, '[\n  {"a":1},\n  {"a":2}\n]\n');
  const logs: string[] = [];
  const dry = await captureStdout(async () => {
    const sink = await jsonAdapter.sink!({ path: '-' }, io({ dryRun: true, log: (l) => logs.push(l) }));
    await sink.write([{ a: 1 }]);
    await sink.close(true);
  });
  assert.equal(dry, '');
  assert.deepEqual(logs, ['would print 1 rows as JSON']);
});

test('a row that cannot be written as JSON is an error, in a real run and in a dry run', async () => {
  const d = dir();
  const circular: Row = { a: 1 };
  circular.self = circular;
  for (const dryRun of [false, true]) {
    const sink = await jsonAdapter.sink!({ path: path.join(d, `c${dryRun}.jsonl`) }, io({ dryRun }));
    await assert.rejects(sink.write([circular]), /circular|Converting circular/i);
    await sink.close(false);
  }
  assert.deepEqual(leftovers(d), []);
});

test('what is written reads back the same, as an array and as JSON Lines', async () => {
  const d = dir();
  const rows: Row[] = [{ id: 1, name: 'a', tags: ['x', 'y'], extra: { n: null } }, { id: 2, name: 'é "quoted"\nline', tags: [], extra: {} }, { id: 3 }];
  for (const name of ['rt.json', 'rt.jsonl']) {
    const p = path.join(d, name);
    await writeAll({ path: p }, [rows.slice(0, 2), rows.slice(2)]);
    assert.deepEqual((await readAll({ path: p })).rows, rows);
  }
});

test('a big file goes through in batches without trouble', async () => {
  const d = dir();
  const src = path.join(d, 'big.jsonl');
  const dst = path.join(d, 'copy.json');
  fs.writeFileSync(src, Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ id: i, text: `row ${i}` })).join('\n') + '\n');
  const source = await jsonAdapter.source!({ path: src }, io({ batchSize: 1000 }));
  const sink = await jsonAdapter.sink!({ path: dst }, io());
  let n = 0;
  for await (const b of source.batches()) {
    n += b.length;
    await sink.write(b);
  }
  await source.close();
  await sink.close(true);
  assert.equal(n, 20_000);
  const back = JSON.parse(read(dst)) as Row[];
  assert.equal(back.length, 20_000);
  assert.deepEqual(back[19_999], { id: 19_999, text: 'row 19999' });
});

test('JsonError carries its name', () => {
  assert.equal(new JsonError('x').name, 'JsonError');
});
