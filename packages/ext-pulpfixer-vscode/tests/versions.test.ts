import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	bumpVersion,
	commitMessage,
	hookCommands,
	isTarget,
	localDate,
	parseVersionsFile,
	parseVersionsState,
	pendingChanges,
	planBump,
	mainPackages,
	planFeature,
	previewBump,
	shortLabels,
	stackBumpedSinceHead,
	targetPath,
	versionFileCandidates,
	versionsState,
} from '../src/versions.ts';

const FILE = `{
  "stack": { "version": "3.23", "since": "2026-11-19" },
  "packages": {
    "packages/kit": { "version": "1.4", "since": "2026-11-18", "type": "node", "note": "keep" },
    "packages/aws": { "version": "2.0", "since": "2026-11-17", "type": "node" }
  },
  "hooks": { "postSync": "echo hi" }
}
`;
const TODAY = '2026-11-20';

function plan(target: string, part: string, stackDone: boolean, text = FILE) {
	const result = planBump(text, target, part, { stackDone, today: TODAY });
	assert.equal(result.ok, true);
	return result.ok ? result : (undefined as never);
}

test('bumpVersion: major resets minor, minor adds one', () => {
	assert.equal(bumpVersion('1.4', 'major'), '2.0');
	assert.equal(bumpVersion('1.9', 'minor'), '1.10');
	assert.throws(() => bumpVersion('1', 'minor'));
});

test('parseVersionsFile reads a valid file and refuses anything else', () => {
	const file = parseVersionsFile(FILE);
	assert.equal(file?.stack.version, '3.23');
	assert.deepEqual(Object.keys(file?.packages ?? {}), ['packages/kit', 'packages/aws']);
	assert.equal(parseVersionsFile(null), undefined);
	assert.equal(parseVersionsFile('nope'), undefined);
	assert.equal(parseVersionsFile('[]'), undefined);
	assert.equal(parseVersionsFile('{"stack":{"version":"3.5.1"}}'), undefined);
	assert.equal(parseVersionsFile('{"stack":{"version":"3.5"},"packages":{"a":{"version":"x"}}}'), undefined);
	assert.equal(parseVersionsFile('{"stack":{"version":"3.5"},"packages":[]}'), undefined);
	assert.deepEqual(parseVersionsFile('{"stack":{"version":"3.5"}}')?.packages, {});
});

test('a package bump raises the stack minor once', () => {
	const result = plan('packages/kit', 'minor', false);
	assert.deepEqual(result.changes, [
		{ target: 'packages/kit', from: '1.4', to: '1.5' },
		{ target: 'stack', from: '3.23', to: '3.24' },
	]);
	const next = JSON.parse(result.text);
	assert.equal(next.packages['packages/kit'].version, '1.5');
	assert.equal(next.packages['packages/kit'].since, TODAY);
	assert.equal(next.stack.version, '3.24');
	assert.equal(next.stack.since, TODAY);
});

test('a package bump leaves the stack alone when it was already bumped', () => {
	const result = plan('packages/aws', 'major', true);
	assert.deepEqual(result.changes, [{ target: 'packages/aws', from: '2.0', to: '3.0' }]);
	const next = JSON.parse(result.text);
	assert.equal(next.stack.version, '3.23');
	assert.equal(next.stack.since, '2026-11-19');
});

test('a click on the stack always bumps the stack, once', () => {
	for (const stackDone of [false, true]) {
		const result = plan('stack', 'major', stackDone);
		assert.deepEqual(result.changes, [{ target: 'stack', from: '3.23', to: '4.0' }]);
		assert.equal(JSON.parse(result.text).packages['packages/kit'].version, '1.4');
	}
});

test('the write keeps other keys, the type and the CLI format', () => {
	const result = plan('packages/kit', 'minor', true);
	const next = JSON.parse(result.text);
	assert.equal(next.packages['packages/kit'].type, 'node');
	assert.equal(next.packages['packages/kit'].note, 'keep');
	assert.deepEqual(Object.keys(next.packages['packages/kit']), ['version', 'since', 'type', 'note']);
	assert.deepEqual(next.hooks, { postSync: 'echo hi' });
	assert.deepEqual(Object.keys(next.packages), ['packages/aws', 'packages/kit']);
	assert.ok(result.text.endsWith('}\n'));
	assert.ok(result.text.startsWith('{\n  "stack": {\n    "version"'));
});

test('planBump refuses a bad part, target, date or file', () => {
	const refused = (target: unknown, part: unknown, text: string | null = FILE, today = TODAY) =>
		planBump(text, target, part, { stackDone: false, today }).ok;
	assert.equal(refused('packages/kit', 'patch'), false);
	assert.equal(refused('packages/none', 'minor'), false);
	assert.equal(refused('__proto__', 'minor'), false);
	assert.equal(refused('toString', 'minor'), false);
	assert.equal(refused(5, 'minor'), false);
	assert.equal(refused('stack', 'minor', null), false);
	assert.equal(refused('stack', 'minor', FILE, 'today'), false);
	assert.equal(refused('stack', 'minor'), true);
});

test('isTarget accepts only the stack and own package keys', () => {
	const file = parseVersionsFile(FILE)!;
	assert.equal(isTarget(file, 'stack'), true);
	assert.equal(isTarget(file, 'packages/kit'), true);
	assert.equal(isTarget(file, 'constructor'), false);
});

test('targetPath gives the folder a name click shows, never one outside the repo', () => {
	const file = parseVersionsFile(FILE)!;
	assert.equal(targetPath(file, 'packages/kit'), 'packages/kit');
	assert.equal(targetPath(file, 'stack'), 'versions.json');
	assert.equal(targetPath(file, 'packages/none'), undefined);
	assert.equal(targetPath(file, 5), undefined);
	const odd = parseVersionsFile('{"stack":{"version":"1.0"},"packages":{"./":{"version":"1.0"},"../out":{"version":"1.0"},"/etc":{"version":"1.0"},"apps//web/":{"version":"1.0"}}}')!;
	assert.equal(targetPath(odd, './'), '');
	assert.equal(targetPath(odd, '../out'), undefined);
	assert.equal(targetPath(odd, '/etc'), undefined);
	assert.equal(targetPath(odd, 'apps//web/'), 'apps/web');
});

test('stackBumpedSinceHead compares the stack with HEAD', () => {
	const head = '{"stack":{"version":"3.23"},"packages":{}}';
	assert.equal(stackBumpedSinceHead(head, FILE), false);
	assert.equal(stackBumpedSinceHead(head, FILE.replace('3.23', '3.24')), true);
	assert.equal(stackBumpedSinceHead(head, FILE.replace('3.23', '4.0')), true);
	// Not in HEAD (new file, no commits) or unreadable: counts as bumped, so nothing bumps the stack again.
	assert.equal(stackBumpedSinceHead(null, FILE), true);
	assert.equal(stackBumpedSinceHead('garbage', FILE), true);
});

test('previewBump says what a click does', () => {
	const file = parseVersionsFile(FILE)!;
	assert.equal(previewBump(file, 'packages/kit', 'minor', false), 'minor 1.4 -> 1.5, stack 3.23 -> 3.24');
	assert.equal(previewBump(file, 'packages/kit', 'major', true), 'major 1.4 -> 2.0 (stack already bumped since the last commit)');
	assert.equal(previewBump(file, 'stack', 'minor', true), 'minor 3.23 -> 3.24');
});

test('versionsState lists the stack first and drops the storage folder from the names', () => {
	const state = versionsState(parseVersionsFile(FILE), { stackDone: false, canBump: true });
	assert.deepEqual(state.rows.map(r => [r.target, r.label, r.version]), [
		['stack', 'stack', '3.23'],
		['packages/aws', 'aws', '2.0'],
		['packages/kit', 'kit', '1.4'],
	]);
	assert.equal(state.rows[2].since, '2026-11-18');
	assert.equal(state.rows[2].tips.minor, 'minor 1.4 -> 1.5, stack 3.23 -> 3.24');
	assert.equal(state.canBump, true);

	const mixed = versionsState(
		parseVersionsFile('{"stack":{"version":"1.0"},"packages":{"a/x":{"version":"1.0"},"b/y":{"version":"1.0"}}}'),
		{ stackDone: false, canBump: true },
	);
	assert.deepEqual(mixed.rows.map(r => r.label), ['stack', 'x', 'y']);
	assert.deepEqual(versionsState(undefined, { stackDone: false, canBump: true }).rows, []);
});

test('feature levels order the rows: main, stack, promoted, then each category with its regular packages first', () => {
	const text = JSON.stringify({
		stack: { version: '1.0' },
		categories: { core: { color: '#4aa3ff' }, extra: {} },
		packages: {
			'packages/aws': { version: '2.0', type: 'node', category: 'core' },
			'packages/db': { version: '1.0', type: 'node' },
			'packages/kit': { version: '1.4', type: 'node', category: 'core', featured: 'regular' },
			'packages/web': { version: '1.0', type: 'node', category: 'extra', featured: 'promoted' },
			'packages/zed': { version: '3.1', type: 'node', featured: 'main' },
			'packages/api': { version: '1.0', type: 'node', category: 'extra', featured: 'promoted' },
		},
	});
	const file = parseVersionsFile(text)!;
	assert.deepEqual(file.featured, { 'packages/api': 'promoted', 'packages/kit': 'regular', 'packages/web': 'promoted', 'packages/zed': 'main' });
	const state = versionsState(file, { stackDone: false, canBump: true });
	assert.deepEqual(state.rows.map(r => [r.label, r.level]), [
		['zed', 'main'],
		['stack', undefined],
		['api', 'promoted'],
		['web', 'promoted'],
		['kit', 'regular'], // first in core
		['aws', undefined],
		['db', undefined],
	]);
	assert.deepEqual(mainPackages(file), [{ label: 'zed', version: '3.1', target: 'packages/zed' }]);
	assert.deepEqual(mainPackages(parseVersionsFile(FILE)), []);
	assert.deepEqual(mainPackages(undefined), []);
	// Without categories the regular packages still come first among the rest.
	const plain = parseVersionsFile('{"stack":{"version":"1.0"},"packages":{"a":{"version":"1.0"},"b":{"version":"1.0","featured":"regular"}}}')!;
	assert.deepEqual(versionsState(plain, { stackDone: false, canBump: true }).rows.map(r => r.label), ['stack', 'b', 'a']);
	// Only a stack version: the row is named after the repo. With packages it stays "stack".
	const only = parseVersionsFile('{"stack":{"version":"1.0"}}')!;
	const named = versionsState(only, { stackDone: false, canBump: true, repoName: 'my-repo' }).rows;
	assert.deepEqual(named.map(r => [r.target, r.label]), [['stack', 'my-repo']]);
	assert.equal(versionsState(only, { stackDone: false, canBump: true }).rows[0].label, 'stack');
	assert.equal(versionsState(plain, { stackDone: false, canBump: true, repoName: 'my-repo' }).rows[0].label, 'stack');
});

test('a legacy featured array is read as promoted and a write drops it; odd values are ignored', () => {
	const text = JSON.stringify({
		stack: { version: '1.0' },
		featured: ['packages/kit', 'packages/gone', 'packages/aws'],
		packages: {
			'packages/aws': { version: '2.0', type: 'node' },
			'packages/db': { version: '1.0', type: 'node' },
			'packages/kit': { version: '1.4', type: 'node', featured: 'main' },
		},
	});
	const file = parseVersionsFile(text)!;
	// An own level wins over the array; unknown paths are skipped.
	assert.deepEqual(file.featured, { 'packages/aws': 'promoted', 'packages/kit': 'main' });
	// A bump writes the levels on the entries and not the array.
	const plan = planBump(text, 'packages/db', 'minor', { stackDone: true, today: TODAY });
	const written = plan.ok ? JSON.parse(plan.text) : {};
	assert.equal('featured' in written, false);
	assert.deepEqual(Object.keys(written), ['stack', 'packages']);
	assert.equal(written.packages['packages/aws'].featured, 'promoted');
	assert.equal(written.packages['packages/kit'].featured, 'main');
	// A malformed top-level featured means nothing is featured, and an unknown level is ignored.
	assert.deepEqual(parseVersionsFile('{"stack":{"version":"1.0"},"featured":"kit"}')?.featured, {});
	assert.deepEqual(parseVersionsFile('{"stack":{"version":"1.0"},"featured":[1]}')?.featured, {});
	assert.deepEqual(parseVersionsFile('{"stack":{"version":"1.0"},"packages":{"a":{"version":"1.0","featured":"huge"}}}')?.featured, {});
	// Several mains are allowed: all of them lead the list and the card.
	const two = parseVersionsFile('{"stack":{"version":"1.0"},"packages":{"a":{"version":"1.0","featured":"main"},"b":{"version":"2.0","featured":"main"},"c":{"version":"1.0"}}}')!;
	assert.deepEqual(two.featured, { a: 'main', b: 'main' });
	assert.deepEqual(mainPackages(two), [{ label: 'a', version: '1.0', target: 'a' }, { label: 'b', version: '2.0', target: 'b' }]);
	assert.deepEqual(versionsState(two, { stackDone: false, canBump: true }).rows.map(r => [r.label, r.level]), [['a', 'main'], ['b', 'main'], ['stack', undefined], ['c', undefined]]);
	// The card lists them in the pane's order (by path), whatever order the file has them in.
	const swapped = parseVersionsFile('{"stack":{"version":"1.0"},"packages":{"b":{"version":"2.0","featured":"main"},"a":{"version":"1.0","featured":"main"}}}')!;
	assert.deepEqual(mainPackages(swapped).map(m => m.label), ['a', 'b']);
});

test('categories group the rows in file order, with the promoted block still first', () => {
	const text = JSON.stringify({
		stack: { version: '1.0' },
		categories: { core: { color: '#4AA3FF' }, plain: {}, bad: { color: 'red' }, ' pad': { color: '#fff' }, empty: null },
		packages: {
			'packages/aws': { version: '2.0', type: 'node', category: 'plain' },
			'packages/db': { version: '1.0', type: 'node' },
			'packages/gone': { version: '1.0', type: 'node', category: 'nowhere' },
			'packages/kit': { version: '1.4', type: 'node', category: 'core' },
			'packages/web': { version: '1.0', type: 'node', category: 'core', featured: 'promoted' },
			'packages/zed': { version: '1.0', type: 'node', category: 'core' },
		},
	});
	const file = parseVersionsFile(text)!;
	// A bad color keeps the category without one, a non-object value too; a padded name is dropped.
	assert.deepEqual(file.categories, [{ name: 'core', color: '#4aa3ff' }, { name: 'plain' }, { name: 'bad' }, { name: 'empty' }]);
	const state = versionsState(file, { stackDone: false, canBump: true });
	assert.deepEqual(state.rows.map(r => [r.label, r.level, r.category, r.color]), [
		['stack', undefined, undefined, undefined],
		['web', 'promoted', 'core', '#4aa3ff'], // promoted block first, keeps its category color
		['kit', undefined, 'core', '#4aa3ff'],
		['zed', undefined, 'core', '#4aa3ff'],
		['aws', undefined, 'plain', undefined],
		['db', undefined, undefined, undefined], // no category
		['gone', undefined, undefined, undefined], // a category that is not defined counts as none
	]);
	assert.deepEqual(state.categories, file.categories);
	// Without categories the order is the old one.
	assert.deepEqual(versionsState(parseVersionsFile(FILE), { stackDone: false, canBump: true }).categories, []);
	// A malformed categories value means none.
	assert.deepEqual(parseVersionsFile('{"stack":{"version":"1.0"},"categories":["a"]}')?.categories, []);
});

test('bumping or featuring keeps categories and each package category', () => {
	const doc = {
		stack: { version: '1.0' },
		categories: { core: { color: '#4aa3ff' } },
		hooks: { postSync: 'echo hi' },
		packages: { 'packages/a': { version: '1.0', type: 'node', category: 'core' }, 'packages/b': { version: '1.0', type: 'node' } },
	};
	const text = JSON.stringify(doc);
	const bump = planBump(text, 'packages/a', 'minor', { stackDone: true, today: TODAY });
	const bumped = bump.ok ? JSON.parse(bump.text) : {};
	assert.deepEqual(bumped.categories, doc.categories);
	assert.equal(bumped.packages['packages/a'].category, 'core');
	assert.equal(bumped.packages['packages/a'].version, '1.1');
	const feature = planFeature(text, 'packages/b', 'promoted');
	const featured = feature.ok ? JSON.parse(feature.text) : {};
	assert.deepEqual(featured.categories, doc.categories);
	assert.equal(featured.packages['packages/a'].category, 'core');
	assert.equal(featured.packages['packages/b'].featured, 'promoted');
	assert.deepEqual(Object.keys(featured), ['stack', 'categories', 'hooks', 'packages']);
});

test('parseVersionsState accepts only hex colors for categories and rows', () => {
	const text = JSON.stringify({
		stack: { version: '1.0' },
		categories: { core: { color: '#4aa3ff' } },
		packages: { 'packages/a': { version: '1.0', type: 'node', category: 'core' } },
	});
	const state = versionsState(parseVersionsFile(text), { stackDone: false, canBump: true });
	assert.deepEqual(parseVersionsState(JSON.parse(JSON.stringify(state))), state);
	const evil = JSON.parse(JSON.stringify(state));
	evil.rows[1].color = 'red; background: url(x)';
	evil.categories[0].color = 'url(x)';
	const parsed = parseVersionsState(evil);
	assert.equal(parsed.rows[1].category, 'core');
	assert.equal('color' in parsed.rows[1], false);
	assert.deepEqual(parsed.categories, [{ name: 'core' }]);
	// A state saved before categories existed has none.
	const old = JSON.parse(JSON.stringify(state));
	delete old.categories;
	assert.deepEqual(parseVersionsState(old).categories, []);
});

test('parseVersionsState keeps feature levels, reads an old featured flag as promoted and drops unknown levels', () => {
	const row = (extra: Record<string, unknown>) => ({ target: 'packages/a', label: 'a', version: '1.0', since: '', tips: { major: '', minor: '' }, ...extra });
	const base = { pending: null, canBump: true, stackDone: false, hint: '', categories: [] };
	const parsed = parseVersionsState({ ...base, rows: [row({ level: 'main' }), row({ featured: true }), row({ featured: false }), row({ level: 'huge' }), row({ level: '__proto__' })] });
	assert.deepEqual(parsed.rows.map(r => r.level), ['main', 'promoted', undefined, undefined, undefined]);
	assert.equal(parsed.rows.every(r => !('featured' in r)), true);
});

test('parseVersionsState keeps only well-formed rows', () => {
	const state = versionsState(parseVersionsFile(FILE), { stackDone: true, canBump: true, hint: 'h' });
	assert.deepEqual(parseVersionsState(JSON.parse(JSON.stringify(state))), state);
	assert.deepEqual(parseVersionsState(undefined).rows, []);
	assert.deepEqual(parseVersionsState({ rows: [{ target: 1 }, state.rows[0]] }).rows, [state.rows[0]]);
});

test('pendingChanges compares the working versions.json with HEAD', () => {
	const bumped = plan('packages/kit', 'minor', false);
	assert.deepEqual(pendingChanges(FILE, bumped.text), [
		{ target: 'stack', from: '3.23', to: '3.24' },
		{ target: 'packages/kit', from: '1.4', to: '1.5' },
	]);
	assert.equal(commitMessage(pendingChanges(FILE, bumped.text)), 'Bump versions: stack 3.23 -> 3.24, packages/kit 1.4 -> 1.5');
	// Nothing changed, no HEAD copy, or an unreadable file: nothing waits.
	assert.deepEqual(pendingChanges(FILE, FILE), []);
	assert.deepEqual(pendingChanges(null, FILE), []);
	assert.deepEqual(pendingChanges(undefined, FILE), []);
	assert.deepEqual(pendingChanges(FILE, 'nope'), []);
	// A package HEAD lacks is new, not bumped.
	const added = JSON.stringify({ stack: { version: '3.23' }, packages: { 'packages/new': { version: '1.0' }, 'packages/kit': { version: '1.4' } } });
	assert.deepEqual(pendingChanges(FILE, added), []);
});

test('versionFileCandidates lists versions.json and the manifests of the bumped targets only', () => {
	const files = versionFileCandidates(
		[{ target: 'stack', from: '1.0', to: '1.1' }, { target: 'packages/kit', from: '1.0', to: '1.1' }, { target: '../outside', from: '1.0', to: '1.1' }, { target: '/abs', from: '1.0', to: '1.1' }],
		'versions.json',
	);
	assert.ok(files.includes('versions.json') && files.includes('package.json') && files.includes('VERSION'));
	assert.ok(files.includes('packages/kit/package.json') && files.includes('packages/kit/pyproject.toml'));
	assert.equal(files.some(f => f.includes('..') || f.startsWith('/')), false);
	assert.equal(files.some(f => f.startsWith('packages/aws')), false);
});

test('hookCommands reads a string or an array and refuses a malformed hooks key', () => {
	const hooks = (value: unknown) => hookCommands(parseVersionsFile(JSON.stringify({ stack: { version: '1.0' }, hooks: value }))!, 'preCommit');
	assert.deepEqual(hooks({ preCommit: 'fmt {files}' }), { ok: true, commands: ['fmt {files}'] });
	assert.deepEqual(hooks({ preCommit: ['a', 'b'], postSync: 'x' }), { ok: true, commands: ['a', 'b'] });
	assert.deepEqual(hooks({ postSync: 'x' }), { ok: true, commands: [] });
	assert.deepEqual(hooks(undefined), { ok: true, commands: [] });
	assert.equal(hooks({ preCommit: 3 }).ok, false);
	assert.equal(hooks({ preCommit: [' '] }).ok, false);
	assert.equal(hooks({ other: 'x' }).ok, false);
	assert.equal(hooks([]).ok, false);
});

test('the pending commit survives the state round trip and is dropped when malformed', () => {
	const state = versionsState(parseVersionsFile(FILE), { stackDone: false, canBump: true, pending: { message: 'Bump versions: stack 3.23 -> 3.24' } });
	assert.deepEqual(parseVersionsState(JSON.parse(JSON.stringify(state))).pending, { message: 'Bump versions: stack 3.23 -> 3.24' });
	assert.equal(parseVersionsState({ ...state, pending: { message: 4 } }).pending, null);
	assert.equal(versionsState(parseVersionsFile(FILE), { stackDone: false, canBump: true }).pending, null);
});

test('localDate is the local calendar day', () => {
	assert.equal(localDate(new Date(2026, 0, 5)), '2026-01-05');
});

test('planFeature sets, changes and clears the level on the entry, like the CLI', () => {
	const doc = (levels: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
		JSON.stringify({
			stack: { version: '1.0' },
			hooks: { postSync: 'x' },
			...extra,
			packages: {
				'packages/b': { version: '1.0', type: 'node', ...(levels.b ? { featured: levels.b } : {}) },
				'packages/a': { version: '1.0', type: 'node', ...(levels.a ? { featured: levels.a } : {}) },
			},
		});
	const on = planFeature(doc(), 'packages/b', 'regular');
	assert.ok(on.ok && on.changed);
	const next = on.ok ? JSON.parse(on.text) : {};
	assert.deepEqual(Object.keys(next), ['stack', 'hooks', 'packages']);
	assert.deepEqual(Object.keys(next.packages), ['packages/a', 'packages/b']);
	assert.equal(next.packages['packages/b'].featured, 'regular');
	assert.equal(next.packages['packages/b'].version, '1.0');
	assert.equal(next.stack.version, '1.0');

	// A level change.
	const up = planFeature(doc({ b: 'regular' }), 'packages/b', 'promoted');
	assert.equal(up.ok ? JSON.parse(up.text).packages['packages/b'].featured : null, 'promoted');

	// Removing the level drops the key.
	const off = planFeature(doc({ a: 'promoted' }), 'packages/a', null);
	assert.ok(off.ok && off.changed);
	assert.equal(off.ok && 'featured' in JSON.parse(off.text).packages['packages/a'], false);

	// Nothing to do leaves the text alone.
	const same = planFeature(doc({ a: 'promoted' }), 'packages/a', 'promoted');
	assert.ok(same.ok && !same.changed && same.text === doc({ a: 'promoted' }));
	assert.ok(planFeature(doc(), 'packages/a', null).ok);
	assert.equal(planFeature(doc(), 'packages/a', null).ok && (planFeature(doc(), 'packages/a', null) as { changed: boolean }).changed, false);
});

test('planFeature: a new main leaves the other mains alone', () => {
	const text = JSON.stringify({
		stack: { version: '1.0' },
		packages: {
			'packages/a': { version: '1.0', type: 'node', featured: 'main' },
			'packages/b': { version: '1.0', type: 'node' },
		},
	});
	const plan = planFeature(text, 'packages/b', 'main');
	const next = plan.ok ? JSON.parse(plan.text) : {};
	assert.equal(next.packages['packages/b'].featured, 'main');
	assert.equal(next.packages['packages/a'].featured, 'main');
	assert.equal(planFeature(plan.ok ? plan.text : '', 'packages/b', 'main').ok && (planFeature(plan.ok ? plan.text : '', 'packages/b', 'main') as { changed: boolean }).changed, false);
});

test('a legacy array moves into the entries on the next feature write', () => {
	const text = JSON.stringify({
		stack: { version: '1.0' },
		featured: ['packages/a'],
		packages: { 'packages/a': { version: '1.0', type: 'node' }, 'packages/b': { version: '1.0', type: 'node' } },
	});
	const plan = planFeature(text, 'packages/b', 'regular');
	const next = plan.ok ? JSON.parse(plan.text) : {};
	assert.equal('featured' in next, false);
	assert.equal(next.packages['packages/a'].featured, 'promoted');
	assert.equal(next.packages['packages/b'].featured, 'regular');
});

test('planFeature refuses the stack, unknown targets, odd input and a malformed list', () => {
	const text = '{"stack":{"version":"1.0"},"packages":{"packages/a":{"version":"1.0"}}}';
	assert.equal(planFeature(text, 'stack', 'main').ok, false);
	assert.equal(planFeature(text, 'packages/none', 'regular').ok, false);
	assert.equal(planFeature(text, '__proto__', 'regular').ok, false);
	assert.equal(planFeature(text, 'packages/a', 'yes').ok, false);
	assert.equal(planFeature(text, 'packages/a', true).ok, false);
	assert.equal(planFeature(text, 'packages/a', undefined).ok, false);
	assert.equal(planFeature(null, 'packages/a', 'regular').ok, false);
	assert.equal(planFeature('{"stack":{"version":"1.0"},"featured":"a","packages":{"a":{"version":"1.0"}}}', 'a', 'regular').ok, false);
});

test('shortLabels drops the storage folder and keeps segments only to tell packages apart', () => {
	const labels = (paths: string[]) => Object.fromEntries(shortLabels(paths));
	// A package outside packages/ (workbench) does not stop packages/ from being dropped.
	assert.deepEqual(labels(['packages/kit', 'packages/aws', 'workbench']), { 'packages/kit': 'kit', 'packages/aws': 'aws', workbench: 'workbench' });
	assert.deepEqual(labels(['apps/web', 'libs/ui', 'tools/cli/run']), { 'apps/web': 'web', 'libs/ui': 'ui', 'tools/cli/run': 'run' });
	// The same name in two folders keeps its folder; the rest stay short.
	assert.deepEqual(labels(['apps/web', 'libs/web', 'libs/ui']), { 'apps/web': 'apps/web', 'libs/web': 'libs/web', 'libs/ui': 'ui' });
	assert.deepEqual(labels(['a/x/web', 'b/x/web', 'c/y/web']), { 'a/x/web': 'a/x/web', 'b/x/web': 'b/x/web', 'c/y/web': 'y/web' });
	assert.deepEqual(labels(['.']), { '.': '.' });
});
