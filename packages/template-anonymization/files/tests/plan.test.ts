import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jobsOf, planRun, selectStages, UsageError } from '../src/plan.js';
import { parseProject } from '../src/project.js';

const project = parseProject(fs.readFileSync(fileURLToPath(new URL('../anon.project.json', import.meta.url)), 'utf8'), '/project');

test('a set is its stages, in order', () => {
  const plan = planRun(project, { set: 'refresh' });
  assert.deepEqual(plan.stages, [{ id: 'stage-1', label: 'stage-1', jobs: ['users', 'orders'] }]);
  assert.equal(plan.jobs, 2);
  assert.deepEqual(jobsOf(plan), ['users', 'orders']);
});

test('one job is one stage of one job', () => {
  assert.deepEqual(planRun(project, { job: 'orders' }).stages.map((s) => s.jobs), [['orders']]);
});

test('with several sets you must choose', () => {
  assert.throws(() => planRun(project), (e) => e instanceof UsageError && /--set/.test(e.message));
});

test('an unknown set or job is a usage error, and the two choices exclude each other', () => {
  assert.throws(() => planRun(project, { set: 'nope' }), UsageError);
  assert.throws(() => planRun(project, { job: 'nope' }), UsageError);
  assert.throws(() => planRun(project, { set: 'refresh', job: 'users' }), UsageError);
});

test('the plan is a copy: changing it does not change the project', () => {
  const plan = planRun(project, { set: 'refresh' });
  plan.stages[0]!.jobs.push('x');
  assert.deepEqual(project.sets.refresh!.stages.map((s) => s.jobs), [['users', 'orders']]);
});

test('the full set is three named stages: import, anonymize, output', () => {
  const plan = planRun(project, { set: 'full' });
  assert.deepEqual(plan.stages.map((s) => [s.id, s.label, s.jobs]), [
    ['import', 'Import the source tables', ['import-users', 'import-orders']],
    ['anonymize', 'Anonymize into the target', ['users', 'orders']],
    ['output', 'Output to the bucket', ['orders-archive']],
  ]);
  assert.equal(plan.jobs, 5);
});

test('--from keeps the stage and the ones after it, --only just the stage, an unknown one is a usage error', () => {
  const plan = planRun(project, { set: 'full' });
  assert.deepEqual(selectStages(plan, { from: 'output' }).stages.map((s) => s.id), ['output']);
  assert.deepEqual(selectStages(plan, { from: 'anonymize' }).stages.map((s) => s.id), ['anonymize', 'output']);
  const only = selectStages(plan, { only: 'anonymize' });
  assert.deepEqual(only.stages.map((s) => s.id), ['anonymize']);
  assert.equal(only.jobs, 2);
  assert.equal(selectStages(plan), plan);
  assert.throws(() => selectStages(plan, { from: 'nope' }), (e) => e instanceof UsageError && /stages: import, anonymize, output/.test(e.message));
  assert.throws(() => selectStages(plan, { from: 'output', only: 'output' }), UsageError);
});
