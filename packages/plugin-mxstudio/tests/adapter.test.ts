import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { IoContext, Row } from '@pulpfixer/kit/io';
import { mxAdapter } from '../src/adapter.js';
import { MxError } from '../src/errors.js';
import { saveCall } from '../src/resources.js';
import { putProject, type MxProject } from '../src/store.js';
import { startFakeApi, type FakeApi } from './fake-api.js';

const TOKEN = 'mxa_adapter';

function io(dryRun = false): IoContext {
  return { ctx: { cwd: process.cwd() } as IoContext['ctx'], dryRun, log() {}, batchSize: 10 };
}

async function withProject(scope: 'read' | 'write', fn: (fake: FakeApi) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mx-adapter-'));
  const prevHome = process.env.PF_HOME;
  const prevToken = process.env.MX_ADAPTER_TOKEN;
  process.env.PF_HOME = home;
  process.env.MX_ADAPTER_TOKEN = TOKEN;
  const fake = await startFakeApi({ token: TOKEN, write: scope === 'write' });
  const project: MxProject = {
    origin: fake.origin,
    projectId: 'proj_1',
    slug: 'billing',
    name: 'Billing',
    description: 'Bills',
    scope,
    token: { from: 'env', name: 'MX_ADAPTER_TOKEN' },
  };
  try {
    putProject('billing', project);
    await fn(fake);
  } finally {
    await fake.close();
    if (prevHome === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prevHome;
    if (prevToken === undefined) delete process.env.MX_ADAPTER_TOKEN;
    else process.env.MX_ADAPTER_TOKEN = prevToken;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function collect(config: { project: string; resource: 'entity' | 'domain' | 'store' }): Promise<Row[]> {
  if (!mxAdapter.source) throw new Error('no source');
  const src = await mxAdapter.source(config, io());
  const rows: Row[] = [];
  for await (const batch of src.batches()) rows.push(...batch);
  await src.close();
  return rows;
}

test('a source lists entities, and a sink posts save_entity only when the pipe commits', () =>
  withProject('write', async (fake) => {
    const rows = await collect({ project: 'billing', resource: 'entity' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.name, 'User');
    assert.equal(rows[0]!.storeId, null);
    assert.equal(rows[0]!.fieldCount, 1);
    assert.equal((await collect({ project: 'billing', resource: 'domain' }))[0]!.name, 'Core');
    assert.equal((await collect({ project: 'billing', resource: 'store' }))[0]!.provider, 'postgres');

    if (!mxAdapter.sink) throw new Error('no sink');
    const before = fake.posts.length;
    const dry = await mxAdapter.sink({ project: 'billing', resource: 'entity' }, io(true));
    await dry.write([{ name: 'Order' }]);
    await dry.close(true);
    const dropped = await mxAdapter.sink({ project: 'billing', resource: 'entity' }, io());
    await dropped.write([{ name: 'Order' }]);
    await dropped.close(false);
    assert.equal(fake.posts.length, before, 'a dry run and a failed pipe post nothing');

    const sink = await mxAdapter.sink({ project: 'billing', resource: 'entity' }, io());
    await sink.write([{ name: 'Order', description: null, domainId: null }]);
    await sink.write([{ name: 'Line', storeId: 'sto_main' }]);
    await sink.close(true);
    const saves = fake.posts.slice(before);
    assert.deepEqual(
      saves.map((p) => p.tool),
      ['get_project_overview', 'save_entity', 'save_store_table'],
    );
    assert.deepEqual(saves[1]!.body, { name: 'Order', domainId: null });
    assert.deepEqual(saves[2]!.body, { name: 'Line', storeId: 'sto_main' });
  }));

test('a read token fails before any request', () =>
  withProject('read', async (fake) => {
    if (!mxAdapter.sink) throw new Error('no sink');
    await assert.rejects(() => mxAdapter.sink!({ project: 'billing', resource: 'entity' }, io()), (e: unknown) => e instanceof MxError && /read-only/.test(e.message));
    assert.equal(fake.posts.length, 0);
  }));

test('saveCall creates without an id and updates with one', () => {
  assert.deepEqual(saveCall('entity', { name: 'Order', storeId: null, description: null }), { tool: 'save_entity', body: { name: 'Order' } });
  assert.equal(saveCall('entity', { id: 'ent_user', name: 'User' }).tool, 'save_entity');
  assert.equal(saveCall('entity-field', { entityId: 'ent_user', name: 'email', type: 'string' }).tool, 'save_entity_field');
  assert.throws(() => saveCall('entity', { storeId: null }), /needs name/);
});
