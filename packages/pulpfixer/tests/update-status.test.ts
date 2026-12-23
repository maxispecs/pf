import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { updateStatusCommand } from '../src/commands/update.js';
import { updateStatus } from '../src/update/check.js';

test('updateStatus compares the running pf with the latest one', () => {
  assert.deepEqual(updateStatus('2.15.0', '2.16.0', 1000), { schema: 1, current: '2.15', latest: '2.16', available: true, checkedAt: 1000 });
  assert.equal(updateStatus('2.16.0', '2.16.0').available, false);
  // a pf newer than the registry (a checkout) is not "behind"
  assert.equal(updateStatus('2.17.0', '2.16.0').available, false);
  // nothing known: no update, and the reason is kept
  assert.deepEqual(updateStatus('2.15.0', undefined, undefined, 'registry unreachable'), { schema: 1, current: '2.15', available: false, error: 'registry unreachable' });
});

/** Run `fn` with PF_HOME in a temp folder holding `state.json`, and collect stdout. */
function withState(state: object | null, fn: () => number): { code: number; out: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-upd-'));
  if (state) fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(state));
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  const orig = process.stdout.write;
  const chunks: string[] = [];
  (process.stdout as { write: unknown }).write = (c: string) => (chunks.push(String(c)), true);
  try {
    return { code: fn(), out: chunks.join('') };
  } finally {
    (process.stdout as { write: unknown }).write = orig;
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
}

test('pf update --status --cached --json reads the last answer and never asks the registry', () => {
  const { code, out } = withState({ checkedAt: 5000, latest: '3.0.0' }, () => updateStatusCommand('2.15.0', { cached: true, json: true }));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), { schema: 1, current: '2.15', latest: '3.0', available: true, checkedAt: 5000 });
});

test('--cached with no earlier check says there is no update (and no error)', () => {
  const { code, out } = withState(null, () => updateStatusCommand('2.15.0', { cached: true, json: true }));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), { schema: 1, current: '2.15', available: false });
});

test('the text form says which version is available, or that pf is the latest', () => {
  const newer = withState({ latest: '9.0.0' }, () => updateStatusCommand('2.15.0', { cached: true, json: false }));
  assert.match(newer.out, /v9\.0 is available \(you have v2\.15\)/);
  const same = withState({ latest: '2.15.0' }, () => updateStatusCommand('2.15.0', { cached: true, json: false }));
  assert.match(same.out, /pf v2\.15 is the latest/);
});
