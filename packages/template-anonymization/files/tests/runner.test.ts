import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { lineSplitter, runStages, spawnJobs, type StartJob } from '../src/runner.js';

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A fake job runner that records the order and the most that ran at once. */
function fake(fail: string[] = []): { start: StartJob; started: string[]; maxRunning: () => number } {
  const started: string[] = [];
  let running = 0;
  let max = 0;
  return {
    started,
    maxRunning: () => max,
    start: async (id) => {
      started.push(id);
      running++;
      max = Math.max(max, running);
      await tick();
      running--;
      return { code: fail.includes(id) ? 3 : 0 };
    },
  };
}

test('jobs of a stage run together, never more than the limit', async () => {
  const f = fake();
  const { ok, results } = await runStages([['a', 'b', 'c', 'd', 'e']], f.start, { limit: 2 });
  assert.ok(ok);
  assert.equal(f.maxRunning(), 2);
  assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok', 'ok', 'ok']);
});

test('a stage starts only when the one before it has worked', async () => {
  const order: string[] = [];
  const start: StartJob = async (id) => {
    order.push(`start ${id}`);
    await tick(id === 'slow' ? 30 : 1);
    order.push(`end ${id}`);
    return { code: 0 };
  };
  await runStages([['slow', 'fast'], ['next']], start, { limit: 4 });
  assert.ok(order.indexOf('start next') > order.indexOf('end slow'));
  assert.ok(order.indexOf('start fast') < order.indexOf('end slow'), 'the jobs of a stage overlap');
});

test('a failure stops new jobs, lets the running ones finish and skips later stages', async () => {
  const f = fake(['b']);
  const { ok, results } = await runStages([['a', 'b', 'c', 'd'], ['e']], f.start, { limit: 2 });
  assert.equal(ok, false);
  const status = Object.fromEntries(results.map((r) => [r.id, r.status]));
  assert.equal(status.b, 'failed');
  assert.equal(status.a, 'ok');
  assert.equal(status.e, 'skipped');
  assert.ok(!f.started.includes('e'));
  assert.equal(results.length, 5, 'every job has a result');
});

test('a start that throws is a failed job, not a crash', async () => {
  const { ok, results } = await runStages([['a']], async () => { throw new Error('boom'); }, { limit: 1 });
  assert.equal(ok, false);
  assert.equal(results[0]!.status, 'failed');
});

test('the limit is a whole number of at least 1', async () => {
  await assert.rejects(runStages([['a']], fake().start, { limit: 0 }), /limit/);
  await assert.rejects(runStages([['a']], fake().start, { limit: 1.5 }), /limit/);
});

test('progress callbacks see every job once', async () => {
  const seen: string[] = [];
  await runStages([['a', 'b']], fake().start, { limit: 2, onStart: (id) => seen.push(`+${id}`), onDone: (r) => seen.push(`-${r.id}`) });
  assert.deepEqual([...seen].sort(), ['+a', '+b', '-a', '-b']);
});

test('lineSplitter yields whole lines, also across chunks', () => {
  const lines: string[] = [];
  const s = lineSplitter((l) => lines.push(l));
  s.push('one\ntw');
  s.push('o\r\nthree');
  s.end();
  assert.deepEqual(lines, ['one', 'two', 'three']);
});

test('spawnJobs runs a real process per job: no shell, prefixed output, a log file, the exit code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anon-runner-'));
  const said: string[] = [];
  const secret = 'ab'.repeat(32);
  process.env.PF_ANON_KEY_RUNNER_TEST = secret;
  try {
    const start = spawnJobs({
      command: [process.execPath, '-e', 'console.log("hello " + process.argv[1] + " " + process.argv.length); console.error("err"); process.exit(process.argv[1] === "bad" ? 3 : 0)'],
      argsFor: (id) => [id],
      cwd: dir,
      logDir: path.join(dir, 'logs'),
      say: (l) => said.push(l),
    });
    const ok = await start('good;rm -rf');
    const bad = await start('bad');
    assert.equal(ok.code, 0);
    assert.equal(bad.code, 3);
    assert.ok(said.includes('[good;rm -rf] hello good;rm -rf 2'), 'the id is one argument, nothing runs it through a shell');
    assert.ok(said.includes('[bad] err'));
    const log = fs.readFileSync(bad.log!, 'utf8');
    assert.match(log, /hello bad/);
    assert.equal(fs.statSync(bad.log!).mode & 0o077, 0, 'the log is private');
    assert.equal(fs.statSync(path.join(dir, 'logs')).mode & 0o077, 0, 'so is its folder');
    assert.ok(!said.join('\n').includes(secret) && !log.includes(secret), 'the key is never on a line or in a log');
  } finally {
    delete process.env.PF_ANON_KEY_RUNNER_TEST;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a program that cannot start is a failed job with code 127', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anon-runner-'));
  try {
    const start = spawnJobs({ command: [path.join(dir, 'missing')], argsFor: (id) => [id], cwd: dir, logDir: path.join(dir, 'logs'), say: () => undefined });
    assert.equal((await start('a')).code, 127);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
