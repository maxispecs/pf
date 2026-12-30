import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ioRef, type AnyIoAdapter, type IoContext, type Row } from '@pulpfixer/kit/io';
import { memorySink, memorySource } from '../src/adapters/memory.js';
import { IoError } from '../src/errors.js';
import { from } from '../src/flow.js';
import { runPipe, type PipeSpec } from '../src/run.js';
import { capture, ctx, freshAdapters, rows } from './helpers.js';

/** A recording adapter that can read and write and is not harmless. */
function recorder(id = 'rec') {
  const log: string[] = [];
  const state = { openContexts: [] as IoContext[], failOpen: false, failClose: false };
  const adapter: AnyIoAdapter = {
    id,
    label: 'Recorder',
    describe: (c: { name: string }) => `rec ${c.name}`,
    async source(c: { name: string; rows?: Row[] }, io) {
      state.openContexts.push(io);
      log.push(`open source ${c.name}`);
      return {
        batches: () =>
          (async function* () {
            yield c.rows ?? rows(3);
          })(),
        close: async () => void log.push(`close source ${c.name}`),
      };
    },
    async sink(c: { name: string }, io) {
      state.openContexts.push(io);
      if (state.failOpen) throw new Error('cannot open');
      log.push(`open sink ${c.name}`);
      return {
        write: async (b) => void log.push(`write ${c.name} ${b.length}`),
        close: async (ok) => {
          log.push(`close sink ${c.name} ${ok}`);
          if (state.failClose) throw new Error('cannot commit');
        },
      };
    },
  };
  return { adapter, log, state };
}

const copy = (r: ReturnType<typeof recorder>, extra: Partial<PipeSpec> = {}): PipeSpec => ({
  label: 'x copy',
  inputs: { src: ioRef(r.adapter.id, { name: 'in' }) },
  outputs: { dest: ioRef(r.adapter.id, { name: 'out' }) },
  body: async ({ inputs, outputs }) => void (await from(inputs.src!).to(outputs.dest!)),
  ...extra,
});

test('it opens inputs then outputs, runs, closes outputs with ok, then inputs, and counts rows', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  const lines: string[] = [];
  const report = await runPipe(copy(r), { ctx: ctx(), yes: true, say: (l) => lines.push(l) });
  assert.deepEqual(r.log, ['open source in', 'open sink out', 'write out 3', 'close sink out true', 'close source in']);
  assert.deepEqual(report, { read: { src: 3 }, written: { dest: 3 }, ran: true });
  assert.ok(lines.some((l) => l.includes('reads src: rec in')));
  assert.ok(lines.some((l) => l.includes('writes dest: rec out')));
  assert.ok(lines.some((l) => l.includes('wrote dest 3')));
});

test('without --yes and without a terminal it refuses to write and opens nothing', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  const lines: string[] = [];
  const result = await capture(async () => {
    const report = await runPipe(copy(r), { ctx: ctx(), say: (l) => lines.push(l) });
    return report.ran ? 0 : 1;
  });
  assert.equal(result.code, 1);
  assert.deepEqual(r.log, []);
  assert.match(result.stderr, /writes to rec out/);
  assert.match(result.stderr, /--yes/);
  assert.ok(lines.some((l) => l.includes('nothing was run')));
});

test('a dry run never asks, tells the adapters, and still reads', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  const lines: string[] = [];
  const report = await runPipe(copy(r), { ctx: ctx(), dryRun: true, say: (l) => lines.push(l) });
  assert.equal(report.ran, true);
  assert.ok(r.state.openContexts.every((io) => io.dryRun));
  assert.ok(lines.some((l) => l.includes('would write dest: rec out')));
  assert.ok(lines.some((l) => l.includes('would have written dest 3')));
});

test('harmless outputs are not asked about', async () => {
  freshAdapters();
  const out: Row[] = [];
  const report = await runPipe(
    {
      label: 'x',
      inputs: { src: memorySource(rows(2)) },
      outputs: { dest: memorySink(out) },
      body: async ({ inputs, outputs }) => void (await from(inputs.src!).to(outputs.dest!)),
    },
    { ctx: ctx(), say: () => undefined },
  );
  assert.equal(report.ran, true);
  assert.deepEqual(out, rows(2));
});

test('a failing body closes outputs with false, closes inputs, and throws the error', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  const lines: string[] = [];
  await assert.rejects(
    runPipe(
      copy(r, {
        body: async ({ inputs, outputs }) => {
          await from(inputs.src!).to(outputs.dest!);
          throw new Error('boom');
        },
      }),
      { ctx: ctx(), yes: true, say: (l) => lines.push(l) },
    ),
    /boom/,
  );
  assert.deepEqual(r.log, ['open source in', 'open sink out', 'write out 3', 'close sink out false', 'close source in']);
  assert.ok(lines.some((l) => l.includes('discarded dest 3')));
});

test('a failed memory output adds nothing', async () => {
  freshAdapters();
  const out: Row[] = [];
  await assert.rejects(
    runPipe(
      {
        label: 'x',
        inputs: { src: memorySource(rows(2)) },
        outputs: { dest: memorySink(out) },
        body: async ({ inputs, outputs }) => {
          await from(inputs.src!).to(outputs.dest!);
          throw new Error('late failure');
        },
      },
      { ctx: ctx(), say: () => undefined },
    ),
    /late failure/,
  );
  assert.deepEqual(out, []);
});

test('an output that fails to open closes the ones opened before it, with false', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  r.state.failOpen = true;
  await assert.rejects(runPipe(copy(r), { ctx: ctx(), yes: true, say: () => undefined }), /cannot open/);
  assert.deepEqual(r.log, ['open source in', 'close source in']);

  const two = recorder('two');
  freshAdapters(two.adapter);
  let n = 0;
  const original = two.adapter.sink!;
  two.adapter.sink = async (c, io) => {
    if (++n === 2) throw new Error('second sink broke');
    return original(c, io);
  };
  await assert.rejects(
    runPipe(
      { label: 'x', inputs: {}, outputs: { a: ioRef('two', { name: 'a' }), b: ioRef('two', { name: 'b' }) }, body: async () => undefined },
      { ctx: ctx(), yes: true, say: () => undefined },
    ),
    /second sink broke/,
  );
  assert.deepEqual(two.log, ['open sink a', 'close sink a false']);
});

test('when one output cannot commit, the ones after it are told to discard and the error is reported', async () => {
  const r = recorder();
  const second = recorder('second');
  freshAdapters(r.adapter, second.adapter);
  r.state.failClose = true;
  await assert.rejects(
    runPipe(
      {
        label: 'x',
        inputs: {},
        outputs: { a: ioRef('rec', { name: 'a' }), b: ioRef('second', { name: 'b' }) },
        body: async () => undefined,
      },
      { ctx: ctx(), yes: true, say: () => undefined },
    ),
    /closing output "a" failed: cannot commit/,
  );
  assert.deepEqual(second.log, ['open sink b', 'close sink b false']);
});

test('a missing adapter names the plugin to install, and says what is installed', async () => {
  freshAdapters();
  await assert.rejects(
    runPipe({ label: 'x', inputs: { a: ioRef('nope', {}) }, outputs: {}, body: async () => undefined }, { ctx: ctx(), say: () => undefined }),
    (e: unknown) => e instanceof IoError && /no IO adapter "nope".*input "a".*have: memory, stdout/.test(e.message) && e.hint === 'pf plugin install io-nope',
  );
});

test('an adapter that cannot read or write says so', async () => {
  freshAdapters();
  await assert.rejects(
    runPipe({ label: 'x', inputs: { a: ioRef('stdout', {}) }, outputs: {}, body: async () => undefined }, { ctx: ctx(), say: () => undefined }),
    /"stdout" adapter cannot be read from/,
  );
  await assert.rejects(
    runPipe({ label: 'x', inputs: {}, outputs: { a: ioRef('nothing', {}) }, body: async () => undefined }, { ctx: ctx(), say: () => undefined }),
    /no IO adapter "nothing"/,
  );
  const readOnly: AnyIoAdapter = { id: 'ro', label: 'RO', describe: () => 'ro', source: async () => ({ batches: () => (async function* () {})(), close: async () => undefined }) };
  freshAdapters(readOnly);
  await assert.rejects(
    runPipe({ label: 'x', inputs: {}, outputs: { a: ioRef('ro', {}) }, body: async () => undefined }, { ctx: ctx(), say: () => undefined }),
    /"ro" adapter cannot be written to/,
  );
});

test('a bad reference or configuration is explained before anything is opened', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  await assert.rejects(
    runPipe({ label: 'x', inputs: { a: { nope: true } as never }, outputs: {}, body: async () => undefined }, { ctx: ctx(), say: () => undefined }),
    /input "a" is not an IO reference/,
  );
  await assert.rejects(
    runPipe({ label: 'x', inputs: { a: ioRef('rec', null) }, outputs: {}, body: async () => undefined }, { ctx: ctx(), say: () => undefined }),
    /configuration of input "a" \(rec\) is not valid/,
  );
  assert.deepEqual(r.log, []);
});

test('the body cannot close what pf opened', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  await runPipe(
    copy(r, {
      body: async ({ inputs, outputs }) => {
        await from(inputs.src!).to(outputs.dest!);
        await outputs.dest!.close(true);
        await inputs.src!.close();
      },
    }),
    { ctx: ctx(), yes: true, say: () => undefined },
  );
  assert.equal(r.log.filter((l) => l.startsWith('close')).length, 2);
});

// ---- a monitor watching the run ----

import { RunCancelled } from '../src/errors.js';
import type { RunEvent, RunMonitor } from '@pulpfixer/kit/run-monitor';

function fakeMonitor(answers: boolean[] = [true]) {
  const controller = new AbortController();
  const events: RunEvent[] = [];
  const asked: string[] = [];
  const printed: string[] = [];
  let hold: Promise<void> | null = null;
  let release: () => void = () => undefined;
  const monitor: RunMonitor = {
    screen: true,
    signal: controller.signal,
    emit: (e) => void events.push(e),
    log: (line) => void events.push({ type: 'log', line }),
    gate: () => hold ?? Promise.resolve(),
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? false;
    },
    stdout: (text) => void printed.push(text),
  };
  return {
    printed,
    monitor,
    events,
    asked,
    cancel: () => controller.abort(),
    pause: () => {
      hold = new Promise<void>((res) => (release = res));
    },
    resume: () => {
      hold = null;
      release();
    },
    phases: () => events.filter((e): e is Extract<RunEvent, { type: 'phase' }> => e.type === 'phase').map((e) => e.phase),
    lastCounter: (name: string) => [...events].reverse().find((e): e is Extract<RunEvent, { type: 'counter' }> => e.type === 'counter' && e.name === name),
  };
}

/** A source of `batches` batches of 2 rows that says how many there will be and how many bytes it read. */
function sizedAdapter() {
  const written: Row[][] = [];
  const closed: boolean[] = [];
  const adapter: AnyIoAdapter = {
    id: 'sized',
    label: 'Sized',
    describe: () => 'sized thing',
    async source(c: { batches: number }) {
      let n = 0;
      return {
        batches: () =>
          (async function* () {
            for (let i = 0; i < c.batches; i++) {
              n = i + 1;
              yield rows(2);
            }
          })(),
        total: async () => c.batches * 2,
        progress: () => ({ bytes: n * 10, bytesTotal: c.batches * 10 }),
        close: async () => undefined,
      };
    },
    async sink() {
      return { write: async (b) => void written.push(b), close: async (ok) => void closed.push(ok) };
    },
  };
  return { adapter, written, closed };
}

const sizedPipe = (batches: number): PipeSpec => ({
  label: 'x copy',
  inputs: { src: ioRef('sized', { batches }) },
  outputs: { dest: ioRef('sized', {}) },
  body: async ({ inputs, outputs }) => void (await from(inputs.src!).to(outputs.dest!)),
});

test('a monitor is told the phases in order and the counters with totals and bytes', async () => {
  const s = sizedAdapter();
  freshAdapters(s.adapter);
  const m = fakeMonitor();
  const report = await runPipe(sizedPipe(3), { ctx: ctx(), yes: true, monitor: m.monitor });
  assert.deepEqual(report.read, { src: 6 });
  assert.deepEqual(m.phases(), ['checking', 'opening', 'running', 'committing']);
  const read = m.lastCounter('src')!;
  assert.equal(read.rows, 6);
  assert.equal(read.total, 6);
  assert.equal(read.bytes, 30);
  assert.equal(read.bytesTotal, 30);
  assert.equal(m.lastCounter('dest')!.rows, 6);
  assert.ok(m.events.some((e) => e.type === 'log' && e.line.includes('reads src: sized thing')), 'lines go to the monitor, not stderr');
  assert.deepEqual(s.closed, [true]);
});

test('the confirmation is asked through the monitor; declining opens nothing', async () => {
  const s = sizedAdapter();
  freshAdapters(s.adapter);
  const no = fakeMonitor([false]);
  const report = await runPipe(sizedPipe(1), { ctx: ctx(), monitor: no.monitor });
  assert.equal(report.ran, false);
  assert.match(no.asked[0]!, /"x copy" writes to sized thing/);
  assert.deepEqual(no.phases(), ['checking', 'confirming', 'cancelled']);
  assert.deepEqual(s.written, []);

  const yes = fakeMonitor([true]);
  const ran = await runPipe(sizedPipe(1), { ctx: ctx(), monitor: yes.monitor });
  assert.equal(ran.ran, true);
  assert.equal(yes.asked.length, 1);
});

test('a dry run or --yes asks the monitor nothing', async () => {
  const s = sizedAdapter();
  freshAdapters(s.adapter);
  const m = fakeMonitor();
  await runPipe(sizedPipe(1), { ctx: ctx(), dryRun: true, monitor: m.monitor });
  await runPipe(sizedPipe(1), { ctx: ctx(), yes: true, monitor: m.monitor });
  assert.equal(m.asked.length, 0);
});

test('pause holds the run between batches until resumed', async () => {
  const s = sizedAdapter();
  freshAdapters(s.adapter);
  const m = fakeMonitor();
  m.pause();
  let finished = false;
  const run = runPipe(sizedPipe(2), { ctx: ctx(), yes: true, monitor: m.monitor }).then((r) => {
    finished = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(finished, false);
  assert.deepEqual(s.written, []);
  m.resume();
  const report = await run;
  assert.equal(report.written.dest, 4);
});

test('cancel stops at the next batch, rolls the outputs back and throws RunCancelled', async () => {
  const s = sizedAdapter();
  freshAdapters(s.adapter);
  const m = fakeMonitor();
  const body: PipeSpec['body'] = async ({ inputs, outputs }) => {
    let n = 0;
    await from(inputs.src!)
      .tap(() => {
        if (++n === 1) m.cancel();
      })
      .to(outputs.dest!);
  };
  await assert.rejects(
    runPipe({ ...sizedPipe(10), body }, { ctx: ctx(), yes: true, monitor: m.monitor }),
    (e: unknown) => e instanceof RunCancelled,
  );
  assert.deepEqual(s.closed, [false], 'the output was told to discard');
  assert.ok(s.written.length < 10);
});

test('a cancelled run into a memory sink adds nothing', async () => {
  freshAdapters();
  const m = fakeMonitor();
  m.cancel();
  const sink: Row[] = [];
  const spec: PipeSpec = {
    label: 'mem',
    inputs: { src: memorySource(rows(5)) },
    outputs: { dest: memorySink(sink) },
    body: async ({ inputs, outputs }) => void (await from(inputs.src!).to(outputs.dest!)),
  };
  await assert.rejects(runPipe(spec, { ctx: ctx(), yes: true, monitor: m.monitor }), RunCancelled);
  assert.deepEqual(sink, []);
});

test('without a monitor nothing changes: no counters, lines to say', async () => {
  const s = sizedAdapter();
  freshAdapters(s.adapter);
  const lines: string[] = [];
  await runPipe(sizedPipe(1), { ctx: ctx(), yes: true, say: (l) => lines.push(l) });
  assert.ok(lines.some((l) => l.includes('wrote dest 2')));
});

test('the io context carries the monitor signal', async () => {
  const r = recorder();
  freshAdapters(r.adapter);
  const m = fakeMonitor();
  await runPipe(copy(r), { ctx: ctx(), yes: true, monitor: m.monitor });
  assert.equal(r.state.openContexts[0]!.signal, m.monitor.signal);
});

test('rows a stdout sink prints go to the monitor (the view holds them), not to the screen', async () => {
  freshAdapters();
  const m = fakeMonitor();
  const orig = process.stdout.write.bind(process.stdout);
  let leaked = '';
  process.stdout.write = ((s: string) => ((leaked += String(s)), true)) as never;
  try {
    await runPipe(
      {
        label: 'x show',
        inputs: { src: memorySource(rows(2)) },
        outputs: { out: ioRef('stdout', { format: 'ndjson' }) },
        body: async ({ inputs, outputs }) => void (await from(inputs.src!).to(outputs.out!)),
      },
      { ctx: ctx(), yes: true, monitor: m.monitor },
    );
  } finally {
    process.stdout.write = orig;
  }
  assert.ok(!leaked.includes('"id"'), 'nothing printed to the screen');
  assert.equal(m.printed.join('').trim().split('\n').length, 2);
});
