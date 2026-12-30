import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { stripAnsi } from '../src/ui/palette.js';
import { ENTER_SEQ, LEAVE_SEQ, buttonAt, clipLine, isChar, openScreen, parseInput, placeButtons, type InputEvent } from '../src/ui/screen.js';

test('parseInput reads SGR mouse press, release, motion and wheel', () => {
  const { events, rest } = parseInput('\x1b[<0;12;5M\x1b[<0;12;5m\x1b[<35;3;4M\x1b[<64;1;1M\x1b[<65;1;1M');
  assert.equal(rest, '');
  assert.deepEqual(
    events.map((e) => (e.type === 'mouse' ? `${e.kind}@${e.x},${e.y}` : e.name)),
    ['press@12,5', 'release@12,5', 'move@3,4', 'wheel-up@1,1', 'wheel-down@1,1'],
  );
});

test('parseInput keeps a cut escape sequence for the next chunk', () => {
  const a = parseInput('x\x1b[<0;12');
  assert.equal(a.rest, '\x1b[<0;12');
  assert.equal(a.events.length, 1);
  const b = parseInput(a.rest + ';5M');
  assert.equal(b.rest, '');
  assert.deepEqual(b.events.map((e) => e.type), ['mouse']);
  assert.equal(parseInput('\x1b[').rest, '\x1b[');
});

test('parseInput reads arrows, paging, return, backspace, escape and ctrl keys', () => {
  const names = (s: string) => parseInput(s).events.map((e) => (e.type === 'key' ? (e.ctrl ? `ctrl-${e.name}` : e.name) : 'mouse'));
  assert.deepEqual(names('\x1b[A\x1b[B\x1b[C\x1b[D'), ['up', 'down', 'right', 'left']);
  assert.deepEqual(names('\x1b[5~\x1b[6~\x1b[H\x1b[F\x1b[3~'), ['pageup', 'pagedown', 'home', 'end', 'delete']);
  assert.deepEqual(names('\r\x7f\t '), ['return', 'backspace', 'tab', 'space']);
  assert.deepEqual(names('\x1b'), ['escape']);
  assert.deepEqual(names('\x03\x01'), ['ctrl-c', 'ctrl-a']);
  assert.deepEqual(names('\x1b[1;5A'), ['up']);
});

test('parseInput reads text, including a character outside the BMP', () => {
  const { events } = parseInput('a\u{1F600}b');
  assert.deepEqual(events.map((e) => (e.type === 'key' ? e.str : '')), ['a', '\u{1F600}', 'b']);
  assert.ok(isChar(events[0] as InputEvent, 'a'));
  assert.ok(!isChar(parseInput('\x03').events[0]!, 'c'));
});

test('clipLine cuts to the visible width and keeps colors balanced', () => {
  assert.equal(clipLine('hello', 10), 'hello');
  const clipped = clipLine('\x1b[1mhello world\x1b[0m', 5);
  assert.equal(stripAnsi(clipped), 'hello');
  assert.ok(clipped.endsWith('\x1b[0m'));
  assert.equal(clipLine('abc', 0), '');
});

test('placeButtons gives hit-boxes that match the drawn text', () => {
  const { line, buttons } = placeButtons(7, [
    { id: 'a', label: '[ One ]' },
    { id: 'b', label: '[ Two ]' },
  ]);
  assert.equal(line, '[ One ]  [ Two ]');
  assert.deepEqual(buttons, [
    { id: 'a', row: 7, x1: 1, x2: 7 },
    { id: 'b', row: 7, x1: 10, x2: 16 },
  ]);
  assert.equal(buttonAt(buttons, 10, 7)?.id, 'b');
  assert.equal(buttonAt(buttons, 8, 7), undefined);
  assert.equal(buttonAt(buttons, 10, 8), undefined);
  // the text under a hit-box is the label
  for (const b of buttons) assert.equal(line.slice(b.x1 - 1, b.x2).length, b.x2 - b.x1 + 1);
});

function fakeTerminal() {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    raw: false,
    paused: false,
    setRawMode(on: boolean) {
      this.raw = on;
    },
    setEncoding() {},
    resume() {
      this.paused = false;
    },
    pause() {
      this.paused = true;
    },
  });
  const written: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 20, rows: 4, write: (s: string) => written.push(s) });
  return { stdin, stdout, written };
}

test('openScreen enters, delivers input, draws clipped lines and restores the terminal', () => {
  const t = fakeTerminal();
  const got: InputEvent[] = [];
  const screen = openScreen({ stdin: t.stdin as never, stdout: t.stdout as never, onInput: (e) => got.push(e) });
  assert.equal(t.written[0], ENTER_SEQ);
  assert.equal(t.stdin.raw, true);

  t.stdin.emit('data', 'q\x1b[<0;2;3M');
  assert.deepEqual(got.map((e) => e.type), ['key', 'mouse']);

  screen.draw(['x'.repeat(50), 'two', 'three', 'four', 'five']);
  const frame = t.written.at(-1)!;
  assert.ok(frame.startsWith('\x1b[H'));
  assert.equal(frame.split('\r\n').length, 4, 'no more lines than rows');
  assert.ok(!frame.includes('x'.repeat(20)), 'lines are clipped to the width');

  screen.close();
  screen.close();
  assert.equal(t.written.filter((s) => s === LEAVE_SEQ).length, 1);
  assert.equal(t.stdin.raw, false);
  assert.equal(t.stdin.paused, true);
  assert.equal(screen.closed, true);
  t.stdin.emit('data', 'z');
  assert.equal(got.length, 2, 'no input after close');
});

test('openScreen reports a resize', () => {
  const t = fakeTerminal();
  let resized = 0;
  const screen = openScreen({ stdin: t.stdin as never, stdout: t.stdout as never, onInput: () => undefined, onResize: () => resized++ });
  t.stdout.emit('resize');
  assert.equal(resized, 1);
  screen.close();
  t.stdout.emit('resize');
  assert.equal(resized, 1);
});
