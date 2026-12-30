import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { makeSession, registerDbDrivers, type CompiledQuery, type DbDriver, type QueryResult } from '@pulpfixer/kit/db';
import { putConnection } from '@pulpfixer/plugin-db';
import plugin from '../src/index.js';

// A throwaway pf home: the tests never see the real connections.
process.env.PF_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'query-{{name}}-test-'));
process.env.NO_COLOR = '1';

/** A driver that runs nothing: it records each statement and answers with `respond`. */
function fakeDriver(respond: (q: CompiledQuery) => QueryResult) {
  const log: CompiledQuery[] = [];
  const driver: DbDriver = {
    id: 'fake',
    label: 'Fake',
    dialect: '{{driver}}' as DbDriver['dialect'],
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

/** Run `pf {{name}} ...args` with stdout and stderr captured. */
async function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = process.stdout.write.bind(process.stdout);
  const se = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string | Uint8Array) => (out.push(String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => (err.push(String(s)), true)) as typeof process.stderr.write;
  try {
    const code = await plugin.commands[0]!.run(buildContext(os.tmpdir()), args);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = so;
    process.stderr.write = se;
  }
}

test('pf {{name}} lists its queries', async () => {
  fakeDriver(() => ({ rows: [] }));
  const r = await run();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /pf {{name}} ping/);
});

test('ping returns the server time', async () => {
  const log = fakeDriver(() => ({ rows: [{ now: '2026-01-01 00:00:00' }] }));
  const r = await run('ping', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [{ now: '2026-01-01 00:00:00' }]);
  assert.equal(log[0]!.text, 'SELECT CURRENT_TIMESTAMP AS now');
});

test('pf {{name}} lists the refresh saga with its stages', async () => {
  fakeDriver(() => ({ rows: [] }));
  const r = await run();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /refresh/);
  const cat = JSON.parse((await run('list', '--json')).stdout) as { sagas: { name: string; stages: { id: string; steps: { id: string; writes: boolean | null }[] }[] }[] };
  assert.deepEqual(cat.sagas.map((s) => s.name), ['refresh']);
  assert.deepEqual(cat.sagas[0]!.stages.map((s) => s.id), ['prepare', 'load', 'report']);
});

test('refresh runs prepare, load and report in order and records the note', async () => {
  const log = fakeDriver((q) => (/COUNT\(\*\)/.test(q.text) ? { rows: [{ runs: 1, last: 'now' }] } : { rows: [] }));
  const r = await run('refresh', '--note', 'first', '--yes');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /stage 1\/3 Prepare/);
  assert.match(r.stderr, /stage 2\/3 Load/);
  assert.match(r.stderr, /stage 3\/3 Report/);
  const texts = log.map((q) => q.text);
  const at = (re: RegExp) => texts.findIndex((t) => re.test(t));
  assert.ok(at(/CREATE TABLE IF NOT EXISTS refresh_log/) >= 0 && at(/INSERT INTO refresh_log/) > at(/CREATE TABLE/), texts.join('\n'));
  assert.ok(at(/COUNT\(\*\)/) > at(/INSERT INTO/));
  assert.equal(log[at(/INSERT INTO/)]!.values[0], 'first');
});

test('--from load skips the prepare stage, a dry run writes nothing, an unknown stage is a usage error', async () => {
  const log = fakeDriver(() => ({ rows: [] }));
  assert.equal((await run('refresh', '--from', 'load', '--yes')).code, 0);
  assert.ok(!log.some((q) => /CREATE TABLE/.test(q.text)), 'prepare was skipped');
  log.length = 0;
  const dry = await run('refresh', '--dry-run');
  assert.equal(dry.code, 0, dry.stderr);
  assert.ok(!log.some((q) => /INSERT INTO|CREATE TABLE/.test(q.text)), log.map((q) => q.text).join('\n'));
  assert.equal((await run('refresh', '--from', 'nope')).code, 2);
});

test('a failing step stops the saga and names the stage to resume from', async () => {
  fakeDriver((q) => {
    if (/INSERT INTO/.test(q.text)) throw new Error('disk full');
    return { rows: [] };
  });
  const r = await run('refresh', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--from load/);
});
