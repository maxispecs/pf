import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CommandFailed } from '../src/run-command.js';
import { RELAY_ENV, MAX_RELAY_LINE, RelayReader, parseRelayLine, relayFd, relayMonitor, runPfMonitored } from '../src/run-relay.js';
import { RunCancelled, stepMonitor, type RunEvent, type RunMonitor } from '../src/run-monitor.js';

const child = path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay-child.ts');
const PF = [process.execPath, '--conditions=source', '--import', 'tsx', child];

function recorder(): { monitor: RunMonitor; events: RunEvent[]; abort(): void } {
  const controller = new AbortController();
  const events: RunEvent[] = [];
  return {
    events,
    abort: () => controller.abort(),
    monitor: { screen: false, signal: controller.signal, emit: (e) => void events.push(e), log: (line) => void events.push({ type: 'log', line }), gate: async () => undefined, ask: async () => true },
  };
}

const line = (e: unknown, v = 1): string => JSON.stringify({ v, e });

test('relayFd reads fd:N from the environment', () => {
  assert.equal(relayFd({ [RELAY_ENV]: 'fd:3' }), 3);
  assert.equal(relayFd({ [RELAY_ENV]: 'fd:7' }), 7);
  assert.equal(relayFd({ [RELAY_ENV]: 'fd:1' }), null, 'stdout and stderr are never it');
  assert.equal(relayFd({ [RELAY_ENV]: '3' }), null);
  assert.equal(relayFd({ [RELAY_ENV]: 'fd:3;rm' }), null);
  assert.equal(relayFd({}), null);
});

test('relayMonitor writes one JSON line per event, never asks, and stops writing when the pipe breaks', async () => {
  const written: string[] = [];
  let fail = false;
  const m = relayMonitor({
    write: (l) => {
      if (fail) throw new Error('EPIPE');
      written.push(l);
    },
    signal: new AbortController().signal,
  });
  m.emit({ type: 'phase', phase: 'running' });
  m.log('hi', 'warn');
  assert.deepEqual(written.map((l) => JSON.parse(l)), [
    { v: 1, e: { type: 'phase', phase: 'running' } },
    { v: 1, e: { type: 'log', line: 'hi', level: 'warn' } },
  ]);
  assert.ok(written.every((l) => l.endsWith('\n') && l.indexOf('\n') === l.length - 1));
  assert.equal(await m.ask('q'), false);
  fail = true;
  m.log('lost');
  fail = false;
  m.log('also lost: it stays broken');
  assert.equal(written.length, 2);
});

test('parseRelayLine accepts the known events and refuses the rest', () => {
  assert.deepEqual(parseRelayLine(line({ type: 'phase', phase: 'running', detail: 'x', step: 'a/b' })), { type: 'phase', phase: 'running', detail: 'x' }, "a child's own step tag is dropped");
  assert.deepEqual(parseRelayLine(line({ type: 'counter', name: 'rows', role: 'output', rows: 3, total: null, bytes: 10 })), { type: 'counter', name: 'rows', role: 'output', rows: 3, total: null, bytes: 10 });
  assert.deepEqual(parseRelayLine(line({ type: 'log', line: 'a\x1b[2Jb\x1b[31mred\x1b[0m', level: 'dim' })), { type: 'log', line: 'ab\x1b[31mred\x1b[0m', level: 'dim' });
  assert.deepEqual(parseRelayLine(line({ type: 'note', text: 'n' })), { type: 'note', text: 'n' });
  assert.deepEqual(parseRelayLine(line({ type: 'step', stage: 's', step: 't', status: 'failed', detail: 'd' })), { type: 'step', stage: 's', step: 't', status: 'failed', detail: 'd' });
  assert.deepEqual(parseRelayLine(line({ type: 'saga', title: 'T', stages: [{ id: 's', label: 'S', steps: [{ id: 't', label: 'T', kind: 'pipe' }] }] })), {
    type: 'saga',
    title: 'T',
    stages: [{ id: 's', label: 'S', steps: [{ id: 't', label: 'T', kind: 'pipe' }] }],
  });
  for (const bad of [
    'nope',
    '',
    '[]',
    line({ type: 'log', line: 'x' }, 2),
    line({ type: 'mystery' }),
    line({ type: 'phase', phase: 'sleeping' }),
    line({ type: 'counter', name: 'r', role: 'work', rows: -1 }),
    line({ type: 'counter', name: 'r', role: 'work', rows: 'many' }),
    line({ type: 'counter', name: 'r', role: 'work', rows: 1, total: 'x' }),
    line({ type: 'log', line: 5 }),
    line({ type: 'log', line: 'x', level: 'loud' }),
    line({ type: 'step', stage: 's', step: 't', status: 'maybe' }),
    line({ type: 'saga', title: 'T', stages: [{ id: 's', label: 'S', steps: [{ id: 't', label: 'T', kind: 'rocket' }] }] }),
    line({ type: 'saga', title: 'T', stages: 'x' }),
    'x'.repeat(MAX_RELAY_LINE + 1),
  ]) {
    assert.equal(parseRelayLine(bad), null, bad.slice(0, 60));
  }
});

test('RelayReader: lines split across chunks, a long line dropped whole, bad lines counted', () => {
  const got: RunEvent[] = [];
  const r = new RelayReader((e) => void got.push(e));
  const a = line({ type: 'log', line: 'one' });
  r.push(a.slice(0, 10));
  r.push(`${a.slice(10)}\n${line({ type: 'log', line: 'two' })}\nnot json\n`);
  r.push('y'.repeat(MAX_RELAY_LINE + 10));
  r.push('more of the same line');
  r.push(`\n${line({ type: 'log', line: 'three' })}\n`);
  r.push(line({ type: 'log', line: 'last, no newline' }));
  r.end();
  assert.deepEqual(got.map((e) => (e as { line: string }).line), ['one', 'two', 'three', 'last, no newline']);
  assert.equal(r.dropped, 2);
});

test('runPfMonitored: a child run reports phase, counters and log to the step monitor, and plain output to the log', async () => {
  const r = recorder();
  const m = stepMonitor(r.monitor, 'stage', 'one');
  await runPfMonitored(['plain'], { monitor: m, pf: PF });
  const tagged = r.events.filter((e) => 'step' in e && e.step === 'stage/one');
  assert.equal(tagged.length, r.events.length, 'every event carries the step');
  assert.ok(r.events.some((e) => e.type === 'counter' && e.name === 'rows' && e.rows === 5 && e.total === 10));
  assert.ok(r.events.some((e) => e.type === 'phase' && e.phase === 'running'));
  const logs = r.events.flatMap((e) => (e.type === 'log' ? [e.line] : []));
  assert.ok(logs.includes('hello from the child'));
  assert.ok(logs.includes('plain out') && logs.includes('plain err'));
  assert.ok(logs[0]!.startsWith('$ pf plain'));
});

test('runPfMonitored: the child never asks (answer is no), a failure is CommandFailed with its code', async () => {
  const r = recorder();
  await runPfMonitored(['ask'], { monitor: r.monitor, pf: PF });
  assert.ok(r.events.some((e) => e.type === 'log' && e.line === 'answer false'));
  await assert.rejects(runPfMonitored(['fail'], { monitor: recorder().monitor, pf: PF }), (e: unknown) => e instanceof CommandFailed && e.code === 1);
});

test('runPfMonitored: noise on fd 3 is dropped, the rest still arrives, and the count is reported', async () => {
  const r = recorder();
  await runPfMonitored(['noise'], { monitor: r.monitor, pf: PF });
  const logs = r.events.flatMap((e) => (e.type === 'log' ? [e.line] : []));
  assert.ok(logs.includes('after the noise'), 'the escape sequence is cleaned');
  assert.ok(!logs.some((l) => l.includes('future') || l.length > 5000));
  assert.ok(logs.some((l) => /3 progress lines .* could not be read/.test(l)), logs.join('|'));
});

test('runPfMonitored: a cancel stops the child with SIGTERM and fails with RunCancelled', async () => {
  const r = recorder();
  const running = runPfMonitored(['wait'], { monitor: r.monitor, pf: PF, killAfterMs: 5000 });
  // wait until the child said it is waiting
  for (let n = 0; n < 200 && !r.events.some((e) => e.type === 'log' && e.line === 'waiting'); n++) await new Promise((res) => setTimeout(res, 50));
  assert.ok(r.events.some((e) => e.type === 'log' && e.line === 'waiting'));
  r.abort();
  await assert.rejects(running, (e: unknown) => e instanceof RunCancelled);
  assert.ok(r.events.some((e) => e.type === 'log' && /SIGTERM/.test((e as { line: string }).line)));
  await assert.rejects(runPfMonitored(['ok'], { monitor: r.monitor, pf: PF }), RunCancelled, 'already cancelled: nothing starts');
});

test('runPfMonitored: a missing program is CommandFailed 127, and the log file gets the plain output', async () => {
  await assert.rejects(runPfMonitored(['x'], { monitor: recorder().monitor, pf: ['/no/such/program'] }), (e: unknown) => e instanceof CommandFailed && e.code === 127);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-relay-'));
  const file = path.join(dir, 'step.log');
  await runPfMonitored(['plain'], { monitor: recorder().monitor, pf: PF, logFile: file });
  await new Promise((res) => setTimeout(res, 50));
  assert.match(fs.readFileSync(file, 'utf8'), /plain out\nplain err|plain err\nplain out/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
