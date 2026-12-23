import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	TAG_MAX,
	parseTag,
	parseVersionsFile,
	parseVersionsState,
	planBump,
	planTag,
	tagProblem,
	versionsState,
} from '../src/versions.ts';

const doc = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		stack: { version: '1.2', since: '2026-12-01' },
		hooks: { postSync: 'echo hi' },
		packages: {
			'packages/a': { version: '1.0', since: '2026-12-01', type: 'node', tag: 'stable' },
			'packages/b': { version: '2.1', since: '2026-12-01', type: 'node' },
		},
		...extra,
	});

const parse = (plan: { ok: boolean; text?: string }) => JSON.parse((plan as { text: string }).text);

test('tagProblem / parseTag follow the CLI rule: trimmed text of 1 to 40 characters, no control characters', () => {
	assert.equal(tagProblem('stable'), undefined);
	assert.equal(tagProblem('on staging'), undefined);
	assert.equal(tagProblem('x'.repeat(TAG_MAX)), undefined);
	assert.equal(tagProblem('é'.repeat(TAG_MAX)), undefined);
	for (const bad of ['', '   ', ' x', 'x ', 'a\tb', 'a\nb', 'a\u007fb', 'x'.repeat(TAG_MAX + 1), 3, null, undefined, {}]) {
		assert.notEqual(tagProblem(bad), undefined, JSON.stringify(bad));
		assert.equal(parseTag(bad), undefined);
	}
	assert.equal(parseTag('stable'), 'stable');
});

test('planTag sets, replaces and removes the tag of a package and of the stack, and only that', () => {
	const set = planTag(doc(), 'packages/b', 'rc');
	assert.equal(set.ok && set.changed, true);
	assert.equal(parse(set).packages['packages/b'].tag, 'rc');
	assert.equal(parse(set).packages['packages/b'].version, '2.1'); // no version change
	assert.equal(parse(set).packages['packages/b'].since, '2026-12-01');
	assert.equal(parse(set).packages['packages/a'].tag, 'stable');
	assert.deepEqual(Object.keys(parse(set)), ['stack', 'hooks', 'packages']); // unknown keys stay, in place

	assert.equal(parse(planTag(doc(), 'packages/a', 'rc')).packages['packages/a'].tag, 'rc');
	assert.equal('tag' in parse(planTag(doc(), 'packages/a', null)).packages['packages/a'], false);

	const stack = planTag(doc(), 'stack', 'on staging');
	assert.equal(parse(stack).stack.tag, 'on staging');
	assert.equal(parse(stack).stack.version, '1.2');
	assert.equal('tag' in parse(planTag(parse(stack) && JSON.stringify(parse(stack)), 'stack', null)).stack, false);
});

test('planTag returns the text untouched when nothing changes', () => {
	assert.deepEqual(planTag(doc(), 'packages/a', 'stable'), { ok: true, text: doc(), changed: false });
	assert.deepEqual(planTag(doc(), 'packages/b', null), { ok: true, text: doc(), changed: false });
});

test('planTag refuses a bad tag, an unknown target and a bad file', () => {
	for (const tag of ['', ' x', 'x'.repeat(TAG_MAX + 1), 'a\tb', 4, undefined]) {
		assert.equal(planTag(doc(), 'packages/a', tag).ok, false, JSON.stringify(tag));
	}
	for (const target of ['packages/missing', '__proto__', 'constructor', '', 7, undefined]) {
		assert.equal(planTag(doc(), target, 'x').ok, false, String(target));
	}
	assert.equal(planTag(null, 'stack', 'x').ok, false);
	assert.equal(planTag('{', 'stack', 'x').ok, false);
});

test('planTag removes a malformed tag already in the file, and the file still parses with it ignored', () => {
	const bad = doc({ packages: { 'packages/a': { version: '1.0', type: 'node', tag: 'x'.repeat(99) } } });
	assert.ok(parseVersionsFile(bad));
	const cleared = planTag(bad, 'packages/a', null);
	assert.equal(cleared.ok && cleared.changed, true);
	assert.equal('tag' in parse(cleared).packages['packages/a'], false);
});

test('a bump drops the tag of the entries it changes and keeps the others', () => {
	const stacked = doc({ stack: { version: '1.2', since: '2026-12-01', tag: 'release' } });
	const bump = planBump(stacked, 'packages/a', 'minor', { stackDone: false, today: '2026-12-09' });
	assert.ok(bump.ok);
	const out = JSON.parse(bump.text);
	assert.equal(out.packages['packages/a'].version, '1.1');
	assert.equal('tag' in out.packages['packages/a'], false);
	assert.equal(out.stack.version, '1.3');
	assert.equal('tag' in out.stack, false);

	// The stack was already bumped: only the package changes, so the stack keeps its label.
	const kept = planBump(stacked, 'packages/a', 'minor', { stackDone: true, today: '2026-12-09' });
	assert.ok(kept.ok);
	assert.equal(JSON.parse(kept.text).stack.tag, 'release');
	assert.equal(JSON.parse(kept.text).stack.version, '1.2');

	// Bumping another package leaves this one's tag.
	const other = planBump(doc(), 'packages/b', 'minor', { stackDone: true, today: '2026-12-09' });
	assert.ok(other.ok);
	assert.equal(JSON.parse(other.text).packages['packages/a'].tag, 'stable');
});

test('versionsState carries a valid tag on the row, and leaves a bad one out', () => {
	const file = parseVersionsFile(
		doc({
			stack: { version: '1.2', tag: 'release' },
			packages: {
				'packages/a': { version: '1.0', type: 'node', tag: 'stable' },
				'packages/b': { version: '2.1', type: 'node', tag: ' padded ' },
			},
		}),
	);
	const state = versionsState(file, { stackDone: false, canBump: true });
	const tags = Object.fromEntries(state.rows.map(r => [r.target, r.tag]));
	assert.deepEqual(tags, { stack: 'release', 'packages/a': 'stable', 'packages/b': undefined });
	assert.equal('tag' in state.rows.find(r => r.target === 'packages/b')!, false);
});

test('parseVersionsState keeps a valid tag and drops anything else (a saved state is not trusted)', () => {
	const row = (tag: unknown) => ({ target: 'packages/a', label: 'a', version: '1.0', since: '', tag, tips: { major: '', minor: '' } });
	const state = (tag: unknown) => parseVersionsState({ rows: [row(tag)], pending: null, canBump: true, stackDone: false, hint: '', categories: [] });
	assert.equal(state('stable').rows[0].tag, 'stable');
	for (const bad of ['', ' x', 'x'.repeat(TAG_MAX + 1), 5, null, { a: 1 }]) {
		assert.equal('tag' in state(bad).rows[0], false, JSON.stringify(bad));
	}
});
