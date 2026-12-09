import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jobsOf, planRun, UsageError } from '../src/plan.js';
import { parseProject } from '../src/project.js';

const project = parseProject(fs.readFileSync(fileURLToPath(new URL('../anon.project.json', import.meta.url)), 'utf8'), '/project');

test('a set is its stages, in order', () => {
  const plan = planRun(project, { set: 'refresh' });
  assert.deepEqual(plan.stages, [['users', 'orders']]);
  assert.equal(plan.jobs, 2);
  assert.deepEqual(jobsOf(plan), ['users', 'orders']);
});

test('one job is one stage of one job', () => {
  assert.deepEqual(planRun(project, { job: 'orders' }).stages, [['orders']]);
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
  plan.stages[0]!.push('x');
  assert.deepEqual(project.sets.refresh!.stages, [['users', 'orders']]);
});
