import assert from 'node:assert/strict';
import { test } from 'node:test';
import { childIds, displayOrder, expandActions, planApply, planAssignMenu, planMove, planPlace, planRelease, suggestions, type SlotAction } from '../src/actionlayout.js';

const slot = (id: string, over: Partial<SlotAction> = {}): SlotAction => ({ id, label: id, featured: true, ...over });

const listed = [
  slot('dev', { featured: false }),
  slot('build'),
  slot('admin', { menu: 'services', label: 'Admin' }),
  slot('frontend', { menu: 'services', label: 'Frontend' }),
  slot('doc', { label: 'Run the docs site locally' }),
];

test('childIds follows items, then members the list left out', () => {
  assert.deepEqual(childIds(listed, 'services', ['frontend', 'missing', 'admin']), ['frontend', 'admin']);
  assert.deepEqual(childIds(listed, 'services', undefined), ['admin', 'frontend']);
});

test('displayOrder materializes menus at the first child, and a stored order leads', () => {
  assert.deepEqual(displayOrder(listed, { apps: {} }, undefined), ['dev', 'build', 'services', 'doc', 'apps']);
  assert.deepEqual(displayOrder(listed, {}, ['doc', 'services', 'nope']), ['doc', 'services', 'dev', 'build']);
});

test('expandActions turns a menu slot into its children and leaves an absent order alone', () => {
  const actions = [
    { id: 'dev' },
    { id: 'admin', menu: 'services' },
    { id: 'web', menu: 'services' },
    { id: 'build' },
  ];
  assert.deepEqual(expandActions(actions, { services: { items: ['web', 'admin'] } }, ['build', 'services', 'dev']).map((a) => a.id), ['build', 'web', 'admin', 'dev']);
  assert.deepEqual(expandActions(actions, {}, undefined).map((a) => a.id), ['dev', 'admin', 'web', 'build']);
});

test('move swaps a featured action with the previous visible slot and records the order', () => {
  const up = planMove(listed, { apps: {} }, undefined, 'doc', 'up');
  assert.equal(up.ok, true);
  if (!up.ok) return;
  assert.equal(up.placed, true);
  // doc swaps with the previous visible slot, which is the services parent, not the unfeatured dev.
  assert.deepEqual(up.buttonOrder, ['dev', 'build', 'doc', 'services', 'apps']);
  const again = planMove(listed, { apps: {} }, up.buttonOrder, 'dev', 'up');
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.placed, false);
  const child = planMove(listed, { services: {} }, up.buttonOrder, 'frontend', 'up');
  assert.equal(child.ok, true);
  if (!child.ok) return;
  assert.deepEqual(child.items.services, ['frontend', 'admin']);
  assert.equal(planMove(listed, {}, undefined, 'missing', 'down').ok, false);
});

test('move into a menu appends the action, and out leaves it where the parent was', () => {
  const into = planAssignMenu(listed, { services: { items: ['admin', 'frontend'] } }, undefined, 'build', 'services');
  assert.equal(into.ok, true);
  if (!into.ok) return;
  assert.deepEqual(into.items.services, ['admin', 'frontend', 'build']);
  assert.ok(!into.buttonOrder.includes('build'));
  assert.ok(into.buttonOrder.includes('services'));
  const out = planAssignMenu(
    listed.map((action) => (action.id === 'frontend' ? action : action)),
    { services: { items: ['admin', 'frontend'] } },
    ['dev', 'services', 'doc'],
    'frontend',
    '',
  );
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.buttonOrder, ['dev', 'frontend', 'services', 'doc', 'build']);
  assert.deepEqual(out.items.services, ['admin']);
  const same = planAssignMenu(listed, {}, undefined, 'build', '');
  assert.equal(same.ok, true);
  if (same.ok) assert.equal(same.changed, false);
});

test('release replaces the parent with its actions', () => {
  const released = planRelease(listed, { services: { items: ['admin', 'frontend'] } }, ['dev', 'services', 'doc'], 'services');
  assert.equal(released.ok, true);
  if (!released.ok) return;
  assert.deepEqual(released.buttonOrder, ['dev', 'admin', 'frontend', 'doc', 'build']);
  assert.deepEqual(released.clear, ['admin', 'frontend']);
  assert.equal(planRelease(listed, {}, undefined, 'missing').ok, false);
});

test('suggestions group git, frontend with backend, and docs with a showcase, and skip a member that has a menu', () => {
  const actions: SlotAction[] = [
    slot('repo:commit', { featured: false, label: 'Commit' }),
    slot('git:push', { label: 'Push' }),
    slot('frontend', { label: 'Frontend' }),
    slot('backend', { label: 'Backend' }),
    slot('web', { label: 'Web' }),
    slot('doc', { label: 'Run the docs site locally' }),
    slot('storybook', { label: 'Storybook' }),
  ];
  assert.deepEqual(suggestions(actions).map((s) => s.id), ['git', 'apps', 'docs']);
  const git = suggestions(actions)[0]!;
  assert.equal(git.promoteSingle, true);
  assert.deepEqual(git.actions, ['repo:commit', 'git:push']);
  assert.equal(suggestions(actions)[1]?.promoteSingle, false);
  assert.deepEqual(suggestions(actions)[1]?.actions, ['frontend', 'backend']);
  assert.deepEqual(suggestions(actions)[2]?.actions, ['doc', 'storybook']);
  assert.deepEqual(suggestions(actions.map((action) => (action.id === 'git:push' ? { ...action, menu: 'source' } : action))).map((s) => s.id), ['apps', 'docs']);
  assert.deepEqual(suggestions([slot('doc'), slot('frontend')]).map((s) => s.id), []);
  const applied = planApply(actions, {}, undefined, ['git']);
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  const commitAt = applied.buttonOrder.indexOf('git');
  assert.ok(commitAt >= 0);
  assert.ok(commitAt < applied.buttonOrder.indexOf('frontend'));
  assert.equal(applied.buttonOrder.includes('repo:commit'), false);
  assert.equal(applied.buttonOrder.includes('git:push'), false);
  assert.equal(planApply(actions, {}, undefined, ['nope']).ok, false);
  assert.equal(planApply(actions, {}, undefined, []).ok, false);
});

/** A parent named like one of its actions: `ui` holds `ui` and `kiosk`. */
const shared = [slot('ui', { menu: 'ui' }), slot('kiosk', { menu: 'ui' }), slot('build')];
const outOfUi = [slot('ui'), slot('kiosk', { menu: 'ui' }), slot('build')];

test('an action named like its parent gets its own slot when it leaves it', () => {
  const out = planAssignMenu(shared, { ui: {} }, ['build', 'ui'], 'ui', '');
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.buttonOrder, ['build', 'action:ui', 'ui']);
  assert.deepEqual(displayOrder(outOfUi, { ui: { items: ['kiosk'] } }, out.buttonOrder), ['build', 'action:ui', 'ui']);
  assert.deepEqual(expandActions(outOfUi, { ui: {} }, out.buttonOrder).map((a) => a.id), ['build', 'ui', 'kiosk']);
  assert.deepEqual(displayOrder(outOfUi, { ui: {} }, undefined), ['action:ui', 'ui', 'build']);
  const moved = planMove(outOfUi, { ui: {} }, out.buttonOrder, 'action:ui', 'down');
  assert.equal(moved.ok, true);
  if (moved.ok) assert.deepEqual(moved.buttonOrder, ['build', 'ui', 'action:ui']);
  const released = planRelease(outOfUi, { ui: {} }, out.buttonOrder, 'ui');
  assert.equal(released.ok, true);
  if (released.ok) assert.deepEqual(released.buttonOrder, ['build', 'ui', 'kiosk']);
});

test('moving the shared action back into its parent keeps the parent where it is', () => {
  const back = planAssignMenu(outOfUi, { ui: {} }, ['action:ui', 'build', 'ui'], 'ui', 'ui');
  assert.equal(back.ok, true);
  if (!back.ok) return;
  assert.deepEqual(back.buttonOrder, ['build', 'ui']);
  assert.deepEqual(back.items.ui, ['kiosk', 'ui']);
});

test('planPlace moves a parent or a top-level action to an exact slot', () => {
  const order = ['dev', 'build', 'services', 'doc'];
  const first = planPlace(listed, {}, order, 'services', { before: 'dev' });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.deepEqual(first.buttonOrder, ['services', 'dev', 'build', 'doc']);
  assert.equal(first.placed, true);
  const last = planPlace(listed, {}, order, 'build', { menu: '' });
  assert.equal(last.ok, true);
  if (last.ok) assert.deepEqual(last.buttonOrder, ['dev', 'services', 'doc', 'build']);
  const same = planPlace(listed, {}, order, 'services', { before: 'doc' });
  assert.equal(same.ok, true);
  if (same.ok) assert.equal(same.changed, false);
  assert.equal(planPlace(listed, {}, order, 'admin', {}).ok, false);
  assert.equal(planPlace(listed, {}, order, 'build', { before: 'nope' }).ok, false);
});

test('planPlace puts an action at a place in a parent, and takes it out again', () => {
  const menus = { services: { items: ['admin', 'frontend'] } };
  const into = planPlace(listed, menus, undefined, 'build', { menu: 'services', before: 'frontend' });
  assert.equal(into.ok, true);
  if (!into.ok) return;
  assert.equal(into.menu, 'services');
  assert.deepEqual(into.items.services, ['admin', 'build', 'frontend']);
  assert.ok(!into.buttonOrder.includes('build'));
  const within = planPlace(listed, menus, undefined, 'frontend', { menu: 'services', before: 'admin' });
  assert.equal(within.ok, true);
  if (!within.ok) return;
  assert.equal(within.menu, undefined);
  assert.deepEqual(within.items.services, ['frontend', 'admin']);
  const out = planPlace(listed, menus, ['dev', 'services', 'doc'], 'admin', { menu: '', before: 'dev' });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.menu, '');
  assert.deepEqual(out.buttonOrder, ['admin', 'dev', 'services', 'doc', 'build']);
  assert.deepEqual(out.items.services, ['frontend']);
  assert.equal(planPlace(listed, menus, undefined, 'build', { menu: 'services', before: 'dev' }).ok, false);
  assert.equal(planPlace(listed, menus, undefined, 'missing', { menu: '' }).ok, false);
});

test('planPlace takes the shared action out before or after its own parent', () => {
  const before = planPlace(shared, { ui: {} }, ['build', 'ui'], 'ui', { menu: '', before: 'ui' });
  assert.equal(before.ok, true);
  if (before.ok) assert.deepEqual(before.buttonOrder, ['build', 'action:ui', 'ui']);
  const after = planPlace(shared, { ui: {} }, ['build', 'ui'], 'ui', { menu: '' });
  assert.equal(after.ok, true);
  if (after.ok) assert.deepEqual(after.buttonOrder, ['build', 'ui', 'action:ui']);
});
