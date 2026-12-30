import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Context } from '@pulpfixer/kit/context';
import { createMountCommand } from '../src/commands/mount.js';
import { loadMounts } from '../src/config.js';
import type { MountPoint } from '../src/rclone.js';
import type { MountDeps } from '../src/service.js';

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  ran: string[][];
}

/** Run `pf mount <args>` against a fake machine and a fresh pf home. Not a terminal, so nothing is asked. */
async function pf(args: string[], opts: { points?: MountPoint[]; rclone?: boolean } = {}): Promise<Run> {
  const points = opts.points ?? [];
  const ran: string[][] = [];
  const deps: MountDeps = {
    platform: 'darwin',
    env: { PATH: '/bin', PF_MOUNT_DIR: '/vol' },
    hasRclone: () => opts.rclone ?? true,
    awsProfiles: () => ['work'],
    mounts: () => points,
    async run(argv, _env, dryRun) {
      if (!dryRun) {
        ran.push(argv);
        if (argv[0] === 'rclone') points.push({ source: 'localhost:/', dir: argv[3]!, type: 'nfs' });
        else points.splice(0, points.length);
      }
      return 0;
    },
    folder: () => 'missing',
    makeDir: () => undefined,
  };
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  process.stdout.write = ((s: string | Uint8Array) => ((stdout += String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => ((stderr += String(s)), true)) as typeof process.stderr.write;
  try {
    const code = await createMountCommand(() => deps).run({ cwd: process.cwd() } as Context, args);
    return { code, stdout, stderr, ran };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mount-cmd-'));
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
}

test('add needs its values without a terminal, then saves, and list --json shows the mount', () =>
  withHome(async () => {
    assert.equal((await pf(['add'])).code, 2);
    assert.equal((await pf(['add', 'docs', '--bucket', 'docs-bucket'])).code, 2, 'the profile is missing');
    assert.equal((await pf(['add', 'Docs', '--bucket', 'docs-bucket', '--profile', 'work'])).code, 2, 'bad name');

    const dry = await pf(['add', 'docs', '--bucket', 'docs-bucket', '--profile', 'work', '--dry-run']);
    assert.equal(dry.code, 0);
    assert.deepEqual(loadMounts().mounts, [], 'a dry run saves nothing');

    const add = await pf(['add', 'docs', '--bucket', 'docs-bucket', '--profile', 'work', '--prefix', 'reports', '--region', 'eu-west-1']);
    assert.equal(add.code, 0);
    assert.match(add.stderr, /saved docs: docs-bucket\/reports\/ with profile work in eu-west-1, read-only, at \/vol\/docs/);

    const list = JSON.parse((await pf(['list', '--json'])).stdout) as { schema: number; mounts: { name: string; dir: string; mounted: boolean; readOnly: boolean; prefix: string }[] };
    assert.equal(list.schema, 1);
    assert.deepEqual(list.mounts.map((m) => [m.name, m.dir, m.mounted, m.readOnly, m.prefix]), [['docs', '/vol/docs', false, true, 'reports/']]);
    assert.equal(JSON.stringify(list).includes('secret'), false);

    const again = await pf(['add', 'docs', '--bucket', 'docs-bucket', '--profile', 'work', '--write']);
    assert.match(again.stderr, /updated docs/);
    assert.equal(loadMounts().mounts[0]!.readOnly, false);
  }));

test('up and down by name, all mounts when none is named, and an unknown name', () =>
  withHome(async () => {
    await pf(['add', 'docs', '--bucket', 'docs-bucket', '--profile', 'work']);
    await pf(['add', 'logs', '--bucket', 'logs-bucket', '--profile', 'work']);
    const points: MountPoint[] = [];

    assert.equal((await pf(['up', 'nope'], { points })).code, 2);
    const dry = await pf(['up', 'docs', '--dry-run'], { points });
    assert.equal(dry.code, 0);
    assert.deepEqual(dry.ran, []);
    assert.match(dry.stderr, /would mount docs at \/vol\/docs with AWS_PROFILE=work/);

    const one = await pf(['up', 'docs'], { points });
    assert.equal(one.code, 0);
    assert.equal(one.ran.length, 1);
    assert.match(one.stderr, /docs mounted at \/vol\/docs \(read-only\)/);

    const rest = await pf(['up'], { points });
    assert.equal(rest.code, 0);
    assert.deepEqual(rest.ran.map((a) => a[2]), [':s3,provider=AWS,env_auth=true:logs-bucket'], 'only the one that was down');

    const status = JSON.parse((await pf(['status', '--json'], { points })).stdout) as { rclone: boolean; mounts: { name: string; mounted: boolean }[] };
    assert.equal(status.rclone, true);
    assert.deepEqual(status.mounts.map((m) => [m.name, m.mounted]), [['docs', true], ['logs', true]]);

    const down = await pf(['down', 'docs'], { points });
    assert.equal(down.code, 0);
    assert.deepEqual(down.ran[0], ['diskutil', 'unmount', '/vol/docs']);
    assert.equal((await pf(['down'], { points: [] })).stderr.includes('nothing is mounted'), true);
  }));

test('up without rclone fails with the install hint', () =>
  withHome(async () => {
    await pf(['add', 'docs', '--bucket', 'docs-bucket', '--profile', 'work']);
    const r = await pf(['up', 'docs'], { rclone: false });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /rclone is not installed/);
    assert.match(r.stderr, /brew install rclone/);
  }));

test('rm refuses a mounted mount, removes an unmounted one, and reports an unknown one', () =>
  withHome(async () => {
    await pf(['add', 'docs', '--bucket', 'docs-bucket', '--profile', 'work']);
    const points: MountPoint[] = [{ source: 'localhost:/', dir: '/vol/docs', type: 'nfs' }];
    const busy = await pf(['rm', 'docs'], { points });
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, /still mounted/);
    assert.equal(loadMounts().mounts.length, 1);
    assert.equal((await pf(['rm', 'docs'])).code, 0);
    assert.equal(loadMounts().mounts.length, 0);
    assert.equal((await pf(['rm', 'docs'])).code, 1);
    assert.equal((await pf(['rm'])).code, 2);
    assert.equal((await pf(['bogus'])).code, 2);
  }));
