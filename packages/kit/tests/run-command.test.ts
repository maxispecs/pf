import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shellCmd } from '../src/exec.js';
import { CommandFailed, LineSplitter, runCmdMonitored } from '../src/run-command.js';
import { RunCancelled, type RunEvent, type RunMonitor } from '../src/run-monitor.js';

function monitor() {
  const controller = new AbortController();
  const events: RunEvent[] = [];
  const m: RunMonitor = {
    screen: true,
    signal: controller.signal,
    emit: (e) => void events.push(e),
    log: (line, level) => void events.push({ type: 'log', line, ...(level ? { level } : {}) }),
    gate: () => Promise.resolve(),
    ask: async () => true,
  };
  return { m, events, cancel: () => controller.abort(), lines: () => events.filter((e) => e.type === 'log').map((e) => (e as { line: string }).line) };
}

test('LineSplitter joins lines across chunks, strips \\r and keeps the unfinished tail', () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('one\ntw'), ['one']);
  assert.deepEqual(s.push('o\r\nthree'), ['two']);
  assert.deepEqual(s.end(), ['three']);
  assert.deepEqual(s.end(), []);
  // a multi-byte character cut between chunks is not broken
  const b = Buffer.from('é\n');
  const u = new LineSplitter();
  assert.deepEqual(u.push(b.subarray(0, 1)), []);
  assert.deepEqual(u.push(b.subarray(1)), ['é']);
});

test('output goes to the log line by line (stdout and stderr), with a count, and success resolves', async () => {
  const t = monitor();
  await runCmdMonitored(shellCmd('echo one; echo two 1>&2; printf last'), { monitor: t.m });
  const lines = t.lines();
  assert.match(lines[0]!, /^\$ echo one/);
  assert.deepEqual(lines.slice(1).sort(), ['last', 'one', 'two']);
  const counter = [...t.events].reverse().find((e) => e.type === 'counter')!;
  assert.equal(counter.type === 'counter' && counter.rows, 3);
});

test('a non-zero exit is CommandFailed with its code; a missing command is 127', async () => {
  const t = monitor();
  await assert.rejects(runCmdMonitored(shellCmd('echo bye; exit 7'), { monitor: t.m }), (e: unknown) => e instanceof CommandFailed && e.code === 7);
  assert.ok(t.lines().includes('bye'));
  await assert.rejects(runCmdMonitored({ argv: ['pf-no-such-command-xyz'] }, { monitor: monitor().m }), (e: unknown) => e instanceof CommandFailed && e.code === 127);
});

test('standard input is closed: a command that reads gets end of file instead of hanging', async () => {
  const t = monitor();
  await runCmdMonitored(shellCmd('read x; echo "got:$x"'), { monitor: t.m });
  assert.ok(t.lines().includes('got:'));
});

test('cancel stops the command and its children and fails with RunCancelled', async () => {
  const t = monitor();
  const started = Date.now();
  const pending = runCmdMonitored(shellCmd('echo started; sleep 30; echo never'), { monitor: t.m, killAfterMs: 500 });
  await new Promise((r) => setTimeout(r, 200));
  t.cancel();
  await assert.rejects(pending, (e: unknown) => e instanceof RunCancelled);
  assert.ok(Date.now() - started < 5000, 'it did not wait for the sleep');
  assert.ok(!t.lines().includes('never'));
  assert.ok(t.lines().some((l) => /stopping/.test(l)));
});

test('a command that ignores SIGTERM is killed after the grace period', async () => {
  const t = monitor();
  const pending = runCmdMonitored(shellCmd("trap '' TERM; echo up; sleep 30"), { monitor: t.m, killAfterMs: 300 });
  await new Promise((r) => setTimeout(r, 200));
  t.cancel();
  await assert.rejects(pending, RunCancelled);
  assert.ok(t.lines().some((l) => /SIGKILL/.test(l)));
});

test('a run that was already cancelled never starts', async () => {
  const t = monitor();
  t.cancel();
  await assert.rejects(runCmdMonitored(shellCmd('echo no'), { monitor: t.m }), RunCancelled);
  assert.deepEqual(t.lines(), []);
});
