import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { makeSession, registerDbDrivers, type CompiledQuery, type DbDriver, type QueryResult } from '@pulpfixer/kit/db';
import { clearIoAdapters, registerIoAdapters } from '@pulpfixer/kit/io';
import { csvAdapter } from '@pulpfixer/plugin-csv/api';
import { dbAdapter, putConnection } from '@pulpfixer/plugin-db';
import { from, memoryAdapter, memorySink, memorySource, runPipe, stdoutAdapter } from '@pulpfixer/plugin-io/api';
import plugin, { processedFile, shape, stagingFile } from '../src/index.js';

// A throwaway pf home: the tests never see the real connections.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-{{name}}-test-'));
process.env.PF_HOME = path.join(work, 'home');
process.env.NO_COLOR = '1';

const INPUT = '{{input}}' as string;
const OUTPUT = '{{output}}' as string;

/** A driver that runs nothing: it records each statement and answers with `respond`. */
function fakeDriver(respond: (q: CompiledQuery) => QueryResult) {
  const log: CompiledQuery[] = [];
  const driver: DbDriver = {
    id: 'fake',
    label: 'Fake',
    dialect: 'sqlite',
    forms: [{ id: 'params', label: 'Nothing to ask', fields: [] }],
    describe: () => 'fake',
    connect: async () =>
      makeSession(
        async (q) => {
          log.push(q);
          return respond(q);
        },
        async () => undefined,
      ),
  };
  registerDbDrivers([driver]);
  putConnection('{{connection}}', { driver: 'fake', form: 'params', params: {}, secrets: {} });
  return log;
}

/** Register the adapters the way pf does at startup. */
function adapters(): void {
  clearIoAdapters();
  registerIoAdapters([dbAdapter, csvAdapter, memoryAdapter, stdoutAdapter], 'test');
}

/** Run `pf {{name}} ...args` with stderr captured. */
async function run(...args: string[]): Promise<{ code: number; stderr: string; stdout: string }> {
  const err: string[] = [];
  const out: string[] = [];
  const se = process.stderr.write.bind(process.stderr);
  const so = process.stdout.write.bind(process.stdout);
  process.stderr.write = ((s: string | Uint8Array) => (typeof s === 'string' ? err.push(s) : se(s), true)) as typeof process.stderr.write;
  process.stdout.write = ((s: string | Uint8Array) => (typeof s === 'string' ? out.push(s) : so(s), true)) as typeof process.stdout.write;
  try {
    const code = await plugin.commands[0]!.run(buildContext(os.tmpdir()), args);
    return { code, stderr: err.join(''), stdout: out.join('') };
  } finally {
    process.stderr.write = se;
    process.stdout.write = so;
  }
}

test('shape is the conversion of each row: it passes rows through until you define it (change it, and test it here)', () => {
  assert.deepEqual(shape({ id: 1, name: 'a' }), { id: 1, name: 'a' });
});

test('pf {{name}} lists its pipes and the deliver saga', async () => {
  adapters();
  const r = await run();
  assert.equal(r.code, 0, r.stderr);
  const cat = JSON.parse((await run('list', '--json')).stdout) as { pipes: { name: string }[]; sagas: { name: string; stages: { id: string }[] }[] };
  assert.deepEqual(cat.pipes.map((i) => i.name), ['import', 'process', 'output']);
  assert.deepEqual(cat.sagas.map((s) => s.name), ['deliver']);
  assert.deepEqual(cat.sagas[0]!.stages.map((s) => s.id), ['import', 'process', 'output']);
});

test('a pipe is plain code: run it on rows in memory, no adapter and no files', async () => {
  adapters();
  const out: Record<string, unknown>[] = [];
  const report = await runPipe(
    {
      label: '{{name}} copy',
      inputs: { source: memorySource([{ id: 1 }, { id: 2 }]) },
      outputs: { target: memorySink(out) },
      body: async ({ inputs, outputs }) => void (await from(inputs.source!).convert(shape).to(outputs.target!)),
    },
    { ctx: buildContext(os.tmpdir()), yes: true },
  );
  assert.equal(report.ran, true);
  assert.deepEqual(report.written, { target: 2 });
  assert.deepEqual(out, [{ id: 1 }, { id: 2 }]);
});

/** The two ends of a saga run: where it reads and where it writes, made for the kind this repo was created with. */
function ends(tag: string): { from: string; to: string } {
  let from = 'items';
  if (INPUT === 'csv') {
    from = path.join(work, `${tag}-in.csv`);
    fs.writeFileSync(from, 'id,name\n1,a\n2,b\n');
  }
  return { from, to: OUTPUT === 'csv' ? path.join(work, `${tag}-out.csv`) : `copy_of_${tag}` };
}

test('deliver runs the three stages in order: import, process, output', async () => {
  adapters();
  const log = fakeDriver((q) => (/^SELECT/.test(q.text) ? { rows: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] } : { rows: [] }));
  const { from, to } = ends('full');
  const w = path.join(work, 'full-work');
  const r = await run('deliver', '--source', from, '--target', to, '--work', w, '--yes');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /stage 1\/3 Import/);
  assert.match(r.stderr, /stage 2\/3 Process/);
  assert.match(r.stderr, /stage 3\/3 Output/);
  assert.equal(fs.readFileSync(stagingFile(w), 'utf8'), 'id,name\n1,a\n2,b\n');
  assert.equal(fs.readFileSync(processedFile(w), 'utf8'), 'id,name\n1,a\n2,b\n');
  if (OUTPUT === 'csv') assert.equal(fs.readFileSync(to, 'utf8'), 'id,name\n1,a\n2,b\n');
  else assert.ok(log.some((q) => new RegExp(`INSERT INTO .*${to}`).test(q.text)), log.map((q) => q.text).join('\n'));
});

test('a stage runs alone: --from process starts at stage 2, and says so when the import has not run', async () => {
  adapters();
  fakeDriver(() => ({ rows: [{ id: 1, name: 'a' }] }));
  const { from, to } = ends('alone');
  const w = path.join(work, 'alone-work');
  const missing = await run('deliver', '--source', from, '--target', to, '--work', w, '--from', 'process', '--yes');
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /run the import stage first/);

  assert.equal((await run('import', '--source', from, '--work', w, '--yes')).code, 0);
  const rest = await run('deliver', '--source', from, '--target', to, '--work', w, '--only', 'process', '--yes');
  assert.equal(rest.code, 0, rest.stderr);
  assert.equal(fs.existsSync(processedFile(w)), true);
  assert.equal(fs.existsSync(to) && OUTPUT === 'csv', false, 'only the process stage ran');
});

test('--dry-run --only import reads but writes nothing, and an unknown stage is a usage error', async () => {
  adapters();
  fakeDriver(() => ({ rows: [{ id: 1, name: 'a' }] }));
  const { from, to } = ends('dry');
  const w = path.join(work, 'dry-work');
  const r = await run('deliver', '--source', from, '--target', to, '--work', w, '--dry-run', '--only', 'import');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(stagingFile(w)), false);
  const bad = await run('deliver', '--source', from, '--target', to, '--only', 'nope');
  assert.equal(bad.code, 2);
});
