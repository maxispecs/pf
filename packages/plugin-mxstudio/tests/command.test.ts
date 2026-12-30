import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Context } from '@pulpfixer/kit/context';
import { mxCommand } from '../src/commands/mx.js';
import { getProject, loadProjects, projectsPath } from '../src/store.js';
import { startFakeApi } from './fake-api.js';

const TOKEN = 'mxa_command';
const ENV = 'MX_COMMAND_TOKEN';

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Capture the command's text. Binary writes are the test runner's process-isolation protocol and must pass through. */
function capture(stream: NodeJS.WriteStream, into: { text: string }): typeof process.stdout.write {
  const orig = stream.write.bind(stream);
  return ((s: string | Uint8Array, enc?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    if (typeof s !== 'string') return orig(s, enc as BufferEncoding, cb);
    into.text += s;
    const done = typeof enc === 'function' ? enc : cb;
    done?.();
    return true;
  }) as typeof process.stdout.write;
}

async function pf(args: string[]): Promise<Run> {
  const stdout = { text: '' };
  const stderr = { text: '' };
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  process.stdout.write = capture(process.stdout, stdout);
  process.stderr.write = capture(process.stderr, stderr);
  try {
    const code = await mxCommand.run({ cwd: process.cwd() } as Context, args);
    return { code, stdout: stdout.text, stderr: stderr.text };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

async function withHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mx-cmd-'));
  const prevHome = process.env.PF_HOME;
  const prevToken = process.env[ENV];
  process.env.PF_HOME = home;
  process.env[ENV] = TOKEN;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prevHome;
    if (prevToken === undefined) delete process.env[ENV];
    else process.env[ENV] = prevToken;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('usage errors exit 2, and a dry run writes nothing', () =>
  withHome(async () => {
    assert.equal((await pf(['nope'])).code, 2);
    assert.equal((await pf(['add'])).code, 2);
    assert.equal((await pf(['add', 'Billing', '--project', 'billing', '--secret-from', `env:${ENV}`])).code, 2);
    const dry = await pf(['add', 'billing', '--project', 'billing', '--secret-from', `env:${ENV}`, '--dry-run']);
    assert.equal(dry.code, 0);
    assert.match(dry.stderr, /would save billing/);
    assert.deepEqual(loadProjects(), {});
    const remote = await pf(['add', 'billing', '--project', 'billing', '--origin', 'http://example.com', '--secret-from', `env:${ENV}`]);
    assert.equal(remote.code, 1);
    assert.match(remote.stderr, /localhost/);
    assert.deepEqual(loadProjects(), {});
  }));

test('add stores the project id and not the token, and a second name for the same project is refused', () =>
  withHome(async () => {
    const fake = await startFakeApi({ token: TOKEN, write: true });
    try {
      const add = await pf(['add', 'billing', '--project', 'billing', '--origin', fake.origin, '--secret-from', `env:${ENV}`]);
      assert.equal(add.code, 0, add.stderr);
      assert.match(add.stderr, /saved billing: Billing \(billing\)/);
      assert.doesNotMatch(fs.readFileSync(projectsPath(), 'utf8'), /mxa_/);
      assert.equal(getProject('billing')?.projectId, 'proj_1');
      assert.equal(getProject('billing')?.scope, 'write');
      assert.equal(getProject('billing')?.origin, fake.origin);

      const listed = await pf(['list', '--json']);
      assert.equal(listed.code, 0);
      const doc = JSON.parse(listed.stdout) as { schema: number; projects: { name: string; scope: string }[] };
      assert.equal(doc.schema, 1);
      assert.equal(doc.projects[0]?.name, 'billing');
      assert.doesNotMatch(listed.stdout, /mxa_|token/);

      const again = await pf(['add', 'other', '--project', 'billing', '--origin', fake.origin, '--secret-from', `env:${ENV}`]);
      assert.equal(again.code, 1);
      assert.match(again.stderr, /already saved as "billing"/);
      assert.equal(getProject('other'), undefined);

      const entities = await pf(['entities', 'billing', '--json']);
      assert.equal(entities.code, 0);
      assert.equal(JSON.parse(entities.stdout).entities[0].name, 'User');

      const body = path.join(process.env.PF_HOME!, 'body.json');
      fs.writeFileSync(body, JSON.stringify({ name: 'Order' }));
      const dry = await pf(['call', 'billing', 'save_entity', '--body', body, '--dry-run']);
      assert.equal(dry.code, 0);
      assert.equal(fake.posts.some((p) => p.tool === 'save_entity'), false);
      const denied = await pf(['call', 'billing', 'save_entity', '--body', body]);
      assert.equal(denied.code, 1);
      assert.equal(fake.posts.some((p) => p.tool === 'save_entity'), false);
    } finally {
      await fake.close();
    }
  }));

test('a malformed projects file is reported and left as it is', () =>
  withHome(async () => {
    const file = projectsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    const listed = await pf([]);
    assert.equal(listed.code, 1);
    assert.match(listed.stderr, /not valid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  }));
