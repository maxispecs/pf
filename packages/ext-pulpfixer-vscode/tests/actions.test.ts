import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionKind, ACTION_KINDS, buttonLayout, compareStack, conditionHolds, evaluateWhen, groupActionButtons, parseMenus, parsePfInfo, type ActionFacts, type RepoAction, buttonArgv, commandLine, diffFeatured, isActionLabel, isMissingInterpreter, mergePath, parseAction, parseActions, quoteArg, statusNotice } from '../src/actions.ts';

const doc = (actions: unknown[], over: Record<string, unknown> = {}) =>
	JSON.stringify({ schema: 1, repo: 'arbiter', actions, ...over });

const dev = { id: 'dev', label: 'Run the app locally', icon: 'play', featured: true, argv: ['dev'] };

test('parseActions reads a valid document', () => {
	const r = parseActions(doc([dev, { ...dev, id: 'build', label: 'Build', icon: 'package', featured: false, argv: ['build'] }]));
	assert.ok(r.ok);
	assert.equal(r.repo, 'arbiter');
	assert.deepEqual(r.actions.map(a => [a.id, a.icon, a.featured]), [['dev', 'play', true], ['build', 'package', false]]);
});

test('parseActions tolerates text before the JSON and refuses missing or broken output', () => {
	assert.ok(parseActions('noise\n' + doc([dev])).ok);
	assert.equal(parseActions('').ok, false);
	assert.equal(parseActions('{ nope').ok, false);
	assert.equal(parseActions('{"schema":1}').ok, false);
	assert.equal(parseActions('[]').ok, false);
});

test('parseActions refuses a schema it does not know', () => {
	const r = parseActions(doc([dev], { schema: 2 }));
	assert.equal(r.ok, false);
	assert.equal(parseActions(JSON.stringify({ actions: [dev] })).ok, false);
});

test('a bad action is dropped without hiding the others, and duplicates keep the first', () => {
	const r = parseActions(doc([
		dev,
		{ id: '', argv: ['x'] },
		{ id: 'noargv' },
		{ id: 'emptyargv', argv: [] },
		{ id: 'badarg', argv: ['a\nb'] },
		{ id: 'toomany', argv: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] },
		'text',
		{ ...dev, label: 'again' },
	]));
	assert.ok(r.ok);
	assert.deepEqual(r.actions.map(a => a.id), ['dev']);
	assert.equal(r.actions[0]?.label, 'Run the app locally');
});

test('parseAction falls back for a bad icon or label, and truncates long text', () => {
	assert.equal(parseAction({ id: 'a', argv: ['a'], icon: '$(rocket)' })?.icon, 'terminal');
	assert.equal(parseAction({ id: 'a', argv: ['a'], icon: 'Rocket' })?.icon, 'terminal');
	assert.equal(parseAction({ id: 'a', argv: ['a'], icon: 'cloud-upload' })?.icon, 'cloud-upload');
	assert.equal(parseAction({ id: 'a', argv: ['a'] })?.label, 'a');
	assert.equal(parseAction({ id: 'a', argv: ['a'], group: 'Develop' })?.group, 'Develop');
	assert.equal(parseAction({ id: 'a', argv: ['a'], group: 'bad\ngroup' })?.group, undefined);
	assert.equal(parseAction({ id: 'a', argv: ['a'] })?.group, undefined);
	assert.equal(parseAction({ id: 'a', argv: ['a'], label: 'x'.repeat(500) })?.label.length, 120);
	assert.equal(parseAction({ id: 'a', argv: ['a'], featured: 'yes' })?.featured, false);
});

test('quoteArg leaves plain words alone and quotes everything else', () => {
	assert.equal(quoteArg('staging', 'darwin'), 'staging');
	assert.equal(quoteArg('deploy:staging', 'linux'), 'deploy:staging');
	assert.equal(quoteArg('my cmd', 'darwin'), `'my cmd'`);
	assert.equal(quoteArg(`it's`, 'darwin'), `'it'\\''s'`);
	assert.equal(quoteArg('a;rm -rf', 'linux'), `'a;rm -rf'`);
	assert.equal(quoteArg('$(x)', 'linux'), `'$(x)'`);
	assert.equal(quoteArg('a\\b', 'linux'), `'a\\b'`);
	assert.equal(quoteArg('a\\b', 'win32'), 'a\\b');
	assert.equal(quoteArg('my cmd', 'win32'), '"my cmd"');
	assert.equal(quoteArg('say "hi"', 'win32'), '"say ""hi"""');
});

test('commandLine puts pf first and quotes the path to it', () => {
	assert.equal(commandLine('pf', ['deploy', 'staging'], 'darwin'), 'pf deploy staging');
	assert.equal(commandLine('/Users/me/my tools/pf', ['dev'], 'darwin'), `'/Users/me/my tools/pf' dev`);
	assert.equal(commandLine('pf', ['my cmd'], 'darwin'), `pf 'my cmd'`);
});

test('buttonArgv makes the commit button skip pf\'s confirmation, and only that one', () => {
	assert.deepEqual(buttonArgv({ id: 'repo:commit', argv: ['repo', 'commit'] }), ['repo', 'commit', '--yes']);
	assert.deepEqual(buttonArgv({ id: 'repo:commit', argv: ['repo', 'commit', '--yes'] }), ['repo', 'commit', '--yes']);
	assert.deepEqual(buttonArgv({ id: 'cycle', argv: ['cycle'] }), ['cycle', '--yes']);
	assert.deepEqual(buttonArgv({ id: 'git:push', argv: ['git', 'push'] }), ['git', 'push']);
});

test('diffFeatured lists what the picker turned on and off', () => {
	const mk = (id: string, featured: boolean) => ({ id, label: id, icon: 'terminal', featured, when: [], argv: [id] });
	const all = [mk('dev', true), mk('doc', true), mk('build', false), mk('test', false)];
	assert.deepEqual(diffFeatured(all, ['dev', 'build']), { feature: ['build'], unfeature: ['doc'] });
	assert.deepEqual(diffFeatured(all, ['dev', 'doc']), { feature: [], unfeature: [] });
	assert.deepEqual(diffFeatured(all, []), { feature: [], unfeature: ['dev', 'doc'] });
});

test('statusNotice explains what stops the list and is empty when it is usable', () => {
	assert.equal(statusNotice({ type: 'ready' }), '');
	assert.equal(statusNotice({ type: 'loading' }), '');
	assert.match(statusNotice({ type: 'no-pf' }), /pf was not found/);
	assert.match(statusNotice({ type: 'old-pf' }), /pf update/);
	assert.match(statusNotice({ type: 'unavailable', reason: 'workspace not trusted' }), /workspace not trusted/);
	assert.match(statusNotice({ type: 'error', reason: 'boom' }), /boom/);
});

test('mergePath appends only the missing directories', () => {
	assert.equal(mergePath('/usr/bin:/bin', ['/opt/homebrew/bin', '/bin'], ':'), '/usr/bin:/bin:/opt/homebrew/bin');
	assert.equal(mergePath(undefined, ['/a', '', '/a'], ':'), '/a');
	assert.equal(mergePath('C:\\x', ['C:\\y'], ';'), 'C:\\x;C:\\y');
});

test('isMissingInterpreter spots a pf whose node is not on PATH', () => {
	assert.equal(isMissingInterpreter(127, 'env: node: No such file or directory'), true);
	assert.equal(isMissingInterpreter(127, '/bin/sh: pf: command not found'), true);
	assert.equal(isMissingInterpreter(1, 'env: node: No such file or directory'), false);
	assert.equal(isMissingInterpreter(127, ''), false);
});

test('parseAction reads when and drops anything that is not text', () => {
	assert.deepEqual(parseAction({ id: 'a', argv: ['a'], when: ['unpushed', 'changes'] })?.when, ['unpushed', 'changes']);
	assert.deepEqual(parseAction({ id: 'a', argv: ['a'], when: ['x', 3, '', 'a\nb'] })?.when, ['x']);
	assert.deepEqual(parseAction({ id: 'a', argv: ['a'], when: 'changes' })?.when, []);
	assert.deepEqual(parseAction({ id: 'a', argv: ['a'] })?.when, []);
});

test('parseActions reads the pf block, and null for an older pf', () => {
	const r = parseActions(doc([dev], { pf: { version: '7.17.0', stack: '3.48' } }));
	assert.ok(r.ok);
	assert.deepEqual(r.pf, { version: '7.17.0', stack: '3.48' });
	const unstamped = parseActions(doc([dev], { pf: { version: '7.16.0', stack: null } }));
	assert.ok(unstamped.ok);
	assert.deepEqual(unstamped.pf, { version: '7.16.0', stack: null });
	const old = parseActions(doc([dev]));
	assert.ok(old.ok);
	assert.equal(old.pf, null);
	assert.deepEqual(parsePfInfo({ version: 'x', stack: 'nope' }), { version: 'x', stack: null });
});

test('compareStack compares numerically and refuses non-versions', () => {
	assert.ok(compareStack('3.9', '3.10')! < 0);
	assert.ok(compareStack('3.47', '3.46')! > 0);
	assert.equal(compareStack('3.47', '3.47.0'), 0);
	assert.ok(compareStack('2.99', '3.0')! < 0);
	assert.equal(compareStack('', '3.0'), undefined);
	assert.equal(compareStack('v3', '3.0'), undefined);
});

const facts = (over: Partial<ActionFacts> = {}): ActionFacts => ({ changes: 0, unpushed: 0, repoStack: '3.47', pfStack: '3.47', ...over });

test('changes and unpushed show only while there is something, and never hide on an unknown count', () => {
	assert.equal(conditionHolds('changes', facts({ changes: 0 })), false);
	assert.equal(conditionHolds('changes', facts({ changes: 2 })), true);
	assert.equal(conditionHolds('changes', facts({ changes: null })), true);
	assert.equal(conditionHolds('unpushed', facts({ unpushed: 0 })), false);
	assert.equal(conditionHolds('unpushed', facts({ unpushed: 1 })), true);
	assert.equal(conditionHolds('unpushed', facts({ unpushed: null })), true);
});

test('pfBehind: the pf stack is below the repo stack, a pf with no stamp is behind, unknowns never hide', () => {
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: '3.46' })), true);
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: '3.47' })), false);
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: '3.48' })), false);
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: '3.9', repoStack: '3.10' })), true);
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: null })), true);
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: undefined })), true);
	assert.equal(conditionHolds('pfBehind', facts({ pfStack: '3.1', repoStack: '' })), true);
});

test('evaluateWhen needs every condition; none or an unknown one counts as holding', () => {
	assert.equal(evaluateWhen([], facts()), true);
	assert.equal(evaluateWhen(['whatever'], facts()), true);
	assert.equal(evaluateWhen(['changes', 'unpushed'], facts({ changes: 1, unpushed: 0 })), false);
	assert.equal(evaluateWhen(['changes', 'unpushed'], facts({ changes: 1, unpushed: 3 })), true);
});

test('actionKind groups actions into color families', () => {
	assert.equal(actionKind('dev'), 'run');
	assert.equal(actionKind('build'), 'build');
	assert.equal(actionKind('test'), 'check');
	assert.equal(actionKind('repo:commit'), 'commit');
	assert.equal(actionKind('git:push'), 'push');
	assert.equal(actionKind('deploy:staging'), 'deploy');
	assert.equal(actionKind('deploy:production'), 'production');
	assert.equal(actionKind('publish:staging'), 'publish');
	assert.equal(actionKind('publish'), 'publish');
	assert.equal(actionKind('doc'), 'docs');
	assert.equal(actionKind('agent'), 'agent');
	assert.equal(actionKind('my-custom'), 'other');
	assert.equal(actionKind('constructor'), 'other');
	for (const id of ['dev', 'x', 'deploy:prod', 'publish:a']) {
		assert.ok((ACTION_KINDS as readonly string[]).includes(actionKind(id)));
	}
});

const action = (id: string, over: Partial<RepoAction> = {}): RepoAction => ({
	id,
	label: id,
	icon: 'terminal',
	featured: true,
	when: [],
	argv: [id],
	...over,
});

test('parseActions keeps schema 1 and reads an optional menu, dropping a bad one', () => {
	const r = parseActions(doc(
		[dev, { ...dev, id: 'admin', menu: 'services', argv: ['admin'] }, { ...dev, id: 'web', menu: 'Bad Name', argv: ['web'] }],
		{ menus: [{ id: 'services', label: 'Services', icon: 'server' }, { id: 'apps' }, { id: 'nope name', label: 'x' }, { label: 'missing' }] },
	));
	assert.ok(r.ok);
	assert.equal(r.actions.find(a => a.id === 'dev')?.menu, undefined);
	assert.equal(r.actions.find(a => a.id === 'admin')?.menu, 'services');
	assert.equal(r.actions.find(a => a.id === 'web')?.menu, undefined);
	assert.deepEqual(r.menus, [
		{ id: 'services', label: 'Services', icon: 'server' },
		{ id: 'apps', label: 'apps', icon: 'list-tree' },
	]);
	const older = parseActions(doc([dev]));
	assert.ok(older.ok);
	assert.deepEqual(older.menus, []);
	assert.equal(parseActions(doc([dev], { schema: 1 })).ok, true);
});

test('groupActionButtons collapses a shared menu and keeps a single child inside it', () => {
	const menus = [{ id: 'services', label: 'Services', icon: 'server' }];
	const visible = [
		action('doc', { icon: 'book' }),
		action('admin', { icon: 'server-process', menu: 'services' }),
		action('build', { icon: 'package' }),
		action('frontend', { icon: 'browser', menu: 'services', when: ['changes'] }),
	];
	const shown = visible.filter(a => evaluateWhen(a.when, { changes: 0, unpushed: 0, repoStack: '', pfStack: '1.0' }));
	assert.deepEqual(groupActionButtons(shown, menus), [
		{ id: 'doc', label: 'doc', icon: 'book', kind: 'docs' },
		{
			id: 'services',
			label: 'Services',
			icon: 'server',
			kind: 'other',
			items: [{ id: 'admin', label: 'admin', icon: 'server-process', kind: 'other' }],
		},
		{ id: 'build', label: 'build', icon: 'package', kind: 'build' },
	]);
	const both = visible.filter(a => evaluateWhen(a.when, { changes: 2, unpushed: 0, repoStack: '', pfStack: '1.0' }));
	const grouped = groupActionButtons(both, []);
	const parent = grouped.find(b => b.id === 'services');
	assert.equal(parent?.label, 'services');
	assert.equal(parent?.icon, 'list-tree');
	assert.deepEqual(parent?.items?.map(i => i.id), ['admin', 'frontend']);
	assert.equal(grouped.some(b => b.id === 'admin'), false);
});

test('parseMenus keeps items and promoteSingle, and drops a bad item', () => {
	assert.deepEqual(parseMenus([
		{ id: 'git', label: 'Git', icon: 'source-control', items: ['repo:commit', 'Nope', 'git:push', 'repo:commit'], promoteSingle: true },
		{ id: 'apps', items: [], promoteSingle: 'yes' },
		{ id: 'docs', promoteSingle: false },
	]), [
		{ id: 'git', label: 'Git', icon: 'source-control', items: ['repo:commit', 'git:push'], promoteSingle: true },
		{ id: 'apps', label: 'apps', icon: 'list-tree' },
		{ id: 'docs', label: 'docs', icon: 'list-tree' },
	]);
});

test('parseActions reads order and suggestions, and an older document has neither', () => {
	const r = parseActions(doc([dev], {
		order: ['doc', 'Bad', 'git', 'doc'],
		suggestions: [
			{ id: 'git', label: 'Git', icon: 'source-control', summary: 'Group commit and push.', actions: ['repo:commit', 'nope name', 'git:push'], promoteSingle: true },
			{ id: 'apps', actions: [] },
		],
	}));
	assert.ok(r.ok);
	assert.deepEqual(r.order, ['doc', 'git']);
	assert.deepEqual(r.suggestions, [{
		id: 'git',
		label: 'Git',
		icon: 'source-control',
		summary: 'Group commit and push.',
		actions: ['repo:commit', 'git:push'],
		promoteSingle: true,
	}]);
	const older = parseActions(doc([dev]));
	assert.ok(older.ok);
	assert.deepEqual(older.order, []);
	assert.deepEqual(older.suggestions, []);
});

test('groupActionButtons draws one promoteSingle child as that action', () => {
	const menus = [{ id: 'git', label: 'Git', icon: 'source-control', promoteSingle: true }];
	const commit = action('repo:commit', { icon: 'git-commit', menu: 'git', when: ['changes'] });
	const push = action('git:push', { icon: 'repo-push', menu: 'git', when: ['unpushed'] });
	const facts = { changes: 0, unpushed: 0, repoStack: '', pfStack: '1.0' };
	const onlyPush = [commit, push].filter(a => evaluateWhen(a.when, { ...facts, unpushed: 2 }));
	assert.deepEqual(groupActionButtons(onlyPush, menus), [
		{ id: 'git:push', label: 'git:push', icon: 'repo-push', kind: 'push' },
	]);
	const both = [commit, push].filter(a => evaluateWhen(a.when, { ...facts, changes: 1, unpushed: 2 }));
	assert.deepEqual(groupActionButtons(both, menus).map(b => b.id), ['git']);
	assert.deepEqual(groupActionButtons(both, menus)[0]?.items?.map(i => i.id), ['repo:commit', 'git:push']);
	assert.deepEqual(groupActionButtons(onlyPush, [{ id: 'git', label: 'Git', icon: 'source-control' }]).map(b => b.id), ['git']);
});

test('buttonLayout lists parents, indented children and the unticked actions', () => {
	const actions = [
		action('doc', { featured: true, icon: 'book' }),
		action('admin', { menu: 'services', featured: true }),
		action('frontend', { menu: 'services', featured: false }),
		action('build', { featured: false }),
	];
	const menus = [
		{ id: 'services', label: 'Services', icon: 'server', items: ['frontend', 'admin'] },
		{ id: 'apps', label: 'Apps', icon: 'layers' },
	];
	const layout = buttonLayout(actions, menus, []);
	assert.deepEqual(layout.buttons.map(row => [row.kind, row.id, row.depth, row.canUp, row.canDown, row.count]), [
		['action', 'doc', 0, false, true, 0],
		['menu', 'services', 0, true, true, 2],
		['action', 'frontend', 1, false, true, 0],
		['action', 'admin', 1, true, false, 0],
		['menu', 'apps', 0, true, false, 0],
	]);
	assert.equal(layout.buttons[1]?.promoteSingle, false);
	assert.deepEqual(layout.available.map(a => a.id), ['build']);
});

test('buttonLayout keeps an action and the parent that share a name apart', () => {
	const actions = [action('ui', { featured: true }), action('ui-kiosk', { menu: 'ui', featured: true })];
	const menus = [{ id: 'ui', label: 'ui', icon: 'browser' }];
	const layout = buttonLayout(actions, menus, ['ui', 'action:ui']);
	assert.deepEqual(layout.buttons.map(row => [row.kind, row.id, row.slot, row.menu]), [
		['menu', 'ui', 'ui', ''],
		['action', 'ui-kiosk', '', 'ui'],
		['action', 'ui', 'action:ui', ''],
	]);
	assert.deepEqual(buttonLayout(actions, menus, ['action:ui', 'ui']).buttons.map(row => row.slot), ['action:ui', 'ui', '']);
});

test('parseActions reads what pf supports and pf\'s own name and icon', () => {
	const renamed = { ...dev, label: 'Start', defaultLabel: 'Run the app locally', defaultIcon: 'play' };
	const r = parseActions(doc([renamed], { supports: ['place', 'edit', 'teleport'] }));
	assert.ok(r.ok);
	assert.deepEqual(r.supports, ['place', 'edit']);
	assert.deepEqual([r.actions[0]?.label, r.actions[0]?.defaultLabel, r.actions[0]?.defaultIcon], ['Start', 'Run the app locally', 'play']);
	const row = buttonLayout(r.actions, [], []).buttons[0];
	assert.deepEqual([row?.defaultLabel, row?.defaultIcon], ['Run the app locally', 'play']);
	const older = parseActions(doc([dev]));
	assert.ok(older.ok);
	assert.deepEqual(older.supports, []);
});

test('isActionLabel takes plain text up to 120 characters', () => {
	assert.ok(isActionLabel('Run the kiosk'));
	assert.ok(isActionLabel('x'.repeat(120)));
	for (const bad of ['', '   ', 'x'.repeat(121), 'two\nlines', 'bell\u0007']) {
		assert.equal(isActionLabel(bad), false, JSON.stringify(bad));
	}
});
