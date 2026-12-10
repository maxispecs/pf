import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actionForInput,
  applyEvent,
  availableButtons,
  bar,
  cleanLogLine,
  elapsedMs,
  fmtBytes,
  fmtCount,
  fmtDuration,
  fractionOf,
  labelOf,
  MAX_LOG_LINES,
  newModel,
  renderRun,
  resetModel,
  scrollLog,
} from '../src/ui/runview.js';
import { palette, stripAnsi } from '../src/ui/palette.js';
import { parseInput } from '../src/ui/screen.js';
import { plainMonitor, runLogName, runSession, saveRunLog, RunCancelled, sessionExit } from '../src/run-monitor.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const plain = palette({ isTTY: false } as NodeJS.WriteStream);
const NOW = 1_000_000;

const model = () => newModel({ title: 'billing monthly' }, NOW);

test('formatting helpers', () => {
  assert.equal(fmtCount(1234567), '1,234,567');
  assert.equal(fmtDuration(65_000), '1:05');
  assert.equal(fmtDuration(3_725_000), '1:02:05');
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(1536), '1.5 KB');
  assert.equal(fmtBytes(5 * 1024 * 1024 * 1024), '5.0 GB');
});

test('the model folds events: counters replace by name, logs append, phases end the clock', () => {
  const m = model();
  applyEvent(m, { type: 'counter', name: 'orders', role: 'input', rows: 10, total: 100 }, NOW + 1000);
  applyEvent(m, { type: 'counter', name: 'orders', role: 'input', rows: 40, total: 100 }, NOW + 2000);
  applyEvent(m, { type: 'counter', name: 'report', role: 'output', rows: 40 }, NOW + 2000);
  applyEvent(m, { type: 'log', line: 'hello', level: 'dim' }, NOW);
  applyEvent(m, { type: 'phase', phase: 'running' }, NOW);
  assert.equal(m.counters.length, 2);
  assert.equal(m.counters[0]!.rows, 40);
  assert.equal(fractionOf(m.counters[0]!), 0.4);
  assert.equal(fractionOf(m.counters[1]!), null);
  assert.equal(m.log.length, 1);
  assert.equal(m.endedAt, null);
  applyEvent(m, { type: 'phase', phase: 'done' }, NOW + 5000);
  assert.equal(m.endedAt, NOW + 5000);
  assert.equal(elapsedMs(m, NOW + 99_000), 5000);
});

test('bytes give a fraction when rows have no total', () => {
  const m = model();
  applyEvent(m, { type: 'counter', name: 'file', role: 'input', rows: 5, bytes: 50, bytesTotal: 200 }, NOW);
  assert.equal(fractionOf(m.counters[0]!), 0.25);
});

test('time spent paused does not count', () => {
  const m = model();
  m.pausedAt = NOW + 2000;
  assert.equal(elapsedMs(m, NOW + 5000), 2000);
  m.pausedMs = 3000;
  m.pausedAt = null;
  assert.equal(elapsedMs(m, NOW + 10_000), 7000);
});

test('the log is capped and a scrolled view stays put while lines arrive', () => {
  const m = model();
  for (let i = 0; i < MAX_LOG_LINES + 10; i++) applyEvent(m, { type: 'log', line: `l${i}` }, NOW);
  assert.equal(m.log.length, MAX_LOG_LINES);
  assert.equal(m.log[0]!.text, 'l10');
  scrollLog(m, 20, 10);
  assert.equal(m.logScroll, 20);
  applyEvent(m, { type: 'log', line: 'new' }, NOW);
  assert.equal(m.logScroll, 21);
  scrollLog(m, -100, 10);
  assert.equal(m.logScroll, 0);
  scrollLog(m, 1e9, 10);
  assert.equal(m.logScroll, m.log.length - 10);
});

test('cleanLogLine keeps colors and drops every other escape and control character', () => {
  assert.equal(cleanLogLine('\x1b[31mred\x1b[0m'), '\x1b[31mred\x1b[0m');
  assert.equal(cleanLogLine('a\x1b[2Jb\x1b[1;1Hc'), 'abc');
  assert.equal(cleanLogLine('\x1b]0;title\x07text'), 'text');
  assert.equal(cleanLogLine('10%\r50%\r100%'), '100%');
  assert.equal(cleanLogLine('a\x07b\x00c'), 'abc');
  assert.equal(cleanLogLine('x\ty'), 'x    y');
  assert.ok(cleanLogLine('z'.repeat(5000)).length < 2100);
});

test('bar: known fraction, moving block, solid when done', () => {
  assert.equal(stripAnsi(bar(0.5, 10, 0, 'run', plain)), '█████░░░░░');
  assert.equal(stripAnsi(bar(null, 10, 0, 'done', plain)), '██████████');
  const a = stripAnsi(bar(null, 20, 0, 'run', plain));
  const b = stripAnsi(bar(null, 20, 5, 'run', plain));
  assert.notEqual(a, b);
  assert.equal(a.length, 20);
  assert.equal(b.length, 20);
});

function running(): ReturnType<typeof model> {
  const m = model();
  applyEvent(m, { type: 'phase', phase: 'running' }, NOW);
  applyEvent(m, { type: 'counter', name: 'orders', role: 'input', rows: 400, total: 1000 }, NOW);
  applyEvent(m, { type: 'counter', name: 'report', role: 'output', rows: 400 }, NOW);
  for (let i = 0; i < 40; i++) applyEvent(m, { type: 'log', line: `line ${i}` }, NOW);
  return m;
}

test('renderRun draws header, bars, log and buttons; every line is one row', () => {
  const m = running();
  const { lines, buttons } = renderRun(m, { cols: 80, rows: 24 }, { now: NOW + 4000, c: plain });
  assert.ok(lines.length <= 24, `drew ${lines.length} lines`);
  const text = lines.map(stripAnsi);
  assert.match(text[0]!, /pf billing monthly/);
  assert.match(text[1]!, /running/);
  assert.ok(text.some((l) => /reads\s+orders/.test(l) && /40%/.test(l) && /400 \/ 1,000 rows/.test(l)));
  assert.ok(text.some((l) => /writes\s+report/.test(l)));
  assert.ok(text.some((l) => l.includes('line 39')), 'the newest log line is shown');
  assert.ok(!text.some((l) => l.includes('line 0')), 'old lines scroll away');
  // buttons sit on the last line, and the hit-box columns hold the label text
  const last = text[lines.length - 1]!;
  for (const b of buttons) {
    assert.equal(b.row, lines.length);
    const label = labelOf(b.id, m);
    assert.equal(last.slice(b.x1 - 1, b.x2), label);
  }
  assert.deepEqual(buttons.map((b) => b.id), ['pause', 'cancel', 'log']);
});

test('renderRun fits tiny and wide terminals and the buttons stay on the last row', () => {
  const m = running();
  for (const size of [{ cols: 30, rows: 9 }, { cols: 200, rows: 60 }, { cols: 80, rows: 12 }]) {
    const { lines, buttons } = renderRun(m, size, { now: NOW + 4000, c: plain });
    assert.ok(buttons.length > 0);
    for (const b of buttons) assert.equal(b.row, lines.length);
    assert.ok(lines.length <= Math.max(size.rows, 9), `${size.cols}x${size.rows} drew ${lines.length}`);
  }
});

test('the buttons follow the state: paused, question, finished, dry run, cancelling', () => {
  const m = running();
  assert.deepEqual(availableButtons(m), ['pause', 'cancel', 'log']);
  m.pausedAt = NOW;
  assert.deepEqual(availableButtons(m), ['resume', 'cancel', 'log']);
  m.pausedAt = null;
  m.canPause = false;
  assert.deepEqual(availableButtons(m), ['cancel', 'log']);
  m.canPause = true;
  m.cancelling = true;
  assert.deepEqual(availableButtons(m), ['log']);
  m.cancelling = false;
  m.question = 'Write to report?';
  assert.deepEqual(availableButtons(m), ['yes', 'no']);
  m.question = null;
  applyEvent(m, { type: 'phase', phase: 'done' }, NOW + 1);
  assert.deepEqual(availableButtons(m), ['again', 'dry', 'log', 'save', 'quit']);
  m.dryRun = true;
  assert.deepEqual(availableButtons(m), ['again', 'real', 'log', 'save', 'quit']);
  m.backToBrowser = true;
  assert.equal(labelOf('quit', m), '[ Back to browser ]');
  m.canRerun = false;
  assert.deepEqual(availableButtons(m), ['log', 'save', 'quit']);
});

test('a question is drawn with yes and no', () => {
  const m = running();
  m.question = 'Write to the report?';
  const { lines, buttons } = renderRun(m, { cols: 80, rows: 24 }, { now: NOW, c: plain });
  assert.ok(lines.map(stripAnsi).some((l) => l.includes('Write to the report?')));
  assert.deepEqual(buttons.map((b) => b.id), ['yes', 'no']);
});

const input = (s: string) => parseInput(s).events[0]!;

test('input: clicks on a button, keys, wheel and hover', () => {
  const m = running();
  const { buttons } = renderRun(m, { cols: 80, rows: 24 }, { now: NOW, c: plain });
  const cancel = buttons.find((b) => b.id === 'cancel')!;
  assert.deepEqual(actionForInput(m, input(`\x1b[<0;${cancel.x1 + 1};${cancel.row}M`), buttons, 10), { type: 'button', id: 'cancel' });
  assert.deepEqual(actionForInput(m, input(`\x1b[<35;${cancel.x1};${cancel.row}M`), buttons, 10), { type: 'hover', id: 'cancel' });
  assert.deepEqual(actionForInput(m, input('\x1b[<35;1;1M'), buttons, 10), { type: 'hover', id: null });
  assert.equal(actionForInput(m, input('\x1b[<0;1;1M'), buttons, 10), null);
  assert.deepEqual(actionForInput(m, input('\x1b[<64;1;1M'), buttons, 10), { type: 'scroll', by: 3 });
  assert.deepEqual(actionForInput(m, input('\x1b[6~'), buttons, 7), { type: 'scroll', by: -7 });
  assert.deepEqual(actionForInput(m, input('p'), buttons, 10), { type: 'button', id: 'pause' });
  assert.deepEqual(actionForInput(m, input('c'), buttons, 10), { type: 'button', id: 'cancel' });
  assert.deepEqual(actionForInput(m, input('q'), buttons, 10), { type: 'button', id: 'cancel' }, 'q stops a running run');
  assert.deepEqual(actionForInput(m, input('\x03'), buttons, 10), { type: 'interrupt' });
  assert.equal(actionForInput(m, input('r'), buttons, 10), null, 'no rerun while running');
  assert.equal(actionForInput(m, input('y'), buttons, 10), null);
});

test('input: finished and asking', () => {
  const m = running();
  m.question = 'Go?';
  assert.deepEqual(actionForInput(m, input('y'), [], 10), { type: 'button', id: 'yes' });
  assert.deepEqual(actionForInput(m, input('n'), [], 10), { type: 'button', id: 'no' });
  assert.deepEqual(actionForInput(m, input('\x1b'), [], 10), { type: 'button', id: 'no' });
  assert.equal(actionForInput(m, input('p'), [], 10), null);
  m.question = null;
  applyEvent(m, { type: 'phase', phase: 'failed' }, NOW);
  assert.deepEqual(actionForInput(m, input('r'), [], 10), { type: 'button', id: 'again' });
  assert.deepEqual(actionForInput(m, input('d'), [], 10), { type: 'button', id: 'dry' });
  assert.deepEqual(actionForInput(m, input('q'), [], 10), { type: 'button', id: 'quit' });
  assert.deepEqual(actionForInput(m, input('s'), [], 10), { type: 'button', id: 'save' });
  assert.equal(actionForInput(m, input('c'), [], 10), null);
});

test('resetModel starts over but keeps the log, with a separator', () => {
  const m = running();
  applyEvent(m, { type: 'phase', phase: 'done' }, NOW + 1);
  const before = m.log.length;
  resetModel(m, true, NOW + 10);
  assert.equal(m.phase, 'checking');
  assert.equal(m.dryRun, true);
  assert.equal(m.counters.length, 0);
  assert.equal(m.log.length, before + 1);
  assert.match(m.log.at(-1)!.text, /dry run again/);
});

// ---- the session without a terminal ----

test('without a terminal runSession is the plain monitor: lines to say, errors returned, cancel is 130', async () => {
  const said: string[] = [];
  const ok = await runSession({
    title: 't',
    say: (l) => said.push(l),
    start: async ({ monitor, dryRun }) => {
      monitor.log('one');
      monitor.emit({ type: 'counter', name: 'x', role: 'input', rows: 1 });
      monitor.emit({ type: 'phase', phase: 'running' });
      await monitor.gate();
      return dryRun ? 'dry' : 'real';
    },
  });
  assert.deepEqual(said, ['one']);
  assert.equal(ok.ok, true);
  assert.equal(ok.value, 'real');
  assert.equal(ok.view, false);
  assert.equal(sessionExit(ok), 0);

  const bad = await runSession({
    title: 't',
    dryRun: true,
    start: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.dryRun, true);
  assert.equal((bad.error as Error).message, 'boom');
  assert.equal(sessionExit(bad), 1);

  const stopped = await runSession({
    title: 't',
    start: async () => {
      throw new RunCancelled();
    },
  });
  assert.equal(stopped.cancelled, true);
  assert.equal(sessionExit(stopped), 130);
});

test('plainMonitor never pauses or aborts', async () => {
  const m = plainMonitor(() => undefined);
  assert.equal(m.screen, false);
  assert.equal(m.signal.aborted, false);
  await m.gate();
});

test('run logs: a safe name, a private file, and only the newest are kept', () => {
  assert.equal(runLogName('Billing / Monthly!', new Date('2026-12-09T20:01:02.345Z')), '2026-12-09-20-01-02-billing-monthly.log');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-runlog-'));
  const old = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    const file = saveRunLog('x', ['a', 'b'], new Date('2026-01-01T00:00:00Z'));
    assert.ok(file);
    assert.equal(fs.readFileSync(file!, 'utf8'), 'a\nb\n');
    assert.equal(fs.statSync(file!).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file!)).mode & 0o777, 0o700);
    for (let i = 0; i < 60; i++) saveRunLog('x', ['n'], new Date(Date.UTC(2026, 1, 1, 0, 0, i)));
    assert.equal(fs.readdirSync(path.dirname(file!)).length, 50);
    assert.ok(!fs.existsSync(file!), 'the oldest was removed');
  } finally {
    if (old === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = old;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- the live view, driven with a fake terminal ----

import { EventEmitter } from 'node:events';
import { runInView } from '../src/ui/runview.js';
import { throwIfCancelled } from '../src/run-monitor.js';

function fakeTerminal() {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode() {},
    setEncoding() {},
    resume() {},
    pause() {},
  });
  const frames: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, write: (s: string) => frames.push(s) });
  return { stdin, stdout, frames, type: (s: string) => stdin.emit('data', s) };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const screenText = (frames: string[]) => stripAnsi(frames.filter((f) => f.startsWith('\x1b[H')).at(-1) ?? '');

test('view: a run, paused and resumed, then quit', async () => {
  const t = fakeTerminal();
  let step = 0;
  const done = runInView({
    title: 'copy',
    terminal: t as never,
    start: async ({ monitor }) => {
      monitor.emit({ type: 'phase', phase: 'running' });
      for (let i = 1; i <= 3; i++) {
        await monitor.gate();
        step = i;
        monitor.emit({ type: 'counter', name: 'rows', role: 'input', rows: i * 10 });
        monitor.log(`batch ${i}`);
        await tick(15);
      }
      return 'finished';
    },
  });
  await tick(5);
  t.type('p');
  await tick(60);
  const frozen = step;
  assert.ok(frozen < 3, 'the run waits while paused');
  await tick(60);
  assert.equal(step, frozen);
  t.type('p');
  await tick(120);
  assert.equal(step, 3);
  await tick(150); // let the 100 ms timer draw the final state
  assert.match(screenText(t.frames), /done/);
  assert.match(screenText(t.frames), /\[ Run again \]/);
  t.type('q');
  const r = await done;
  assert.equal(r.ok, true);
  assert.equal(r.value, 'finished');
  assert.equal(r.view, true);
  assert.ok(t.frames.at(-1)!.includes('\x1b[?1049l') || t.frames.some((f) => f.includes('\x1b[?1049l')), 'the terminal is given back');
});

test('view: cancel aborts the signal, the run stops, the result is cancelled', async () => {
  const t = fakeTerminal();
  const done = runInView({
    title: 'copy',
    terminal: t as never,
    start: async ({ monitor }) => {
      monitor.emit({ type: 'phase', phase: 'running' });
      for (;;) {
        await monitor.gate();
        throwIfCancelled(monitor);
        await tick(5);
      }
    },
  });
  await tick(30);
  t.type('c');
  await tick(60);
  assert.match(screenText(t.frames), /cancelled/);
  t.type('q');
  const r = await done;
  assert.equal(r.ok, false);
  assert.equal(r.cancelled, true);
  assert.equal(sessionExit(r), 130);
});

test('view: cancel also releases a paused run', async () => {
  const t = fakeTerminal();
  const done = runInView({
    title: 'copy',
    terminal: t as never,
    start: async ({ monitor }) => {
      for (;;) {
        await monitor.gate();
        throwIfCancelled(monitor);
        await tick(5);
      }
    },
  });
  await tick(20);
  t.type('p');
  await tick(30);
  t.type('c');
  await tick(60);
  t.type('q');
  const r = await done;
  assert.equal(r.cancelled, true);
});

test('view: a failure is shown in the log and returned; run again runs start again as a dry run', async () => {
  const t = fakeTerminal();
  const modes: boolean[] = [];
  const done = runInView({
    title: 'copy',
    terminal: t as never,
    start: async ({ dryRun }) => {
      modes.push(dryRun);
      if (modes.length === 1) throw new Error('disk is full');
      return 'ok';
    },
  });
  await tick(150);
  assert.match(screenText(t.frames), /failed/);
  assert.match(screenText(t.frames), /disk is full/);
  t.type('d');
  await tick(150);
  assert.deepEqual(modes, [false, true]);
  assert.match(screenText(t.frames), /dry run/);
  assert.match(screenText(t.frames), /\[ Run for real \]/);
  t.type('q');
  const r = await done;
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
});

test('view: ask shows the question inline and returns the answer', async () => {
  const t = fakeTerminal();
  let answer: boolean | null = null;
  const done = runInView({
    title: 'copy',
    terminal: t as never,
    start: async ({ monitor }) => {
      answer = await monitor.ask('Write to the report?');
      return answer;
    },
  });
  await tick(30);
  assert.match(screenText(t.frames), /Write to the report\?/);
  assert.match(screenText(t.frames), /\[ Yes, run it \]/);
  t.type('y');
  await tick(150);
  assert.equal(answer, true);
  t.type('q');
  assert.equal((await done).value, true);
});

test('view: a click on a button works through the real hit-boxes', async () => {
  const t = fakeTerminal();
  const done = runInView({ title: 'copy', terminal: t as never, start: async () => 'x' });
  await tick(150);
  const frame = t.frames.filter((f) => f.startsWith('\x1b[H')).at(-1)!.split('\r\n');
  const row = frame.length; // the buttons are on the last drawn line
  const col = stripAnsi(frame[row - 1]!).indexOf('[ Quit ]') + 2;
  t.type(`\x1b[<0;${col};${row}M`);
  const r = await done;
  assert.equal(r.ok, true);
});

test('view: saving the log writes the lines to the run folder', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-view-'));
  const old = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    const t = fakeTerminal();
    const done = runInView({
      title: 'my pipe',
      terminal: t as never,
      start: async ({ monitor }) => {
        monitor.log('read 3 rows');
        return 1;
      },
    });
    await tick(150);
    t.type('s');
    await tick(50);
    t.type('q');
    const r = await done;
    assert.ok(r.logFile);
    assert.match(fs.readFileSync(r.logFile!, 'utf8'), /read 3 rows/);
  } finally {
    if (old === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = old;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('view: text the run prints is held and written to stdout once the view is left', async () => {
  const t = fakeTerminal();
  // the test runner talks over stdout too, so look only for this run's own chunks
  const mine = (out: string[]) => out.filter((x) => x.includes('a\nb'));
  const out: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => (out.push(String(s)), true)) as never;
  const quiet = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as never;
  let before: string[] = [];
  let text = '';
  try {
    const done = runInView({
      title: 'show',
      terminal: t as never,
      start: async ({ monitor }) => {
        monitor.stdout?.('a\n');
        monitor.stdout?.('b\n');
      },
    });
    await tick(60);
    before = mine(out);
    text = screenText(t.frames);
    t.type('q');
    await done;
  } finally {
    process.stdout.write = orig;
    process.stderr.write = quiet;
  }
  assert.deepEqual(before, [], 'nothing reaches the terminal while the view is open');
  assert.match(text, /shown when you leave/);
  assert.equal(mine(out).length, 1, 'then it is printed once, in one piece');
});
