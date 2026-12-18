import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogDocument, readCatalog } from '../src/run-catalog.js';
import { sagaCatalog, sagaUsage, stepNames, stepParams, validateSagas, type SagaDef } from '../src/saga-define.js';
import { SagaError } from '../src/saga.js';

test('step ids and labels are derived and made unique', () => {
  const names = stepNames({
    id: 's',
    steps: [{ pipe: 'a' }, { pipe: 'a' }, { pipe: 'a', id: 'a-2' }, { pf: ['excel-pack', 'build'] }, { run: '/usr/bin/tar czf x.tgz y' }, { run: (() => 'x') as () => string }, { query: 'q', label: 'Q!' }],
  });
  assert.deepEqual(
    names.map((n) => n.id),
    ['a', 'a-3', 'a-2', 'pf-excel-pack-build', 'tar', 'run', 'q'],
  );
  assert.deepEqual(names.map((n) => n.label), ['a', 'a', 'a', 'pf excel-pack build', '/usr/bin/tar czf x.tgz y', 'command', 'Q!']);
});

test('stepParams maps the saga values onto the target and rejects unknown names and bad values', () => {
  const target = { month: { required: true }, n: { type: 'number' as const }, all: { type: 'boolean' as const } };
  assert.deepEqual(stepParams(target, undefined, { month: 'm', n: 2, other: 1 }, 'step'), { month: 'm', n: 2 });
  assert.deepEqual(stepParams(target, (p) => ({ month: `${p.month}!`, all: true }), { month: 'm' }, 'step'), { month: 'm!', all: true });
  assert.throws(() => stepParams(target, { zzz: 1 }, {}, 'step'), SagaError);
  assert.throws(() => stepParams(target, { n: 'x', month: 'm' }, {}, 'step'), /must be a number/);
  assert.throws(() => stepParams(target, {}, {}, 'step'), /--month is required/);
});

test('validateSagas and the catalog round trip', () => {
  const def: SagaDef = { summary: 'S', params: { month: {} }, stages: [{ id: 'a', limit: 2, steps: [{ pipe: 'p' }, { run: 'true', writes: false }] }, { id: 'b', steps: [{ pf: ['x'] }] }] };
  validateSagas('pkg', { go: def }, { pipes: { p: {} } }, ['p']);
  assert.throws(() => validateSagas('pkg', { go: { ...def, stages: [] } }, { pipes: { p: {} } }, []), /no stages/);
  assert.throws(() => validateSagas('pkg', { go: { ...def, stages: [{ id: 'a', limit: 0, steps: [{ pipe: 'p' }] }] } }, { pipes: { p: {} } }, []), /limit/);
  assert.equal(sagaUsage('pkg', 'go', def), 'pf pkg go [--month <month>] [--from <stage>] [--only <stage>] [--dry-run] [--yes]');
  const saga = sagaCatalog('pkg', 'go', def, () => null);
  assert.equal(saga.writes, true, 'the pf step writes');
  assert.equal(sagaCatalog('pkg', 'go', { ...def, stages: [{ id: 'a', steps: [{ pipe: 'p' }] }] }, () => null).writes, null, 'unknown while a pipe step is unknown');
  const text = JSON.stringify(catalogDocument('pipes', 'pkg', 'P', [], [saga]));
  const back = readCatalog(text)!;
  assert.deepEqual(back.sagas, [saga]);
  // A damaged saga entry is dropped, the rest is kept.
  const damaged = JSON.parse(text);
  damaged.sagas.push({ name: 5 }, { name: 'x', stages: [{ id: 'a', steps: [{ id: 'q', kind: 'weird' }] }] });
  assert.equal(readCatalog(JSON.stringify(damaged))!.sagas.length, 2);
  assert.equal(readCatalog(JSON.stringify(catalogDocument('pipes', 'pkg', 'P', [])))!.sagas.length, 0);
});
