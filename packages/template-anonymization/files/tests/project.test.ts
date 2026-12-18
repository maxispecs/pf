import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { describeEnd, isPfJob, parseProject, PROJECT_FILE, type DataJob } from '../src/project.js';

const SAMPLE = fs.readFileSync(fileURLToPath(new URL('../anon.project.json', import.meta.url)), 'utf8');

/** The sample project with a change applied to the parsed document. */
function parseWith(change?: (doc: any) => void): ReturnType<typeof parseProject> {
  const doc = JSON.parse(SAMPLE);
  change?.(doc);
  return parseProject(JSON.stringify(doc), '/project');
}

const refused = (change: (doc: any) => void, pattern: RegExp): void => {
  assert.throws(() => parseWith(change), (e: Error) => {
    assert.match(e.message, pattern);
    assert.ok(e.message.startsWith(`${PROJECT_FILE}: `), `the error names the file: ${e.message}`);
    return true;
  });
};

test('the sample project is valid', () => {
  const p = parseWith();
  assert.deepEqual(Object.keys(p.connections), ['source', 'staging', 'target', 'archive']);
  assert.deepEqual(Object.keys(p.jobs), ['import-users', 'import-orders', 'users', 'orders', 'orders-archive']);
  assert.deepEqual(p.sets.refresh!.stages, [{ id: 'stage-1', jobs: ['users', 'orders'] }]);
  assert.deepEqual((p.jobs.users as DataJob).tables, ['users']);
});

test('a typo in a key gets a guess and the JSON path', () => {
  refused((d) => { d.jobs.users.specs = d.jobs.users.spec; delete d.jobs.users.spec; }, /jobs\.users.*spec/);
});

test('a connection never holds a secret: an unknown key such as password is refused', () => {
  refused((d) => { d.connections.source.password = 'x'; }, /connections\.source.*password/);
  refused((d) => { d.connections.archive.secretAccessKey = 'x'; }, /connections\.archive.*secretAccessKey/);
});

test('a header is required and a newer version is refused', () => {
  refused((d) => { d.kind = 'something'; }, /kind/);
  refused((d) => { d.version = 2; }, /version/);
});

test('an end names a known connection', () => {
  refused((d) => { d.jobs.users.from.connection = 'nowhere'; }, /jobs\.users\.from\.connection.*nowhere/);
});

test('a job may not write where it reads', () => {
  refused((d) => { d.jobs.users.to = { connection: 'staging', key: '{table}.csv' }; }, /jobs\.users.*same place/);
  refused((d) => { d.jobs['orders-archive'].from = { connection: 'archive', key: 'orders.csv' }; }, /jobs\.orders-archive.*same place/);
});

test('two jobs of one stage may not write the same place', () => {
  refused((d) => { d.jobs.orders.tables = ['users']; }, /sets\.(refresh|full)\.stages\[\d\].*write the same place/);
});

test('paths stay inside the project and the bucket prefix', () => {
  refused((d) => { d.jobs['orders-archive'].to.key = '../escape.csv'; }, /key/);
  refused((d) => { d.jobs['orders-archive'].to.key = '/abs.csv'; }, /key/);
  refused((d) => { d.jobs.users.spec = '../outside.mxspec.json'; }, /spec/);
  refused((d) => { d.jobs.users.spec = 'specs/anonymize.json'; }, /\.mxspec\.json/);
  refused((d) => { d.connections.archive.prefix = 'no-slash'; }, /prefix/);
});

test('{table} only where the job names tables, and a job with several tables must use it', () => {
  refused((d) => { d.jobs['orders-archive'].to.key = '{table}.csv'; }, /\{table\}/);
  refused((d) => { d.jobs.users.to.key = '{name}.csv'; }, /placeholder|key/);
  refused((d) => {
    d.jobs.users.tables = ['users', 'orders'];
    d.jobs.users.from = { connection: 'archive', key: 'in/{table}.csv' };
    d.jobs.users.to = { connection: 'target', table: 'users' };
  }, /jobs\.users\.to\.table.*\{table\}/);
  const ok = parseWith((d) => {
    d.jobs.users.tables = ['users', 'orders'];
    d.jobs.users.from = { connection: 'archive', key: 'in/{table}.csv' };
    d.jobs.users.to = { connection: 'target' };
    delete d.jobs.orders;
    d.sets.refresh.stages = [['users']];
    d.sets.archive.stages = [['orders-archive']];
    d.sets.full.stages[1].jobs = ['users'];
    d.sets.full.stages[0].jobs = ['import-users'];
  });
  assert.deepEqual((ok.jobs.users as DataJob).tables, ['users', 'orders']);
});

test('a set names jobs that exist, once', () => {
  refused((d) => { d.sets.refresh.stages = [['users', 'nope']]; }, /nope/);
  refused((d) => { d.sets.refresh.stages = [['users'], ['users']]; }, /twice/);
  refused((d) => { d.sets.refresh.stages = []; }, /stages/);
});

test('describeEnd shows where an end points, with no secret', () => {
  const p = parseWith();
  assert.equal(describeEnd(p, (p.jobs['import-users'] as DataJob).from, 'users'), 'db source: users');
  assert.match(describeEnd(p, (p.jobs.users as DataJob).from, 'users'), /^file staging: .*users\.csv$/);
  assert.equal(describeEnd(p, (p.jobs['orders-archive'] as DataJob).to), 's3 archive: exports/orders.csv');
});

test('invalid JSON is an error that names the file', () => {
  assert.throws(() => parseProject('{', '/project'), /anon\.project\.json: .*not valid JSON/);
});

test('the sample run has three named stages: import, anonymize, output; ids are unique and checked', () => {
  const p = parseWith();
  assert.deepEqual(p.sets.full!.stages, [
    { id: 'import', label: 'Import the source tables', jobs: ['import-users', 'import-orders'] },
    { id: 'anonymize', label: 'Anonymize into the target', jobs: ['users', 'orders'] },
    { id: 'output', label: 'Output to the bucket', jobs: ['orders-archive'] },
  ]);
  refused((d) => { d.sets.full.stages[1].id = 'import'; }, /used twice/);
  refused((d) => { d.sets.full.stages[0].id = 'Bad Id'; }, /stage id/);
  refused((d) => { delete d.sets.full.stages[0].id; }, /id/);
  refused((d) => { d.sets.full.stages[0].lable = 'x'; }, /label/);
  refused((d) => { d.sets.full.stages[0].jobs = []; }, /non-empty list of job ids/);
  refused((d) => { d.sets.full.stages = [{ id: 'a', jobs: ['users'] }, ['users']]; }, /twice/);
  refused((d) => { d.sets.full.stages[0].label = ''; }, /label/);
});

test('a pf job runs a command: words, flags, no data keys, and it is not checked for write conflicts', () => {
  const p = parseWith((d) => {
    d.jobs.pack = { summary: 'Pack it', pf: ['excel-pack', 'build'], dry: true };
    d.jobs.zip = { pf: ['zip'], writes: false, yes: true };
    d.sets.full.stages.push({ id: 'ship', jobs: ['pack', 'zip'] });
  });
  const pack = p.jobs.pack!;
  assert.ok(isPfJob(pack));
  assert.deepEqual(pack, { id: 'pack', summary: 'Pack it', pf: ['excel-pack', 'build'], writes: true, dry: true, yes: false });
  assert.deepEqual(p.jobs.zip, { id: 'zip', pf: ['zip'], writes: false, dry: false, yes: true });
  refused((d) => { d.jobs.pack = { pf: [] }; }, /jobs\.pack\.pf.*words after "pf"/);
  refused((d) => { d.jobs.pack = { pf: ['a', ''] }; }, /jobs\.pack\.pf\[1\]/);
  refused((d) => { d.jobs.pack = { pf: ['a\nb'] }; }, /control characters/);
  refused((d) => { d.jobs.pack = { pf: 'make pack' }; }, /words after "pf"/);
  refused((d) => { d.jobs.pack = { pf: ['x'], from: { connection: 'source' } }; }, /jobs\.pack.*from/);
  refused((d) => { d.jobs.pack = { pf: ['x'], writes: 'no' }; }, /jobs\.pack\.writes.*true or false/);
});
