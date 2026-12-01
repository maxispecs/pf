import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main, type Io } from '../src/cli.js';
import { countText, greet, table } from '../src/lib.js';

/** Run the CLI with its output captured. */
async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (t) => void out.push(t), err: (t) => void err.push(t) };
  const code = await main(args, io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('greet names whoever it is given, the world otherwise', () => {
  assert.equal(greet('Ana'), 'Hello, Ana!');
  assert.equal(greet('  '), 'Hello, world!');
  assert.equal(greet(), 'Hello, world!');
});

test('countText counts like wc', () => {
  assert.deepEqual(countText(''), { lines: 0, words: 0, chars: 0 });
  assert.deepEqual(countText('one two\nthree\n'), { lines: 2, words: 3, chars: 14 });
  assert.deepEqual(countText('no newline'), { lines: 1, words: 2, chars: 10 });
});

test('table aligns columns under a header', () => {
  assert.equal(table([{ a: 1, bb: 'x' }, { a: 22 }]), 'a   bb\n--  --\n1   x\n22');
  assert.equal(table([]), '');
});

test('hello and help print, an unknown command is a usage error', async () => {
  assert.deepEqual(await run('hello', 'Ana'), { code: 0, out: 'Hello, Ana!', err: '' });
  assert.match((await run()).out, /Usage/);
  const bad = await run('nope');
  assert.equal(bad.code, 2);
  assert.match(bad.err, /unknown command "nope"/);
});

test('count reads files and fails on a missing one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-test-'));
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'one two\nthree\n');
  const ok = await run('count', file);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /a\.txt\s+2\s+3\s+14/);
  assert.equal((await run('count')).code, 2);
  assert.equal((await run('count', path.join(dir, 'missing.txt'))).code, 1);
});
