import assert from 'node:assert/strict';
import { test } from 'node:test';
import { overviewOf, parseOrigin, ToolsClient } from '../src/client.js';
import { MxError } from '../src/errors.js';
import { startFakeApi } from './fake-api.js';

test('an origin must be loopback http or https, and port 3477 is the studio', () => {
  assert.equal(parseOrigin('http://127.0.0.1:3474').origin, 'http://127.0.0.1:3474');
  assert.equal(parseOrigin('http://127.0.0.1:3474/').origin, 'http://127.0.0.1:3474');
  assert.throws(() => parseOrigin('http://example.com:3474'), (e: unknown) => e instanceof MxError && /localhost/.test(e.message));
  assert.throws(() => parseOrigin('http://127.0.0.1:3477'), (e: unknown) => e instanceof MxError && /3477/.test(e.message));
  assert.throws(() => parseOrigin('http://user:secret@127.0.0.1:3474'), (e: unknown) => e instanceof MxError && /user or password/.test(e.message));
});

test('the client sends the bearer token and reads the overview', async () => {
  const fake = await startFakeApi({ token: 'mxa_ok', write: true });
  try {
    const client = new ToolsClient(fake.origin, 'billing', 'mxa_ok');
    const overview = overviewOf(await client.call('get_project_overview', {}));
    assert.equal(overview.id, 'proj_1');
    assert.equal(overview.slug, 'billing');
    assert.equal((await client.catalog()).some((t) => t.name === 'save_entity'), true);
    const posted = fake.posts.find((p) => p.tool === 'get_project_overview');
    assert.ok(posted);
    assert.deepEqual(posted.body, {});
  } finally {
    await fake.close();
  }
});

test('a wrong token is refused and the error does not contain it', async () => {
  const fake = await startFakeApi({ token: 'mxa_ok' });
  try {
    const client = new ToolsClient(fake.origin, 'billing', 'mxa_nope');
    await assert.rejects(client.call('get_project_overview', {}), (e: unknown) => {
      assert.ok(e instanceof MxError);
      assert.equal(e.status, 401);
      assert.doesNotMatch(e.message, /mxa_nope/);
      return true;
    });
    assert.equal(fake.posts.length, 0);
  } finally {
    await fake.close();
  }
});
