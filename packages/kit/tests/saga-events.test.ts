import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainMonitor, splitStepKey, stepKey, stepMonitor, type RunEvent, type RunMonitor, type SagaStageInfo } from '../src/run-monitor.js';

const STAGES: SagaStageInfo[] = [
  { id: 'download', label: 'Download', steps: [{ id: 'users', label: 'users', kind: 'pipe' }] },
  {
    id: 'anonymize',
    label: 'Anonymize',
    steps: [
      { id: 'users', label: 'anon users', kind: 'pipe' },
      { id: 'orders', label: 'anon orders', kind: 'pipe' },
    ],
  },
];

/** A parent monitor that records what it is sent. */
function recorder(): { monitor: RunMonitor; events: RunEvent[]; abort(): void; asked: string[] } {
  const controller = new AbortController();
  const events: RunEvent[] = [];
  const asked: string[] = [];
  const monitor: RunMonitor = {
    screen: true,
    signal: controller.signal,
    emit: (e) => void events.push(e),
    log: (line) => void events.push({ type: 'log', line }),
    gate: async () => undefined,
    ask: async (q) => {
      asked.push(q);
      return true;
    },
    stdout: () => undefined,
  };
  return { monitor, events, abort: () => controller.abort(), asked };
}

test('stepKey and splitStepKey', () => {
  assert.equal(stepKey('a', 'b'), 'a/b');
  assert.deepEqual(splitStepKey('a/b'), ['a', 'b']);
  assert.equal(splitStepKey('ab'), null);
  assert.equal(splitStepKey('/b'), null);
  assert.equal(splitStepKey('a/'), null);
  assert.equal(splitStepKey(undefined), null);
});

test('stepMonitor tags every event with stage/step and keeps phase as the step\'s own', () => {
  const r = recorder();
  const m = stepMonitor(r.monitor, 'pack', 'zip');
  m.emit({ type: 'phase', phase: 'running' });
  m.emit({ type: 'counter', name: 'rows', role: 'work', rows: 3 });
  m.log('hello', 'warn');
  m.emit({ type: 'note', text: 'n' });
  assert.deepEqual(r.events, [
    { type: 'phase', phase: 'running', step: 'pack/zip' },
    { type: 'counter', name: 'rows', role: 'work', rows: 3, step: 'pack/zip' },
    { type: 'log', line: 'hello', level: 'warn', step: 'pack/zip' },
    { type: 'note', text: 'n', step: 'pack/zip' },
  ]);
  assert.equal(m.screen, true);
});

test('stepMonitor flattens a saga inside a step to notes', () => {
  const r = recorder();
  const m = stepMonitor(r.monitor, 'pack', 'zip');
  m.emit({ type: 'saga', title: 'inner', stages: STAGES });
  m.emit({ type: 'step', stage: 'download', step: 'users', status: 'failed', detail: 'boom' });
  assert.deepEqual(r.events, [
    { type: 'note', text: 'inner: Download > Anonymize', step: 'pack/zip' },
    { type: 'note', text: 'download/users failed: boom', step: 'pack/zip' },
  ]);
});

test('stepMonitor: its own signal follows the parent, and cancel stops only this step', async () => {
  const r = recorder();
  const a = stepMonitor(r.monitor, 's', 'a');
  const b = stepMonitor(r.monitor, 's', 'b');
  a.cancel();
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
  assert.equal(r.monitor.signal.aborted, false);
  r.abort();
  assert.equal(b.signal.aborted, true);
  const late = stepMonitor(r.monitor, 's', 'c');
  assert.equal(late.signal.aborted, true, 'a step started after a cancel is cancelled at once');
  // gate and ask go to the parent
  assert.equal(await b.ask('really?'), true);
  assert.deepEqual(r.asked, ['really?']);
  b.dispose();
});

test('stepMonitor without a parent stdout has none', () => {
  const parent: RunMonitor = { ...recorder().monitor };
  delete (parent as { stdout?: unknown }).stdout;
  assert.equal(stepMonitor(parent, 's', 'a').stdout, undefined);
});

test('plainMonitor prints a stage line, step results with the time, and prefixes logs of a stage with several steps', () => {
  const lines: string[] = [];
  let t = 1000;
  const m = plainMonitor((l) => void lines.push(l), () => t);
  m.emit({ type: 'saga', title: 'deliver', stages: STAGES });
  m.emit({ type: 'step', stage: 'download', step: 'users', status: 'waiting' });
  m.emit({ type: 'step', stage: 'download', step: 'users', status: 'running' });
  m.emit({ type: 'log', line: 'fetching', step: 'download/users' });
  t += 3100;
  m.emit({ type: 'step', stage: 'download', step: 'users', status: 'done' });
  m.emit({ type: 'step', stage: 'anonymize', step: 'users', status: 'running' });
  m.emit({ type: 'step', stage: 'anonymize', step: 'orders', status: 'running' });
  m.emit({ type: 'log', line: 'masked 5', step: 'anonymize/users' });
  m.log('plain line');
  t += 500;
  m.emit({ type: 'step', stage: 'anonymize', step: 'orders', status: 'failed', detail: 'no table' });
  m.emit({ type: 'step', stage: 'anonymize', step: 'users', status: 'cancelled' });
  assert.deepEqual(lines, [
    '== stage 1/2 Download',
    'fetching',
    '-- users done 3.1s',
    '== stage 2/2 Anonymize',
    '[users] masked 5',
    'plain line',
    '-- anon orders failed 0.5s: no table',
    '-- anon users cancelled 0.5s',
  ]);
});

test('plainMonitor is unchanged without a saga', () => {
  const lines: string[] = [];
  const m = plainMonitor((l) => void lines.push(l));
  m.emit({ type: 'phase', phase: 'running' });
  m.emit({ type: 'counter', name: 'x', role: 'work', rows: 1 });
  m.emit({ type: 'log', line: 'one' });
  m.log('two');
  assert.deepEqual(lines, ['one', 'two']);
});
