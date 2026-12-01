import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countChangedFiles, countLines, parseLineStats, parseNumstat, parseNumstatLine, untrackedPaths } from '../src/gitChanges.ts';

test('countChangedFiles counts one per listed file', () => {
	assert.equal(countChangedFiles(''), 0);
	assert.equal(countChangedFiles(' M a.ts\0?? b.ts\0A  c.ts\0'), 3);
});

test('countChangedFiles does not count the old path of a rename', () => {
	assert.equal(countChangedFiles('R  new.ts\0old.ts\0 M other.ts\0'), 2);
	assert.equal(countChangedFiles(' R new.ts\0old.ts\0'), 1);
});

test('parseNumstat sums added and removed lines and counts a binary file as none', () => {
	assert.deepEqual(parseNumstat(''), { added: 0, removed: 0 });
	assert.deepEqual(parseNumstat('3\t1\ta.ts\n10\t0\tdir/b.ts\n-\t-\timg.png\n'), { added: 13, removed: 1 });
	assert.deepEqual(parseNumstat('2\t2\told.ts => new.ts\n'), { added: 2, removed: 2 });
});

test('parseNumstatLine ignores anything that is not a numstat line', () => {
	assert.equal(parseNumstatLine(''), null);
	assert.equal(parseNumstatLine('abc1234\x1f100\x1fFix 1\t2\tx'), null);
	assert.deepEqual(parseNumstatLine('4\t5\tfile'), { added: 4, removed: 5 });
});

test('untrackedPaths lists only ?? entries and skips the old path of a rename', () => {
	assert.deepEqual(untrackedPaths(' M a.ts\0?? b.ts\0?? dir/c d.ts\0R  new.ts\0?? old.ts\0'), ['b.ts', 'dir/c d.ts']);
	assert.deepEqual(untrackedPaths(''), []);
});

test('countLines counts newlines plus an unterminated last line, and refuses binary', () => {
	const bytes = (text: string) => new TextEncoder().encode(text);
	assert.equal(countLines(bytes('')), 0);
	assert.equal(countLines(bytes('a\nb\n')), 2);
	assert.equal(countLines(bytes('a\nb')), 2);
	assert.equal(countLines(new Uint8Array([97, 0, 10])), null);
});

test('parseLineStats accepts only non-negative integers', () => {
	assert.deepEqual(parseLineStats({ added: 1, removed: 0 }), { added: 1, removed: 0 });
	assert.equal(parseLineStats({ added: -1, removed: 0 }), null);
	assert.equal(parseLineStats({ added: 1.5, removed: 0 }), null);
	assert.equal(parseLineStats(null), null);
});
