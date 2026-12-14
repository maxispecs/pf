import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mountCandidates, suggestMountName } from '../src/candidates.js';
import { findMount, loadMounts, mountDir, MountError, removeMount, saveMount, validateMount, type MountDef } from '../src/config.js';
import { mountArgv, mountEnv, mountedAt, parseMounts, remoteSpec, unmountArgvs } from '../src/rclone.js';
import { mountDown, mountStatus, mountUp, type MountDeps } from '../src/service.js';

const def: MountDef = { name: 'exchange', bucket: 'my-exchange', prefix: 'team/', profile: 'work', region: 'eu-west-1', readOnly: true };

function withHome<T>(fn: (home: string) => T): T {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mount-'));
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    return fn(home);
  } finally {
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
}

test('remoteSpec is a connection string with no secret', () => {
  assert.equal(remoteSpec(def), ':s3,provider=AWS,env_auth=true,region=eu-west-1:my-exchange/team');
  assert.equal(remoteSpec({ bucket: 'abc', prefix: '' }), ':s3,provider=AWS,env_auth=true:abc');
});

test('remoteSpec refuses parts that would end a section of the connection string', () => {
  assert.throws(() => remoteSpec({ bucket: 'abc', prefix: 'a:b/' }), MountError);
  assert.throws(() => remoteSpec({ bucket: 'abc', prefix: 'a,b/' }), MountError);
  assert.throws(() => remoteSpec({ bucket: 'abc', prefix: '../x/' }), MountError);
  assert.throws(() => remoteSpec({ bucket: 'Bad:Bucket', prefix: '' }), MountError);
  assert.throws(() => remoteSpec({ bucket: 'abc', prefix: '', region: 'eu,west' }), MountError);
});

test('mountArgv: nfsmount, volume name, read-only by default, folder checked', () => {
  const argv = mountArgv(def, '/Users/w/mnt/exchange');
  assert.deepEqual(argv.slice(0, 4), ['rclone', 'nfsmount', ':s3,provider=AWS,env_auth=true,region=eu-west-1:my-exchange/team', '/Users/w/mnt/exchange']);
  assert.ok(argv.includes('--read-only'));
  assert.deepEqual(argv.slice(argv.indexOf('--volname'), argv.indexOf('--volname') + 2), ['--volname', 'exchange']);
  assert.ok(argv.includes('--daemon'));
  assert.ok(!mountArgv({ ...def, readOnly: false }, '/x/y').includes('--read-only'));
  assert.throws(() => mountArgv(def, '-rf'), MountError);
});

test('mountEnv selects the profile and drops other credentials', () => {
  const env = mountEnv(def, { PATH: '/bin', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 's', AWS_PROFILE: 'other', AWS_SESSION_TOKEN: 't' });
  assert.equal(env.AWS_PROFILE, 'work');
  assert.equal(env.AWS_REGION, 'eu-west-1');
  assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.AWS_SESSION_TOKEN, undefined);
  assert.equal(env.PATH, '/bin');
  assert.throws(() => mountEnv({ profile: '-x' }, {}), MountError);
});

test('unmountArgvs per platform', () => {
  assert.deepEqual(unmountArgvs('/m/x', 'darwin'), [['diskutil', 'unmount', '/m/x'], ['umount', '/m/x']]);
  assert.deepEqual(unmountArgvs('/m/x', 'linux'), [['fusermount', '-u', '/m/x'], ['umount', '/m/x']]);
  assert.throws(() => unmountArgvs('-f', 'darwin'), MountError);
});

test('parseMounts reads macOS and Linux output', () => {
  const text = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    'localhost:/ on /Users/w/mnt/my exchange (nfs, nodev, nosuid, mounted by w)',
    'remote: on /home/w/mnt/x type fuse.rclone (rw,nosuid,nodev,relatime)',
    'not a mount line',
  ].join('\n');
  const points = parseMounts(text);
  assert.equal(points.length, 3);
  assert.deepEqual(points[1], { source: 'localhost:/', dir: '/Users/w/mnt/my exchange', type: 'nfs' });
  assert.deepEqual(points[2], { source: 'remote:', dir: '/home/w/mnt/x', type: 'fuse.rclone' });
  assert.ok(mountedAt(points, '/Users/w/mnt/my exchange'));
  assert.equal(mountedAt(points, '/Users/w/mnt/other'), undefined);
});

test('validateMount normalizes and refuses bad values', () => {
  const ok = validateMount({ name: 'docs', bucket: 'my-bucket', prefix: '/reports', profile: 'work' });
  assert.deepEqual(ok, { name: 'docs', bucket: 'my-bucket', prefix: 'reports/', profile: 'work', readOnly: true });
  assert.throws(() => validateMount({ name: 'Docs', bucket: 'my-bucket', profile: 'work' }), /name/);
  assert.throws(() => validateMount({ name: 'docs', bucket: 'B', profile: 'work' }), /bucket/);
  assert.throws(() => validateMount({ name: 'docs', bucket: 'my-bucket', profile: '--x' }), /profile/);
  assert.throws(() => validateMount({ name: 'docs', bucket: 'my-bucket', profile: 'work', region: 'moon' }), /region/);
  assert.throws(() => validateMount({ name: 'docs', bucket: 'my-bucket', profile: 'work', dir: 'relative' }), /dir/);
  assert.equal(validateMount({ name: 'docs', bucket: 'my-bucket', profile: 'work', readOnly: false }).readOnly, false);
});

test('mountDir: own folder, PF_MOUNT_DIR, else ~/mnt', () => {
  assert.equal(mountDir({ name: 'a', dir: '/x/y' }, {}, '/home/u'), '/x/y');
  assert.equal(mountDir({ name: 'a' }, { PF_MOUNT_DIR: '/vol' }, '/home/u'), '/vol/a');
  assert.equal(mountDir({ name: 'a' }, { PF_MOUNT_DIR: 'relative' }, '/home/u'), path.join('/home/u', 'mnt', 'a'));
  assert.equal(mountDir({ name: 'a' }, {}, '/home/u'), path.join('/home/u', 'mnt', 'a'));
});

test('saved mounts round-trip and keep entries that do not validate', () =>
  withHome((home) => {
    assert.deepEqual(loadMounts(), { mounts: [], problems: [] });
    assert.equal(saveMount(def), true);
    assert.equal(saveMount({ ...def, name: 'docs', bucket: 'docs-bucket', prefix: '', readOnly: false }), true);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) as { plugins: { mount: { mounts: Record<string, Record<string, unknown>> } } };
    assert.equal(cfg.plugins.mount.mounts.exchange!.profile, 'work');
    assert.equal(Object.hasOwn(cfg.plugins.mount.mounts.exchange!, 'name'), false, 'the name is the key');
    assert.deepEqual(
      loadMounts().mounts.map((m) => m.name),
      ['docs', 'exchange'],
    );
    assert.deepEqual(findMount('docs'), { name: 'docs', bucket: 'docs-bucket', prefix: '', profile: 'work', region: 'eu-west-1', readOnly: false });

    // a hand-edited bad entry is reported, and survives a save and a remove of another
    cfg.plugins.mount.mounts.broken = { bucket: 'X', profile: 'p' };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg));
    assert.equal(loadMounts().problems[0]!.name, 'broken');
    saveMount({ ...def, name: 'third' });
    assert.equal(removeMount('docs'), true);
    assert.equal(removeMount('docs'), false);
    const after = loadMounts();
    assert.deepEqual(after.mounts.map((m) => m.name), ['exchange', 'third']);
    assert.equal(after.problems.length, 1);
  }));

test('candidates: exchange bucket first, then registered, then AWS profiles, no duplicate profile', () => {
  const list = mountCandidates({
    exchange: { bucket: 'ex-bucket', profile: 'exchange', prefix: 'in/', region: 'us-east-1' },
    aws: [
      { name: 'exchange', kind: 'sso' },
      { name: 'dev', kind: 'sso', region: 'eu-west-1' },
      { name: 'prod', kind: 'role' },
    ],
    registered: { shop: { aws: { profile: 'prod' } } },
  });
  assert.deepEqual(list.map((c) => [c.source, c.profile]), [['exchange', 'exchange'], ['registered', 'prod'], ['aws', 'dev']]);
  assert.equal(list[0]!.bucket, 'ex-bucket');
  assert.equal(list[0]!.prefix, 'in/');
  assert.equal(list[2]!.bucket, undefined);

  const noExchange = mountCandidates({ exchange: { profile: 'exchange', prefix: '' }, aws: [{ name: 'exchange', kind: 'other' }], registered: {} });
  assert.deepEqual(noExchange.map((c) => c.source), ['aws']);
});

test('suggestMountName gives valid, unused names', () => {
  assert.equal(suggestMountName({ source: 'exchange', profile: 'x', bucket: 'b' }, []), 'exchange');
  assert.equal(suggestMountName({ source: 'exchange', profile: 'x', bucket: 'b' }, ['exchange']), 'exchange-2');
  assert.equal(suggestMountName({ source: 'aws', profile: 'Work_Account.1' }, []), 'work-account-1');
  assert.equal(suggestMountName({ source: 'aws', profile: '123' }, []), 's3-123');
  assert.equal(suggestMountName({ source: 'aws', profile: '___' }, []), 's3');
});

/** A fake machine: records the commands, mounts on success. */
function fake(over: Partial<MountDeps> = {}): { deps: MountDeps; ran: { argv: string[]; env: NodeJS.ProcessEnv; dryRun: boolean }[]; points: { source: string; dir: string; type: string }[]; made: string[] } {
  const ran: { argv: string[]; env: NodeJS.ProcessEnv; dryRun: boolean }[] = [];
  const points: { source: string; dir: string; type: string }[] = [];
  const made: string[] = [];
  const deps: MountDeps = {
    platform: 'darwin',
    env: { PATH: '/bin', PF_MOUNT_DIR: '/vol' },
    hasRclone: () => true,
    awsProfiles: () => ['work'],
    mounts: () => points,
    async run(argv, env, dryRun) {
      ran.push({ argv, env, dryRun });
      if (!dryRun && argv[0] === 'rclone') points.push({ source: 'localhost:/', dir: argv[3]!, type: 'nfs' });
      if (!dryRun && (argv[0] === 'diskutil' || argv[0] === 'umount')) points.splice(0, points.length);
      return 0;
    },
    folder: () => 'missing',
    makeDir: (d) => void made.push(d),
    ...over,
  };
  return { deps, ran, points, made };
}

test('mountUp makes the folder, runs rclone with the profile, and notices a mount that is already up', async () => {
  const { deps, ran, made } = fake();
  const r = await mountUp(def, deps);
  assert.equal(r.state, 'mounted');
  assert.equal(r.dir, '/vol/exchange');
  assert.deepEqual(made, ['/vol/exchange']);
  assert.equal(ran.length, 1);
  assert.equal(ran[0]!.argv[1], 'nfsmount');
  assert.equal(ran[0]!.env.AWS_PROFILE, 'work');
  assert.deepEqual(r.warnings, []);
  assert.equal((await mountUp(def, deps)).state, 'already');
  assert.equal(ran.length, 1, 'nothing runs for a mount that is up');
});

test('mountUp --dry-run runs nothing and creates nothing', async () => {
  const { deps, ran, made } = fake();
  const r = await mountUp(def, deps, { dryRun: true });
  assert.equal(r.state, 'dry-run');
  assert.equal(ran[0]!.dryRun, true);
  assert.deepEqual(made, []);
});

test('mountUp refuses: other systems, no rclone, a busy folder, a failing rclone; warns about an unknown profile', async () => {
  await assert.rejects(mountUp(def, fake({ platform: 'linux' }).deps), /macOS only/);
  await assert.rejects(mountUp(def, fake({ hasRclone: () => false }).deps), /rclone is not installed/);
  const noRclone = await mountUp(def, fake({ hasRclone: () => false }).deps, { dryRun: true });
  assert.equal(noRclone.state, 'dry-run');
  assert.match(noRclone.warnings[0]!, /rclone is not installed/);
  await assert.rejects(mountUp(def, fake({ folder: () => 'busy' }).deps), /not empty/);
  await assert.rejects(mountUp(def, fake({ folder: () => 'file' }).deps), /is a file/);
  await assert.rejects(mountUp(def, fake({ run: async () => 3 }).deps), /exited with 3/);
  const r = await mountUp({ ...def, profile: 'other' }, fake().deps);
  assert.match(r.warnings[0]!, /"other" is not in ~\/\.aws\/config/);
});

test('mountDown unmounts, and says so when nothing is mounted', async () => {
  const { deps, ran } = fake();
  assert.equal((await mountDown(def, deps)).state, 'not-mounted');
  assert.equal(ran.length, 0);
  await mountUp(def, deps);
  const r = await mountDown(def, deps);
  assert.equal(r.state, 'unmounted');
  assert.deepEqual(ran.at(-1)!.argv, ['diskutil', 'unmount', '/vol/exchange']);
});

test('mountDown tries the next command, then fails with a hint', async () => {
  const f = fake();
  await mountUp(def, f.deps);
  const codes = new Map([['diskutil', 1]]);
  const deps: MountDeps = { ...f.deps, run: async (argv, env, dry) => (codes.get(argv[0]!) ?? (await f.deps.run(argv, env, dry))) };
  assert.equal((await mountDown(def, deps)).state, 'unmounted');

  const stuck = fake();
  await mountUp(def, stuck.deps);
  const failing: MountDeps = { ...stuck.deps, run: async () => 1 };
  await assert.rejects(mountDown(def, failing), (e: unknown) => e instanceof MountError && /diskutil unmount force/.test(e.hint ?? ''));
});

test('mountStatus reports each mount by its folder', async () => {
  const { deps } = fake();
  const other: MountDef = { ...def, name: 'docs', dir: '/elsewhere/docs' };
  await mountUp(def, deps);
  assert.deepEqual(mountStatus([def, other], deps), [
    { name: 'exchange', dir: '/vol/exchange', mounted: true },
    { name: 'docs', dir: '/elsewhere/docs', mounted: false },
  ]);
});
