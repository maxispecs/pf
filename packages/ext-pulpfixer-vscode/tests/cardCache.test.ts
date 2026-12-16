import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CARD_SNAPSHOT_KEY, CardCache, CardSnapshot, composeSnapshot, escapeAttribute, NO_ACTIONS, parseSnapshot } from '../src/cardCache.ts';
import { NO_VERSIONS } from '../src/versions.ts';

const cached: CardSnapshot = {
	name: 'old',
	version: '3.5',
	canBump: true,
	mains: [],
	changes: 4,
	changeLines: { added: 10, removed: 2 },
	color: '#111111',
	logo: { uri: 'file:///repo/logo.svg', mtime: 1, fit: 'height', align: 'left' },
	icon: 'rocket',
	agents: [{ title: 'Fix login', status: 'success', updatedAt: 5 }],
	commits: [{ hash: 'abc1234', title: 'Fix login bug', updatedAt: 6 }],
	actions: { buttons: [{ id: 'dev', label: 'Run', icon: 'play' }], canEdit: true, hint: '' },
	versions: {
		rows: [{ target: 'stack', label: 'stack', version: '3.5', since: '2026-11-17', tips: { major: 'major 3.5 -> 4.0', minor: 'minor 3.5 -> 3.6' } }],
		pending: null,
		canBump: true,
		stackDone: false,
		hint: '',
		categories: [],
	},
};

function memento(initial?: unknown) {
	const writes: unknown[] = [];
	return {
		writes,
		get: (key: string) => (key === CARD_SNAPSHOT_KEY ? initial : undefined),
		update: async (_key: string, value: unknown) => {
			writes.push(value);
		},
	};
}

test('composeSnapshot keeps the cached parts that have not loaded yet', () => {
	const s = composeSnapshot({ name: 'new', version: '3.6', mains: [], changes: undefined, color: '#222222', logo: undefined, icon: '', agents: undefined, commits: undefined, actions: undefined, versions: undefined }, cached);
	assert.equal(s.name, 'new');
	assert.equal(s.version, '3.6');
	// Trust is read fresh: a cached card does not keep a clickable version.
	assert.equal(s.canBump, false);
	assert.equal(s.changes, 4);
	assert.deepEqual(s.changeLines, { added: 10, removed: 2 });
	assert.equal(s.color, '#222222');
	assert.deepEqual(s.logo, cached.logo);
	assert.deepEqual(s.agents, cached.agents);
	assert.deepEqual(s.commits, cached.commits);
	assert.deepEqual(s.actions, cached.actions);
	assert.deepEqual(s.versions, cached.versions);
});

test('composeSnapshot: a loaded "nothing" replaces the cache', () => {
	const s = composeSnapshot({ name: 'n', version: '', mains: [], changes: null, color: '', logo: null, icon: '', agents: [], commits: [], actions: NO_ACTIONS, versions: NO_VERSIONS }, cached);
	assert.equal(s.logo, null);
	assert.deepEqual(s.agents, []);
	assert.deepEqual(s.commits, []);
	assert.deepEqual(s.actions, NO_ACTIONS);
	assert.deepEqual(s.versions, NO_VERSIONS);
});

test('composeSnapshot without a cache falls back to empty parts', () => {
	const s = composeSnapshot({ name: 'n', version: '', mains: [], changes: null, color: '', logo: undefined, icon: '', agents: undefined, commits: undefined, actions: undefined, versions: undefined }, undefined);
	assert.deepEqual(s, { name: 'n', version: '', canBump: false, mains: [], changes: null, changeLines: null, color: '', logo: null, icon: '', agents: [], commits: [], actions: NO_ACTIONS, versions: NO_VERSIONS });
});

test('the main packages are taken from the fresh state (never the cache) and survives a round trip', () => {
	const withMain = { ...cached, mains: [{ label: 'pulpfixer', version: '7.27' }] };
	const s = composeSnapshot({ name: 'n', version: '3.83', mains: [], changes: undefined, color: '', logo: undefined, icon: '', agents: undefined, commits: undefined, actions: undefined, versions: undefined }, withMain);
	assert.deepEqual(s.mains, []);
	assert.deepEqual(parseSnapshot(withMain)?.mains, [{ label: 'pulpfixer', version: '7.27' }]);
	// A snapshot from before the main packages, or a malformed one, has none.
	const { mains: _mains, ...old } = withMain;
	assert.deepEqual(parseSnapshot(old)?.mains, []);
	// A snapshot from before there could be several mains has one `main`.
	assert.deepEqual(parseSnapshot({ ...old, main: { label: 'pulpfixer', version: '7.27' } })?.mains, [{ label: 'pulpfixer', version: '7.27' }]);
	assert.deepEqual(parseSnapshot({ ...withMain, mains: [{ label: '', version: '1.0' }, { label: 'x', version: 4 }, null] })?.mains, []);
	assert.deepEqual(
		parseSnapshot({ ...withMain, mains: [{ label: 'a', version: '1.0' }, { label: 'b', version: '2.1' }] })?.mains,
		[{ label: 'a', version: '1.0' }, { label: 'b', version: '2.1' }],
	);
	// The path a click bumps is kept; a control character is dropped and the version still shows.
	assert.deepEqual(
		parseSnapshot({ ...withMain, mains: [{ label: 'a', version: '1.0', target: 'packages/a' }, { label: 'b', version: '2.0', target: 'bad\npath' }] })?.mains,
		[{ label: 'a', version: '1.0', target: 'packages/a' }, { label: 'b', version: '2.0' }],
	);
});

test('parseSnapshot keeps a menu, drops a bad child, and drops a menu with none left', () => {
	const buttons = [
		{ id: 'dev', label: 'Run', icon: 'play' },
		{ id: 'services', label: 'Services', icon: 'server', kind: 'other', items: [{ id: 'admin', label: 'Admin', icon: 'server' }, { id: 1 }, null] },
		{ id: 'empty', label: 'Empty', icon: 'list-tree', items: [{ label: 'no id' }] },
	];
	const parsed = parseSnapshot({ ...cached, actions: { buttons, canEdit: true, hint: '' } });
	assert.deepEqual(parsed?.actions.buttons, [
		{ id: 'dev', label: 'Run', icon: 'play' },
		{ id: 'services', label: 'Services', icon: 'server', kind: 'other', items: [{ id: 'admin', label: 'Admin', icon: 'server' }] },
	]);
});

test('parseSnapshot accepts a stored snapshot and rejects anything else', () => {
	assert.deepEqual(parseSnapshot(cached), cached);
	assert.equal(parseSnapshot(undefined), undefined);
	assert.equal(parseSnapshot({ name: 'x' }), undefined);
	// A snapshot stored by an older version has no version or change count.
	const { version: _version, changes: _changes, ...old } = cached;
	assert.equal(parseSnapshot(old)?.version, '');
	assert.equal(parseSnapshot(old)?.changes, null);
	// A card saved before version links were clickable is not clickable until the next refresh.
	const { canBump: _canBump, ...noBump } = cached;
	assert.equal(parseSnapshot(noBump)?.canBump, false);
	assert.equal(parseSnapshot({ ...cached, changes: -1 })?.changes, null);
	// ...nor line counts.
	const { changeLines: _changeLines, ...noLines } = cached;
	assert.equal(parseSnapshot(noLines)?.changeLines, null);
	assert.equal(parseSnapshot({ ...cached, changeLines: { added: -1, removed: 0 } })?.changeLines, null);
	assert.equal(parseSnapshot({ ...cached, logo: { uri: 1 } })?.logo, null);
	// A logo stored before sizing existed, or with a value that is not a choice, gets the defaults.
	assert.deepEqual(parseSnapshot({ ...cached, logo: { uri: 'file:///repo/a.png', mtime: 2 } })?.logo, { uri: 'file:///repo/a.png', mtime: 2, fit: 'contain', align: 'center' });
	assert.deepEqual(parseSnapshot({ ...cached, logo: { uri: 'file:///repo/a.png', mtime: 2, fit: 'stretch', align: 'top' } })?.logo, { uri: 'file:///repo/a.png', mtime: 2, fit: 'contain', align: 'center' });
	// ...nor a versions list.
	const { versions: _versions, ...older } = cached;
	assert.deepEqual(parseSnapshot(older)?.versions, NO_VERSIONS);
});

test('CardCache loads from the memento and writes only a changed snapshot', () => {
	const m = memento(cached);
	const cache = new CardCache(m);
	assert.deepEqual(cache.snapshot, cached);
	cache.set({ ...cached });
	assert.equal(m.writes.length, 0);
	cache.set({ ...cached, name: 'new' });
	assert.equal(m.writes.length, 1);
	assert.equal(cache.snapshot?.name, 'new');
});

test('escapeAttribute makes JSON safe inside a double-quoted attribute', () => {
	assert.equal(escapeAttribute('{"a":"<b>&"}'), '{&quot;a&quot;:&quot;&lt;b&gt;&amp;&quot;}');
});

test('composeSnapshot takes the icon from the fresh values, never from the cache', () => {
	const s = composeSnapshot({ name: 'n', version: '', mains: [], changes: undefined, color: '', logo: undefined, icon: 'database', agents: undefined, commits: undefined, actions: undefined, versions: undefined }, cached);
	assert.equal(s.icon, 'database');
});

test('parseSnapshot keeps a valid icon and drops anything else (an old snapshot has none)', () => {
	assert.equal(parseSnapshot(cached)?.icon, 'rocket');
	assert.equal(parseSnapshot({ ...cached, icon: undefined })?.icon, '');
	assert.equal(parseSnapshot({ ...cached, icon: 'x" onload="y' })?.icon, '');
	assert.equal(parseSnapshot({ ...cached, icon: 5 })?.icon, '');
});
