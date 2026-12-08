import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { clearDbDrivers } from '@pulpfixer/kit/db';
import { clearIoAdapters } from '@pulpfixer/kit/io';
import { csvSink, csvSource } from '@pulpfixer/plugin-csv/api';
import { jsonSink, jsonSource } from '@pulpfixer/plugin-json/api';
import { definePipes, loadAnonymization, loadConversion } from '@pulpfixer/plugin-io/api';
import { ioCommand } from '@pulpfixer/plugin-io';
import { BUILTIN_PLUGINS } from '../src/plugins/index.js';
import { registerPluginContributions } from '../src/plugins/loader.js';

let home: string;
let work: string;
const ctx = buildContext(os.tmpdir());

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-spec-home-'));
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-spec-work-'));
  process.env.PF_HOME = home;
  process.env.NO_COLOR = '1';
  process.env.PF_ANON_KEY_SPECS = 'c'.repeat(64);
  clearDbDrivers();
  clearIoAdapters();
  registerPluginContributions(BUILTIN_PLUGINS, true);
});

after(() => {
  delete process.env.PF_HOME;
  delete process.env.PF_ANON_KEY_SPECS;
  clearDbDrivers();
  clearIoAdapters();
});

const file = (name: string, text: string): string => {
  const p = path.join(work, name);
  fs.writeFileSync(p, text);
  return p;
};

async function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = process.stdout.write.bind(process.stdout);
  const se = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string | Uint8Array) => (typeof s === 'string' ? out.push(s) : so(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => (typeof s === 'string' ? err.push(s) : se(s), true)) as typeof process.stderr.write;
  try {
    const code = await ioCommand.run(ctx, args);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = so;
    process.stderr.write = se;
  }
}

const conversion = JSON.stringify({
  kind: 'conversion',
  version: 1,
  fields: {
    id: { type: 'int', from: 'order_id' },
    customer: '=trim(first) & " " & trim(last)',
    total: { type: 'decimal', from: 'cents', shift: -2 },
    placed: { type: 'date', from: 'placed_at', iso: true },
  },
});

const policy = JSON.stringify({
  kind: 'anonymization',
  version: 1,
  key: 'specs',
  tables: { customers: { id: 'keep', email: 'email', name: 'name', city: { rule: 'expr', expr: 'upper(value)' } }, audit: 'skip' },
});

test('pf io convert reads a real CSV file through a JSON conversion', async () => {
  const spec = file('orders.conversion.json', conversion);
  const csv = file('orders.csv', 'order_id,first,last,cents,placed_at\n1, Ada ,Lovelace,1250,2026-03-04\n2,Bo,Peep,99,2026-03-05T10:00:00Z\n');
  const r = await run('convert', spec, csv);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    r.stdout.trim().split('\n').map((l) => JSON.parse(l)),
    [
      { id: 1, customer: 'Ada Lovelace', total: '12.50', placed: '2026-03-04T00:00:00.000Z' },
      { id: 2, customer: 'Bo Peep', total: '0.99', placed: '2026-03-05T10:00:00.000Z' },
    ],
  );
});

test('pf io convert anonymizes a real JSON Lines file with a JSON policy, and a pipe can use both files', async () => {
  const spec = file('policy.json', policy);
  const input = file('customers.jsonl', '{"id":1,"email":"ada@x.io","name":"Ada L","city":"oslo"}\n{"id":2,"email":"bo@x.io","name":"Bo P","city":"rome"}\n');
  const r = await run('convert', spec, input, '--table', 'customers');
  assert.equal(r.code, 0, r.stderr);
  const rows = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => x.id), [1, 2]);
  assert.deepEqual(rows.map((x) => x.city), ['OSLO', 'ROME']);
  assert.ok(rows.every((x) => /@example\.invalid$/.test(x.email)));
  assert.ok(!r.stdout.includes('ada@x.io') && !r.stdout.includes('Ada L'));

  // the same files in a pipe package: the specs are data, the pipe is three lines
  const customers = loadAnonymization(spec).policy;
  const orders = loadConversion(file('orders2.json', conversion)).converter;
  const out = path.join(work, 'out.jsonl');
  const csvOut = path.join(work, 'orders-out.csv');
  const plugin = definePipes({
    name: 'spec-pipes',
    summary: 'JSON specs in pipes',
    pipes: {
      customers: { summary: 'anonymized customers', inputs: { rows: jsonSource({ path: input }) }, outputs: { out: jsonSink({ path: out, mode: 'overwrite' }) }, transform: customers.table('customers') },
      orders: {
        summary: 'orders',
        inputs: { rows: csvSource({ path: path.join(work, 'orders.csv') }) },
        outputs: { out: csvSink({ path: csvOut, mode: 'overwrite' }) },
        transform: orders,
      },
    },
  });
  assert.equal(await plugin.commands[0]!.run(ctx, ['customers', '--yes']), 0);
  assert.equal(fs.readFileSync(out, 'utf8').trim().split('\n').length, 2);
  assert.equal(await plugin.commands[0]!.run(ctx, ['orders', '--yes']), 0);
  assert.match(fs.readFileSync(csvOut, 'utf8'), /^id,customer,total,placed\n1,Ada Lovelace,12\.50,2026-03-04T00:00:00\.000Z\n/);
});

test('pf io check on a real spec file', async () => {
  const r = await run('check', file('check.json', policy));
  assert.equal(r.code, 0);
  assert.match(r.stdout, /an mxspec anonymization policy: key "specs", 1 table, 1 skipped/);
});
