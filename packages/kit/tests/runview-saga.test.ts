import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { RunCancelled, type RunEvent, type SagaStageInfo } from '../src/run-monitor.js';
import { runSaga, SagaFailed, type SagaSpec } from '../src/saga.js';
import { palette, stripAnsi } from '../src/ui/palette.js';
import { parseInput } from '../src/ui/screen.js';
import {
  actionForInput,
  applyEvent,
  availableButtons,
  currentStage,
  focusedStep,
  labelOf,
  logText,
  moveFocus,
  newModel,
  renderRun,
  resetModel,
  resumeStage,
  runInView,
  scrollLog,
  stageState,
  visibleLog,
  type RunModel,
} from '../src/ui/runview.js';

const plain = palette({ isTTY: false } as NodeJS.WriteStream);
const NOW = 1_000_000;

const STAGES: SagaStageInfo[] = [
  { id: 'download', label: 'Download', steps: [{ id: 'users', label: 'users', kind: 'pipe' }, { id: 'orders', label: 'orders', kind: 'pipe' }] },
  { id: 'anonymize', label: 'Anonymize', steps: [{ id: 'anon-users', label: 'anon users', kind: 'pipe' }, { id: 'anon-orders', label: 'anon orders', kind: 'pf' }] },
  { id: 'pack', label: 'Pack', steps: [{ id: 'zip', label: 'zip it', kind: 'shell' }] },
];

function sagaModel(): RunModel {
  const m = newModel({ title: 'deliver' }, NOW);
  applyEvent(m, { type: 'saga', title: 'deliver', stages: STAGES }, NOW);
  return m;
}
const step = (m: RunModel, stage: string, id: string, status: Extract<RunEvent, { type: 'step' }>['status'], at = NOW, detail?: string): void =>
  applyEvent(m, { type: 'step', stage, step: id, status, ...(detail ? { detail } : {}) }, at);

/** Download done, anonymize running with two steps that have bars. */
function midway(): RunModel {
  const m = sagaModel();
  applyEvent(m, { type: 'phase', phase: 'running' }, NOW);
  for (const id of ['users', 'orders']) {
    step(m, 'download', id, 'running', NOW + 1000);
    applyEvent(m, { type: 'counter', name: id, role: 'input', rows: 50, total: 50, step: `download/${id}` }, NOW + 1500);
    step(m, 'download', id, 'done', NOW + 3000);
  }
  step(m, 'anonymize', 'anon-users', 'running', NOW + 3100);
  step(m, 'anonymize', 'anon-orders', 'running', NOW + 3100);
  applyEvent(m, { type: 'counter', name: 'users', role: 'input', rows: 20, total: 100, step: 'anonymize/anon-users' }, NOW + 4000);
  applyEvent(m, { type: 'counter', name: 'users_anon', role: 'output', rows: 20, step: 'anonymize/anon-users' }, NOW + 4000);
  applyEvent(m, { type: 'log', line: 'masking users', step: 'anonymize/anon-users' }, NOW + 4000);
  applyEvent(m, { type: 'log', line: 'masking orders', step: 'anonymize/anon-orders' }, NOW + 4000);
  return m;
}

const text = (m: RunModel, size = { cols: 100, rows: 30 }, now = NOW + 5000): string[] => renderRun(m, size, { now, c: plain }).lines.map(stripAnsi);

test('a saga event makes stages with waiting steps; step events move them and log the stage and the result', () => {
  const m = sagaModel();
  assert.deepEqual(m.saga!.stages.map((s) => [s.id, s.steps.map((x) => x.status)]), [['download', ['waiting', 'waiting']], ['anonymize', ['waiting', 'waiting']], ['pack', ['waiting']]]);
  step(m, 'download', 'users', 'running', NOW + 1000);
  step(m, 'download', 'orders', 'running', NOW + 1000);
  step(m, 'download', 'users', 'done', NOW + 4100);
  step(m, 'download', 'orders', 'failed', NOW + 2000, 'no table');
  step(m, 'nope', 'x', 'running');
  const users = m.saga!.stages[0]!.steps[0]!;
  assert.equal(users.status, 'done');
  assert.equal(users.endedAt! - users.startedAt!, 3100);
  assert.deepEqual(m.log.map((l) => l.text), ['== stage 1/3 Download', '-- users done 0:03', '-- orders failed 0:01: no table'], 'the stage opens once, and each end is a line');
  assert.equal(m.log[2]!.level, 'error');
  assert.equal(m.log[1]!.step, 'download/users');
  assert.equal(stageState(m.saga!.stages[0]!), 'failed');
});

test("a step's own events stay on the step: its phase never ends the run, its counters are its own", () => {
  const m = midway();
  applyEvent(m, { type: 'phase', phase: 'done', step: 'anonymize/anon-users' }, NOW + 6000);
  assert.equal(m.phase, 'running');
  assert.equal(m.endedAt, null);
  assert.equal(m.saga!.stages[1]!.steps[0]!.phase, 'done');
  assert.equal(m.counters.length, 0);
  assert.equal(m.saga!.stages[1]!.steps[0]!.counters.length, 2);
  applyEvent(m, { type: 'counter', name: 'users', role: 'input', rows: 60, total: 100, step: 'anonymize/anon-users' }, NOW + 6000);
  assert.equal(m.saga!.stages[1]!.steps[0]!.counters[0]!.rows, 60);
  applyEvent(m, { type: 'note', text: 'halfway', step: 'anonymize/anon-orders' }, NOW + 6000);
  assert.equal(m.note, 'anon orders: halfway');
  // tagged logs keep their step; a tag with no such step is an ordinary line
  applyEvent(m, { type: 'log', line: 'stray', step: 'ghost/step' }, NOW + 6000);
  assert.equal(m.log.at(-1)!.step, undefined);
  assert.equal(m.log.find((l) => l.text === 'masking users')!.step, 'anonymize/anon-users');
});

test('the current stage is the running one, else the failed one, else the next waiting, else the last', () => {
  const m = sagaModel();
  assert.equal(currentStage(m.saga!).stage.id, 'download');
  const mid = midway();
  assert.equal(currentStage(mid.saga!).stage.id, 'anonymize');
  step(mid, 'anonymize', 'anon-users', 'done', NOW + 5000);
  step(mid, 'anonymize', 'anon-orders', 'failed', NOW + 5000, 'boom');
  assert.equal(currentStage(mid.saga!).stage.id, 'anonymize');
  step(mid, 'pack', 'zip', 'skipped', NOW + 5000);
  const done = sagaModel();
  for (const st of STAGES) for (const sp of st.steps) step(done, st.id, sp.id, 'done');
  assert.equal(currentStage(done.saga!).stage.id, 'pack');
  const between = sagaModel();
  for (const sp of ['users', 'orders']) step(between, 'download', sp, 'done');
  assert.equal(currentStage(between.saga!).stage.id, 'anonymize', 'between stages the next one is current');
});

test('renderRun with a saga: the stage in the header, a line per stage, the current stage open with the running steps bars', () => {
  const lines = text(midway());
  const all = lines.join('\n');
  assert.match(lines[1]!, /running\s+stage 2 of 3: Anonymize/);
  assert.match(all, /✔ 1 Download\s+done\s+2 steps/);
  assert.match(all, /● 2 Anonymize\s+0\/2 steps/);
  assert.match(all, /○ 3 Pack\s+waiting/);
  assert.match(all, /● anon users\s+running/);
  assert.match(all, /● anon orders\s+running/);
  assert.match(all, /reads\s+users\s+[█░]+\s+20%\s+20 \/ 100 rows/, 'the bar of the running step');
  assert.match(all, /writes\s+users_anon/);
  assert.ok(lines.length === 30, 'every line is one row');
  // the log line shows where it came from
  assert.match(all, /Anonymize › anon users masking users/);
  assert.match(all, /Anonymize › anon orders masking orders/);
  // the last row still holds the buttons
  assert.match(lines.at(-1)!, /Cancel.*Log: split.*Steps: all/);
});

test('renderRun squeezes the saga when there is little room: bars go first, then the other stages', () => {
  const m = midway();
  for (const rows of [30, 20, 15, 12, 10, 9]) {
    const lines = text(m, { cols: 90, rows });
    assert.equal(lines.length, rows, `rows ${rows}`);
    assert.match(lines.at(-1)!, /Cancel/);
  }
  const tight = text(m, { cols: 90, rows: 14 }).join('\n');
  assert.doesNotMatch(tight, /█|░/, 'no bars when only a few rows are free');
  assert.match(tight, /anon users\s+running\s+\d:\d\d\s+reads users 20/, 'a step keeps its counts on its line');
  const tiny = text(m, { cols: 90, rows: 11 }).join('\n');
  assert.match(tiny, /Anonymize/);
  assert.doesNotMatch(tiny, /Pack\s+waiting/, 'only the current stage when it is that tight');
});

test('renderRun: no saga draws what it always drew, and log mode full keeps one saga line', () => {
  const m = newModel({ title: 'copy' }, NOW);
  applyEvent(m, { type: 'counter', name: 'orders', role: 'input', rows: 40, total: 100 }, NOW);
  assert.doesNotMatch(text(m).join('\n'), /stage \d of/);
  const s = midway();
  s.logMode = 'full';
  const lines = text(s);
  assert.match(lines.join('\n'), /deliver: Anonymize · anon users, anon orders/);
  assert.equal(lines.length, 30);
});

test('the log can show every step or the focused one; the arrow keys pick the step', () => {
  const m = midway();
  assert.equal(focusedStep(m), 'anonymize/anon-users', 'the first running step');
  assert.equal(visibleLog(m).length, m.log.length);
  m.saga!.filter = 'step';
  assert.deepEqual(visibleLog(m).map((l) => l.text), ['masking users']);
  moveFocus(m, 1);
  assert.equal(focusedStep(m), 'anonymize/anon-orders');
  assert.deepEqual(visibleLog(m).map((l) => l.text), ['masking orders']);
  moveFocus(m, 99);
  assert.equal(focusedStep(m), 'pack/zip');
  moveFocus(m, -99);
  assert.equal(focusedStep(m), 'download/users');
  assert.deepEqual(visibleLog(m).map((l) => l.text), ['-- users done 0:02']);
  // an error of the run is never hidden by the filter
  applyEvent(m, { type: 'log', line: 'the run failed', level: 'error' }, NOW);
  assert.ok(visibleLog(m).some((l) => l.text === 'the run failed'));
  const lines = text(m);
  assert.match(lines.join('\n'), /── log of users · 2 lines/);
  assert.doesNotMatch(lines.join('\n'), /›/, 'no prefix when one step is shown');
  assert.match(lines.at(-1)!, /Steps: users/);
  // scrolling counts the filtered lines
  scrollLog(m, 99, 5);
  assert.equal(m.logScroll, 0);
});

const keys = (t: string) => parseInput(t).events[0]!;

test('keys: t switches the step filter, left and right pick a step; without a saga they do nothing', () => {
  const m = midway();
  const act = (k: string) => actionForInput(m, keys(k), [], 10);
  assert.deepEqual(act('t'), { type: 'button', id: 'steps' });
  assert.deepEqual(act('\x1b[C'), { type: 'focus', by: 1 });
  assert.deepEqual(act('\x1b[D'), { type: 'focus', by: -1 });
  const plainRun = newModel({ title: 'x' }, NOW);
  assert.equal(actionForInput(plainRun, keys('t'), [], 10), null);
  assert.equal(actionForInput(plainRun, keys('\x1b[C'), [], 10), null);
  assert.ok(!availableButtons(plainRun).includes('steps'));
  assert.ok(availableButtons(m).includes('steps'));
});

test('after a failure or a cancel the view offers Resume from the stage that stopped', () => {
  const m = midway();
  step(m, 'anonymize', 'anon-users', 'done', NOW + 5000);
  step(m, 'anonymize', 'anon-orders', 'failed', NOW + 5000, 'boom');
  step(m, 'pack', 'zip', 'skipped', NOW + 5000, 'stage anonymize failed');
  assert.equal(resumeStage(m), null, 'not while it is still running');
  assert.ok(!availableButtons(m).includes('from'));
  applyEvent(m, { type: 'phase', phase: 'failed' }, NOW + 6000);
  assert.equal(resumeStage(m)!.id, 'anonymize');
  assert.deepEqual(availableButtons(m), ['from', 'again', 'dry', 'log', 'steps', 'save', 'quit']);
  assert.equal(labelOf('from', m), '[ Resume from Anonymize ]');
  assert.deepEqual(actionForInput(m, keys('u'), [], 10), { type: 'button', id: 'from' });
  assert.match(text(m).at(-1)!, /u resume · r again/);
  const ok = sagaModel();
  for (const st of STAGES) for (const sp of st.steps) step(ok, st.id, sp.id, 'done');
  applyEvent(ok, { type: 'phase', phase: 'done' }, NOW);
  assert.equal(resumeStage(ok), null, 'a finished saga has nothing to resume');
  const cancelled = midway();
  step(cancelled, 'anonymize', 'anon-users', 'cancelled');
  applyEvent(cancelled, { type: 'phase', phase: 'cancelled' }, NOW);
  assert.equal(resumeStage(cancelled)!.id, 'anonymize');
  const noRerun = newModel({ title: 'x', canRerun: false }, NOW);
  applyEvent(noRerun, { type: 'saga', title: 'x', stages: STAGES }, NOW);
  step(noRerun, 'download', 'users', 'failed');
  applyEvent(noRerun, { type: 'phase', phase: 'failed' }, NOW);
  assert.ok(!availableButtons(noRerun).includes('from'));
});

test('the saved log keeps the stage markers and the step prefixes; a new run forgets the saga but keeps the log', () => {
  const m = midway();
  const saved = logText(m, true);
  assert.ok(saved.includes('== stage 1/3 Download'));
  assert.ok(saved.includes('[Anonymize › anon users] masking users'));
  assert.ok(saved.includes('-- users done 0:02'), 'a marker line that is already tagged is not prefixed twice');
  resetModel(m, false, NOW + 9000, '--- resuming from Anonymize ---');
  assert.equal(m.saga, null);
  assert.equal(m.log.at(-1)!.text, '--- resuming from Anonymize ---');
});

// ---- the live view ----

function fakeTerminal() {
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, setEncoding() {}, resume() {}, pause() {} });
  const frames: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 100, rows: 30, write: (s: string) => frames.push(s) });
  return { stdin, stdout, frames, type: (s: string) => stdin.emit('data', s) };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const screenText = (frames: string[]) => stripAnsi(frames.filter((f) => f.startsWith('\x1b[H')).at(-1) ?? '');

function spec(fail: { value: boolean }, ran: string[]): SagaSpec {
  const mkStep = (id: string, failing = false) => ({
    id,
    label: id,
    kind: 'pipe' as const,
    async run({ monitor }: { monitor: import('../src/run-monitor.js').RunMonitor }) {
      ran.push(id);
      monitor.emit({ type: 'counter', name: 'rows', role: 'work', rows: 3, total: 6 });
      monitor.log(`ran ${id}`);
      if (failing && fail.value) throw new Error('disk full');
    },
  });
  return { title: 'deliver', stages: [{ id: 'one', label: 'One', steps: [mkStep('a')] }, { id: 'two', label: 'Two', steps: [mkStep('b', true)] }, { id: 'three', label: 'Three', steps: [mkStep('c')] }] };
}

test('view: a saga draws in the view, a failure offers Resume, and Resume restarts at the failed stage', async () => {
  const t = fakeTerminal();
  const ran: string[] = [];
  const fail = { value: true };
  const froms: (string | undefined)[] = [];
  const done = runInView({
    title: 'deliver',
    terminal: t as never,
    start: async ({ monitor, dryRun, resumeFrom }) => {
      froms.push(resumeFrom);
      await runSaga(spec(fail, ran), { monitor, dryRun, yes: true, ...(resumeFrom ? { from: resumeFrom } : {}) });
    },
  });
  await tick(250);
  const first = screenText(t.frames);
  assert.match(first, /failed\s+stage 2 of 3: Two/);
  assert.match(first, /✔ 1 One/);
  assert.match(first, /✖ 2 Two/);
  assert.match(first, /One › a ran a/);
  assert.match(first, /\[ Resume from Two \]/);
  assert.deepEqual(ran, ['a', 'b']);

  fail.value = false;
  t.type('u');
  await tick(250);
  assert.deepEqual(ran, ['a', 'b', 'b', 'c'], 'stage one is not run again');
  assert.deepEqual(froms, [undefined, 'two']);
  const second = screenText(t.frames);
  assert.match(second, /done/);
  assert.doesNotMatch(second, /Resume from/);
  t.type('q');
  const r = await done;
  assert.equal(r.ok, true);
});

test('view: t shows one step\'s log, a cancel mid-saga is cancelled and offers Resume', async () => {
  const t = fakeTerminal();
  const done = runInView({
    title: 'deliver',
    terminal: t as never,
    start: async ({ monitor }) => {
      await runSaga(
        {
          title: 'deliver',
          stages: [
            { id: 'one', steps: [{ id: 'long', label: 'long', kind: 'pf', run: ({ monitor: m }) => new Promise<void>((_res, rej) => m.signal.addEventListener('abort', () => rej(new RunCancelled()), { once: true })) }] },
            { id: 'two', steps: [{ id: 'never', label: 'never', kind: 'pipe', run: async () => undefined }] },
          ],
        },
        { monitor, yes: true },
      );
    },
  });
  await tick(100);
  assert.match(screenText(t.frames), /stage 1 of 2: one/);
  t.type('t');
  await tick(150);
  assert.match(screenText(t.frames), /── log of long/);
  t.type('c');
  await tick(200);
  const text = screenText(t.frames);
  assert.match(text, /cancelled/);
  assert.match(text, /\[ Resume from one \]/);
  t.type('q');
  const r = await done;
  assert.equal(r.cancelled, true);
});

test('view: SagaFailed from runSaga carries what the view needs', async () => {
  const t = fakeTerminal();
  const done = runInView({
    title: 'deliver',
    terminal: t as never,
    start: async ({ monitor }) => {
      await runSaga(spec({ value: true }, []), { monitor, yes: true });
    },
  });
  await tick(250);
  t.type('q');
  const r = await done;
  assert.ok(r.error instanceof SagaFailed);
  assert.equal(r.error.resumeFrom, 'two');
  assert.match(screenText(t.frames), /Done and kept/);
});
