import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Row } from '@pulpfixer/kit/io';
import { memorySink, memorySource } from '../src/adapters/memory.js';
import { definePipes, pipeCatalog, type PipeDef, type SagaDef } from '../src/define.js';
import { capture, ctx, freshAdapters, rows } from './helpers.js';

function pkg(pipes: Record<string, PipeDef>, sagas: Record<string, SagaDef>) {
  const plugin = definePipes({ name: 'etl', summary: 'Test pipes', pipes, sagas });
  const run = (...args: string[]) => capture(() => plugin.commands[0]!.run(ctx(), args));
  return { plugin, run };
}

function two() {
  const a: Row[] = [];
  const b: Row[] = [];
  const pipes: Record<string, PipeDef> = {
    fetch: { summary: 'Fetch', params: { n: { type: 'number', default: 2 } }, inputs: ({ n }) => ({ s: memorySource(rows(n)) }), outputs: { d: memorySink(a) } },
    pack: { summary: 'Pack', inputs: () => ({ s: memorySource(rows(1)) }), outputs: { d: memorySink(b) } },
  };
  return { a, b, pipes };
}

test('definePipes checks sagas when it is defined', () => {
  const { pipes } = two();
  const make = (sagas: Record<string, SagaDef>) => () => definePipes({ name: 'etl', summary: '', pipes, sagas });
  assert.throws(make({ x: { summary: '', stages: [{ id: 's', steps: [{ pipe: 'nope' }] }] } }), /runs the pipe "nope", which this package does not have/);
  assert.throws(make({ x: { summary: '', stages: [{ id: 's', steps: [{ query: 'q' }] }] } }), /no queries/);
  assert.throws(make({ fetch: { summary: '', stages: [{ id: 's', steps: [{ pipe: 'fetch' }] }] } }), /both a saga and a pipe/);
  assert.throws(make({ Bad: { summary: '', stages: [{ id: 's', steps: [{ pipe: 'fetch' }] }] } }), /saga name/);
  assert.throws(make({ x: { summary: '', params: { from: {} }, stages: [{ id: 's', steps: [{ pipe: 'fetch' }] }] } }), /flag of the command itself/);
  assert.throws(make({ x: { summary: '', stages: [{ id: 's', steps: [{ pipe: 'fetch', id: 'a' }, { pipe: 'fetch', id: 'a' }] }] } }), /listed twice/);
  assert.throws(make({ x: { summary: '', stages: [{ id: 's a', steps: [{ pipe: 'fetch' }] }] } }), /stage id/);
  assert.throws(make({ x: { summary: '', stages: [{ id: 's', steps: [{ pf: [] }] }] } }), /words after "pf"/);
  // The same pipe twice gets distinct ids.
  assert.doesNotThrow(make({ x: { summary: '', stages: [{ id: 's', steps: [{ pipe: 'fetch' }, { pipe: 'fetch' }] }] } }));
});

test('a saga runs its stages in order and passes its parameters to the pipes', async () => {
  freshAdapters();
  const { a, b, pipes } = two();
  const { run } = pkg(pipes, {
    deliver: {
      summary: 'Fetch and pack',
      params: { n: { type: 'number', default: 2 } },
      stages: [
        { id: 'download', label: 'Download', steps: [{ pipe: 'fetch' }] },
        { id: 'pack', steps: [{ pipe: 'pack' }] },
      ],
    },
  });
  const r = await run('deliver', '--n', '5');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(a.length, 5);
  assert.equal(b.length, 1);
  assert.match(r.stderr, /stage 1\/2 Download/);
  assert.match(r.stderr, /stage 2\/2 pack/);
});

test('--from and --only choose stages; an unknown stage is a usage error', async () => {
  freshAdapters();
  const { a, b, pipes } = two();
  const { run } = pkg(pipes, {
    deliver: { summary: 'S', stages: [{ id: 'download', steps: [{ pipe: 'fetch' }] }, { id: 'pack', steps: [{ pipe: 'pack' }] }] },
  });
  assert.equal((await run('deliver', '--from', 'pack')).code, 0);
  assert.equal(a.length, 0);
  assert.equal(b.length, 1);
  assert.equal((await run('deliver', '--only', 'download')).code, 0);
  assert.equal(a.length, 2);
  assert.equal(b.length, 1);
  const bad = await run('deliver', '--from', 'nope');
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /no such stage.*Stages: download, pack/);
  assert.equal((await run('deliver', '--from', 'pack', '--only', 'pack')).code, 2);
  assert.equal((await run('deliver', '--bogus')).code, 2);
});

test('a failed step stops the saga and says where to resume', async () => {
  freshAdapters();
  const { b, pipes } = two();
  const { run } = pkg(pipes, {
    deliver: { summary: 'S', stages: [{ id: 'download', steps: [{ run: 'exit 3', writes: false }] }, { id: 'pack', steps: [{ pipe: 'pack' }] }] },
  });
  const r = await run('deliver');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /resume with.*--from download/);
  assert.equal(b.length, 0);
});

test('shell steps need the one question, are skipped on a dry run, and run with --yes', async () => {
  freshAdapters();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-'));
  const mark = path.join(dir, 'mark.txt');
  const { pipes } = two();
  const { run } = pkg(pipes, { s: { summary: 'S', stages: [{ id: 'one', steps: [{ run: `echo hi > ${JSON.stringify(mark)}` }] }] } });
  assert.equal((await run('s', '--dry-run')).code, 0);
  assert.equal(fs.existsSync(mark), false);
  // No terminal and no --yes: it refuses instead of writing.
  assert.notEqual((await run('s')).code, 0);
  assert.equal(fs.existsSync(mark), false);
  assert.equal((await run('s', '--yes')).code, 0);
  assert.equal(fs.readFileSync(mark, 'utf8').trim(), 'hi');
});

test('step parameters can be mapped, and a wrong one is reported', async () => {
  freshAdapters();
  const { a, pipes } = two();
  const { run } = pkg(pipes, {
    ok: { summary: 'S', params: { rows: { type: 'number', default: 3 } }, stages: [{ id: 'x', steps: [{ pipe: 'fetch', params: (p) => ({ n: Number(p.rows) + 1 }) }] }] },
    bad: { summary: 'S', stages: [{ id: 'x', steps: [{ pipe: 'fetch', params: { zzz: 1 } }] }] },
  });
  assert.equal((await run('ok', '--rows', '2')).code, 0);
  assert.equal(a.length, 3);
  const bad = await run('bad');
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /"zzz" is not a parameter/);
});

test('the catalog and the list show sagas, the menu has entries for them', () => {
  freshAdapters();
  const { pipes } = two();
  const { plugin, run } = pkg(pipes, {
    deliver: {
      summary: 'Fetch and pack',
      params: { n: { type: 'number' } },
      stages: [
        { id: 'download', label: 'Download', limit: 2, steps: [{ pipe: 'fetch' }, { pipe: 'fetch', id: 'again' }] },
        { id: 'pack', steps: [{ pf: ['excel-pack', 'build'] }, { run: 'tar czf out.tgz out/' }] },
      ],
    },
  });
  const cat = pipeCatalog({ name: 'etl', summary: 'T', pipes, sagas: { deliver: { summary: 'Fetch and pack', params: { n: { type: 'number' } }, stages: [{ id: 'download', label: 'Download', limit: 2, steps: [{ pipe: 'fetch' }, { pipe: 'fetch', id: 'again' }] }, { id: 'pack', steps: [{ pf: ['excel-pack', 'build'] }, { run: 'tar czf out.tgz out/' }] }] } } });
  const saga = cat.sagas![0]!;
  assert.equal(saga.name, 'deliver');
  assert.equal(saga.writes, true);
  assert.match(saga.usage, /pf etl deliver \[--n <n>\] \[--from <stage>\] \[--only <stage>\] \[--dry-run\] \[--yes\] \[--batch-size <n>\]/);
  assert.deepEqual(saga.stages.map((s) => [s.id, s.label, s.limit, s.steps.map((x) => `${x.id}:${x.kind}:${x.writes}`)]), [
    ['download', 'Download', 2, ['fetch:pipe:false', 'again:pipe:false']],
    ['pack', 'pack', 1, ['pf-excel-pack-build:pf:true', 'tar:shell:true']],
  ]);
  const ids = plugin.own!(ctx()).map((e) => e.id);
  assert.ok(ids.includes('etl:deliver') && ids.includes('etl:deliver:dry-run'));
  assert.equal(plugin.own!(ctx()).find((e) => e.id === 'etl:deliver')!.group, 'sagas');
  void run;
});

test('list prints the saga with its stages', async () => {
  freshAdapters();
  const { pipes } = two();
  const { run } = pkg(pipes, { deliver: { summary: 'Fetch and pack', stages: [{ id: 'download', steps: [{ pipe: 'fetch' }] }, { id: 'pack', steps: [{ pipe: 'pack' }] }] } });
  const r = await run('list');
  assert.match(r.stdout, /pf etl deliver/);
  assert.match(r.stdout, /saga: download > pack/);
  const json = JSON.parse((await run('list', '--json')).stdout);
  assert.equal(json.sagas[0].name, 'deliver');
});
