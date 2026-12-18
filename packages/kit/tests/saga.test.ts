import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunCancelled, type RunEvent, type RunMonitor } from '../src/run-monitor.js';
import { SagaError, SagaFailed, checkSaga, runSaga, sagaInfo, type SagaSpec, type SagaStep } from '../src/saga.js';

function recorder(answer = true): { monitor: RunMonitor; events: RunEvent[]; asked: string[]; abort(): void; pause(): () => void } {
  const controller = new AbortController();
  const events: RunEvent[] = [];
  const asked: string[] = [];
  let hold: Promise<void> | null = null;
  return {
    events,
    asked,
    abort: () => controller.abort(),
    pause() {
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      return () => {
        hold = null;
        release();
      };
    },
    monitor: {
      screen: false,
      signal: controller.signal,
      emit: (e) => void events.push(e),
      log: (line) => void events.push({ type: 'log', line }),
      gate: () => hold ?? Promise.resolve(),
      ask: async (q) => {
        asked.push(q);
        return answer;
      },
    },
  };
}

const statuses = (events: RunEvent[]): string[] => events.flatMap((e) => (e.type === 'step' ? [`${e.stage}/${e.step} ${e.status}${e.detail ? ` (${e.detail})` : ''}`] : []));

function mk(order: string[], o: { fail?: string; writes?: string[] } = {}): SagaSpec {
  const step = (id: string, kind: SagaStep['kind'] = 'pipe'): SagaStep => ({
    id,
    label: `L-${id}`,
    kind,
    writes: o.writes?.includes(id) ?? false,
    describe: () => [`${id} reads a`],
    async run({ monitor }) {
      order.push(`start ${id}`);
      monitor.log(`working ${id}`);
      await new Promise((r) => setTimeout(r, 5));
      if (o.fail === id) throw new Error(`${id} broke\nsecond line`);
      order.push(`end ${id}`);
    },
  });
  return {
    title: 'deliver',
    stages: [
      { id: 'download', label: 'Download', steps: [step('users'), step('orders')] },
      { id: 'anonymize', limit: 2, steps: [step('anon-users'), step('anon-orders')] },
      { id: 'pack', steps: [step('zip', 'shell')] },
    ],
  };
}

test('checkSaga refuses unsafe or repeated ids, empty stages and a bad limit', () => {
  const ok = (): SagaSpec => ({ title: 't', stages: [{ id: 'a', steps: [{ id: 'x', label: 'x', kind: 'pipe', run: async () => undefined }] }] });
  checkSaga(ok());
  const bad = (f: (s: SagaSpec) => void): void => {
    const s = ok();
    f(s);
    assert.throws(() => checkSaga(s), SagaError);
  };
  bad((s) => void (s.stages[0]!.id = 'a/b'));
  bad((s) => void (s.stages[0]!.steps[0]!.id = 'has space'));
  bad((s) => void s.stages.push({ ...s.stages[0]! }));
  bad((s) => void s.stages[0]!.steps.push({ ...s.stages[0]!.steps[0]! }));
  bad((s) => void (s.stages[0]!.steps = []));
  bad((s) => void (s.stages[0]!.limit = 0));
  bad((s) => void (s.stages[0]!.limit = 1.5));
  bad((s) => void (s.stages = []));
  bad((s) => void (s.title = ' '));
});

test('runSaga runs the stages in order, steps one at a time by default and up to limit at once', async () => {
  const order: string[] = [];
  const r = recorder();
  const report = await runSaga(mk(order), { monitor: r.monitor, yes: true });
  assert.equal(report.ran, true);
  assert.deepEqual(report.stages.map((s) => s.outcome), ['done', 'done', 'done']);
  // stage 1: sequential
  assert.deepEqual(order.slice(0, 4), ['start users', 'end users', 'start orders', 'end orders']);
  // stage 2: limit 2, both start before either ends
  assert.deepEqual(order.slice(4, 6), ['start anon-users', 'start anon-orders']);
  assert.equal(order.at(-1), 'end zip');
  const st = statuses(r.events);
  assert.equal(st.filter((s) => s.endsWith('running')).length, 5);
  assert.equal(st.filter((s) => s.endsWith('done')).length, 5);
  const saga = r.events.find((e) => e.type === 'saga')!;
  assert.deepEqual(saga, { type: 'saga', title: 'deliver', stages: sagaInfo(mk([])) });
  // step events and the steps' own logs are tagged
  assert.ok(r.events.some((e) => e.type === 'log' && e.line === 'working anon-orders' && e.step === 'anonymize/anon-orders'));
  assert.ok(r.events.some((e) => e.type === 'log' && e.line === 'users reads a' && e.step === 'download/users'), 'describe lines belong to their step');
  assert.deepEqual(r.asked, [], 'no step writes: no question');
});

test('runSaga asks once for the whole saga, naming every step that writes; no for an answer stops everything', async () => {
  const order: string[] = [];
  const r = recorder(true);
  await runSaga(mk(order, { writes: ['anon-users', 'zip'] }), { monitor: r.monitor });
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0]!, /"deliver" runs 3 stages \(5 steps\).*anonymize\/anon-users, pack\/zip/);

  const order2: string[] = [];
  const no = recorder(false);
  const report = await runSaga(mk(order2, { writes: ['zip'] }), { monitor: no.monitor });
  assert.equal(report.ran, false);
  assert.deepEqual(order2, []);
  assert.ok(no.events.some((e) => e.type === 'phase' && e.phase === 'cancelled'));
  assert.ok(statuses(no.events).filter((s) => s.includes('not confirmed')).length === 5);

  // --yes and --dry-run never ask
  const y = recorder(false);
  await runSaga(mk([], { writes: ['zip'] }), { monitor: y.monitor, yes: true });
  await runSaga(mk([], { writes: ['zip'] }), { monitor: y.monitor, dryRun: true });
  assert.deepEqual(y.asked, []);
});

test('runSaga passes dryRun to the steps', async () => {
  const seen: boolean[] = [];
  const spec: SagaSpec = { title: 't', stages: [{ id: 'a', steps: [{ id: 'x', label: 'x', kind: 'pipe', run: async ({ dryRun }) => void seen.push(dryRun) }] }] };
  await runSaga(spec, { monitor: recorder().monitor, dryRun: true });
  await runSaga(spec, { monitor: recorder().monitor });
  assert.deepEqual(seen, [true, false]);
});

test('a failed step: no new steps start, running ones finish, later stages are skipped, the error says what was kept', async () => {
  const order: string[] = [];
  const r = recorder();
  const spec = mk(order, { fail: 'anon-users' });
  await assert.rejects(
    runSaga(spec, { monitor: r.monitor, yes: true }),
    (e: unknown) => {
      assert.ok(e instanceof SagaFailed);
      assert.equal(e.stage, 'anonymize');
      assert.equal(e.step, 'anon-users');
      assert.equal(e.resumeFrom, 'anonymize');
      assert.deepEqual(e.kept, ['download']);
      assert.deepEqual(e.skipped, ['pack']);
      assert.match(e.message, /step "L-anon-users" of stage "anonymize" failed: anon-users broke\. Done and kept .*: download\. Not started: pack\./);
      assert.doesNotMatch(e.message, /second line/);
      assert.match(e.hint, /--from anonymize/);
      return true;
    },
  );
  assert.ok(order.includes('end anon-orders'), 'the step that was already running finished');
  assert.ok(!order.includes('start zip'));
  const st = statuses(r.events);
  assert.ok(st.includes('anonymize/anon-users failed (anon-users broke)'));
  assert.ok(st.includes('anonymize/anon-orders done'));
  assert.ok(st.includes('pack/zip skipped (stage anonymize failed)'));
});

test('a failure in a sequential stage skips its remaining steps', async () => {
  const order: string[] = [];
  const r = recorder();
  await assert.rejects(runSaga(mk(order, { fail: 'users' }), { monitor: r.monitor, yes: true }), SagaFailed);
  assert.ok(!order.includes('start orders'));
  assert.ok(statuses(r.events).includes('download/orders skipped (an earlier step failed)'));
});

test('--from and --only choose the stages, and an unknown stage is an error before anything runs', async () => {
  const order: string[] = [];
  const r = recorder();
  const report = await runSaga(mk(order), { monitor: r.monitor, yes: true, from: 'anonymize' });
  assert.deepEqual(report.stages.map((s) => s.outcome), ['skipped', 'done', 'done']);
  assert.ok(!order.some((o) => o.includes('users') && !o.includes('anon')));
  assert.ok(statuses(r.events).includes('download/users skipped (before --from anonymize)'));

  const o2: string[] = [];
  const r2 = recorder();
  const only = await runSaga(mk(o2), { monitor: r2.monitor, yes: true, only: 'pack' });
  assert.deepEqual(only.stages.map((s) => s.outcome), ['skipped', 'skipped', 'done']);
  assert.deepEqual(o2, ['start zip', 'end zip']);

  const o3: string[] = [];
  await assert.rejects(runSaga(mk(o3), { monitor: recorder().monitor, from: 'nope' }), /--from nope: saga "deliver" has no such stage. Stages: download, anonymize, pack/);
  await assert.rejects(runSaga(mk(o3), { monitor: recorder().monitor, only: 'nope' }), SagaError);
  await assert.rejects(runSaga(mk(o3), { monitor: recorder().monitor, from: 'pack', only: 'pack' }), /cannot be used together/);
  assert.deepEqual(o3, []);
});

test('a cancel stops the running steps through their own signal and fails with RunCancelled', async () => {
  const r = recorder();
  let started!: () => void;
  const ready = new Promise<void>((res) => (started = res));
  const order: string[] = [];
  const spec: SagaSpec = {
    title: 't',
    stages: [
      {
        id: 'a',
        steps: [
          {
            id: 'long',
            label: 'long',
            kind: 'pf',
            run: ({ monitor }) =>
              new Promise<void>((_res, rej) => {
                started();
                monitor.signal.addEventListener('abort', () => rej(new RunCancelled()), { once: true });
              }),
          },
        ],
      },
      { id: 'b', steps: [{ id: 'never', label: 'never', kind: 'pipe', run: async () => void order.push('ran') }] },
    ],
  };
  const running = runSaga(spec, { monitor: r.monitor, yes: true });
  await ready;
  r.abort();
  await assert.rejects(running, RunCancelled);
  assert.deepEqual(order, []);
  const st = statuses(r.events);
  assert.ok(st.includes('a/long cancelled') && st.includes('b/never cancelled'));
});

test('gate() is honored between steps: a pause holds the next step back', async () => {
  const r = recorder();
  const order: string[] = [];
  const release = r.pause();
  const spec = mk(order);
  const running = runSaga({ title: 't', stages: [spec.stages[0]!] }, { monitor: r.monitor, yes: true });
  await new Promise((res) => setTimeout(res, 30));
  assert.deepEqual(order, [], 'paused before the first step');
  release();
  await running;
  assert.equal(order.length, 4);
});

test('describe lines are logged before anything runs, even when the saga is declined', async () => {
  const order: string[] = [];
  const r = recorder(false);
  await runSaga(mk(order, { writes: ['zip'] }), { monitor: r.monitor });
  const first = r.events.findIndex((e) => e.type === 'step' && e.status === 'running');
  assert.equal(first, -1);
  assert.ok(r.events.some((e) => e.type === 'log' && e.line === 'zip reads a'));
});
