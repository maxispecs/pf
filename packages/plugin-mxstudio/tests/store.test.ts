import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MxError } from '../src/errors.js';
import { parseSecretRef } from '../src/secrets.js';
import { getProject, loadProjects, projectsPath, putProject, type MxProject } from '../src/store.js';

const TOKEN_REF = { from: 'env' as const, name: 'MX_TEST_TOKEN' };

function sample(origin = 'http://127.0.0.1:3474'): MxProject {
  return {
    origin,
    projectId: 'proj_1',
    slug: 'billing',
    name: 'Billing',
    description: 'Bills',
    scope: 'write',
    token: TOKEN_REF,
  };
}

async function withHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mx-store-'));
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('a missing projects file is empty, and a saved project keeps the token reference only', () =>
  withHome(async () => {
    assert.deepEqual(loadProjects(), {});
    putProject('billing', sample());
    assert.equal(getProject('billing')?.projectId, 'proj_1');
    assert.deepEqual(getProject('billing')?.token, TOKEN_REF);
    const text = fs.readFileSync(projectsPath(), 'utf8');
    assert.doesNotMatch(text, /mxa_/);
    assert.equal(fs.statSync(projectsPath()).mode & 0o777, 0o600);
    assert.equal(parseSecretRef('env:MX_TEST_TOKEN') && true, true);
  }));

test('the same origin and project id cannot be saved under two names', () =>
  withHome(async () => {
    putProject('billing', sample());
    assert.throws(() => putProject('other', sample()), (e: unknown) => e instanceof MxError && /already saved as "billing"/.test(e.message));
    assert.equal(getProject('other'), undefined);
    putProject('other', { ...sample(), projectId: 'proj_2', slug: 'other' });
    assert.equal(getProject('other')?.projectId, 'proj_2');
  }));

test('a malformed projects file is an error and is not replaced', () =>
  withHome(async () => {
    const file = projectsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    assert.throws(() => loadProjects(), (e: unknown) => e instanceof MxError && /not valid JSON/.test(e.message));
    assert.throws(() => putProject('billing', sample()), (e: unknown) => e instanceof MxError);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  }));

test('a name that fails the rule is refused', () =>
  withHome(async () => {
    assert.throws(() => putProject('Billing', sample()), (e: unknown) => e instanceof MxError && /not a project name/.test(e.message));
    assert.deepEqual(loadProjects(), {});
  }));
