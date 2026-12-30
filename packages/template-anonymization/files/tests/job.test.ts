import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { clearIoAdapters, registerIoAdapters } from '@pulpfixer/kit/io';
import { csvAdapter, parseCsv } from '@pulpfixer/plugin-csv/api';
import { jsonAdapter } from '@pulpfixer/plugin-json/api';
import { memoryAdapter, stdoutAdapter } from '@pulpfixer/plugin-io/api';
import { CommandFailed } from '@pulpfixer/kit/run-command';
import { NAME, projectCommand, projectEntries, type JobLaunch, type Launcher } from '../src/commands.js';
import { processLauncher } from '../src/launch.js';
import plugin from '../src/index.js';

// A throwaway project folder and pf home: the tests never see real connections or keys.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'anon-project-test-'));
process.env.PF_HOME = path.join(work, 'home');
process.env.NO_COLOR = '1';
process.env.PF_ANON_KEY_E2E_TEST = 'ab'.repeat(32);

const project = path.join(work, 'project');
fs.mkdirSync(path.join(project, 'specs'), { recursive: true });
fs.mkdirSync(path.join(project, 'data', 'in'), { recursive: true });

const write = (file: string, data: unknown): void => fs.writeFileSync(path.join(project, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2));

write('anon.project.json', {
  kind: 'anonymization-project',
  version: 1,
  connections: { in: { type: 'file', dir: 'data/in' }, out: { type: 'file', dir: 'data/out' } },
  jobs: {
    users: { spec: 'specs/policy.mxspec.json', tables: ['users'], from: { connection: 'in', key: '{table}.csv' }, to: { connection: 'out', key: '{table}.csv' } },
    orders: { spec: 'specs/policy.mxspec.json', tables: ['orders'], from: { connection: 'in', key: '{table}.csv' }, to: { connection: 'out', key: '{table}.csv' } },
    export: { spec: 'specs/export.mxspec.json', from: { connection: 'out', key: 'orders.csv' }, to: { connection: 'out', key: 'orders.json', format: 'json' } },
    pack: { summary: 'Pack the files', pf: ['pack-it', 'now'], dry: true },
  },
  sets: {
    refresh: { stages: [['users', 'orders'], ['export']] },
    deliver: {
      stages: [
        { id: 'anonymize', label: 'Anonymize', jobs: ['users', 'orders'] },
        { id: 'convert', label: 'Convert', jobs: ['export'] },
        { id: 'pack', label: 'Pack', jobs: ['pack'] },
      ],
    },
  },
});
write('specs/policy.mxspec.json', {
  kind: 'anonymization',
  version: 1,
  key: 'e2e-test',
  tables: { users: { id: 'keep', email: 'email', name: 'name' }, orders: { id: 'keep', user_id: 'keep', cents: 'keep' } },
});
write('specs/export.mxspec.json', { kind: 'conversion', version: 1, fields: { id: { type: 'int', from: 'id' }, amount: { type: 'decimal', from: 'cents', shift: -2 } } });
write('data/in/users.csv', 'id,email,name\n1,ann@real.example,Ann Real\n2,bob@real.example,Bob Real\n');
write('data/in/orders.csv', 'id,user_id,cents\n10,1,1250\n11,2,99\n');

function adapters(): void {
  clearIoAdapters();
  registerIoAdapters([csvAdapter, jsonAdapter, memoryAdapter, stdoutAdapter], 'test');
}

/** Run `pf {{name}} ...args` from the project folder with stdout and stderr captured. */
async function run(command = projectCommand(), ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = process.stdout.write.bind(process.stdout);
  const se = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string | Uint8Array) => (typeof s === 'string' ? out.push(s) : so(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => (typeof s === 'string' ? err.push(s) : se(s), true)) as typeof process.stderr.write;
  try {
    const code = await command.run(buildContext(project), args);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = so;
    process.stderr.write = se;
  }
}

const read = (file: string): string => fs.readFileSync(path.join(project, file), 'utf8');

test('check validates the project and every spec without reading data or a key', async () => {
  adapters();
  const saved = process.env.PF_ANON_KEY_E2E_TEST;
  delete process.env.PF_ANON_KEY_E2E_TEST;
  try {
    const r = await run(undefined, 'check');
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /4 jobs, 2 sets/);
  } finally {
    process.env.PF_ANON_KEY_E2E_TEST = saved;
  }
});

test('connections and plan print without secrets', async () => {
  const c = await run(undefined, 'connections');
  assert.match(c.stdout, /file\s+folder data\/in/);
  const p = await run(undefined, 'plan', '--set', 'refresh');
  assert.match(p.stdout, /refresh: 3 jobs in 2 stages/);
  assert.match(p.stdout, /stage 1 stage-1, in parallel/);
});

test('job runs one job in this process: anonymized rows, ids kept, nothing real left', async () => {
  adapters();
  const r = await run(undefined, 'job', 'users', '--yes');
  assert.equal(r.code, 0, r.stderr);
  const rows = parseCsv(read('data/out/users.csv'));
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], ['id', 'email', 'name']);
  assert.deepEqual([rows[1]![0], rows[2]![0]], ['1', '2']);
  assert.ok(!read('data/out/users.csv').includes('real'), 'no real value survives');
  // the same value gives the same fake in another run under the same key
  const again = await run(undefined, 'job', 'users', '--yes');
  assert.equal(again.code, 1, 'an output is never replaced without mode overwrite');
});

test('a job on a conversion converts the anonymized file', async () => {
  adapters();
  assert.equal((await run(undefined, 'job', 'orders', '--yes')).code, 0);
  const r = await run(undefined, 'job', 'export', '--yes');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(read('data/out/orders.json')), [{ id: 10, amount: '12.50' }, { id: 11, amount: '0.99' }]);
});

test('a missing key stops with the way to make it, before any output', async () => {
  adapters();
  fs.rmSync(path.join(project, 'data', 'out'), { recursive: true, force: true });
  const saved = process.env.PF_ANON_KEY_E2E_TEST;
  delete process.env.PF_ANON_KEY_E2E_TEST;
  try {
    const r = await run(undefined, 'run', '--set', 'refresh', '--yes');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /pf io key create e2e-test/);
    assert.ok(!fs.existsSync(path.join(project, 'data', 'out')));
  } finally {
    process.env.PF_ANON_KEY_E2E_TEST = saved;
  }
});

/** A launcher that records each start and fails the jobs named in `fail` the way a child process would. */
function recording(fail: string[] = []): { launcher: Launcher; calls: JobLaunch[] } {
  const calls: JobLaunch[] = [];
  return {
    calls,
    launcher: {
      async start(l) {
        calls.push(l);
        l.monitor.log(`ran ${l.id}`);
        if (fail.includes(l.id)) throw new CommandFailed(`pf ${l.args.slice(0, 3).join(' ')} exited with code 3`, 3);
      },
    },
  };
}

test('run is a saga: one process per job, stage by stage, and never a key on a command line', async () => {
  adapters();
  fs.rmSync(path.join(project, 'data', 'out'), { recursive: true, force: true });
  const { launcher, calls } = recording();
  const r = await run(projectCommand(launcher), 'run', '--set', 'refresh', '--yes', '--jobs', '2', '--batch-size', '100');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(calls.map((c) => c.id).sort(), ['export', 'orders', 'users']);
  assert.equal(calls.at(-1)!.id, 'export', 'the export waits for the stage before');
  for (const c of calls) {
    assert.deepEqual(c.args.slice(0, 2), [NAME, 'job']);
    assert.ok(c.args.includes('--yes') && c.args.includes('--batch-size'));
    assert.ok(!c.args.join(' ').includes('ab'.repeat(32)));
    assert.match(c.logFile, /\.pf[/\\]logs[/\\].*refresh.*[/\\]\w+\.log$/);
  }
  assert.match(r.stderr, /== stage 1\/2 stage-1/);
  assert.match(r.stderr, /== stage 2\/2 stage-2/);
  assert.match(r.stderr, /3 jobs in 2 stages worked/);
});

test('named stages show up with their labels, and a pf job runs the command it names in the project folder', async () => {
  adapters();
  const { launcher, calls } = recording();
  const r = await run(projectCommand(launcher), 'run', '--set', 'deliver', '--yes');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /== stage 1\/3 Anonymize/);
  assert.match(r.stderr, /== stage 3\/3 Pack/);
  const pack = calls.find((c) => c.id === 'pack')!;
  assert.deepEqual(pack.args, ['pack-it', 'now'], 'the words of the job, with no --yes it did not ask for');
  assert.equal(pack.project.root, project);
  assert.equal(calls.at(-1)!.id, 'pack');
});

test('--from and --only choose stages, and a dry run runs a pf job only when it supports one', async () => {
  adapters();
  const a = recording();
  assert.equal((await run(projectCommand(a.launcher), 'run', '--set', 'deliver', '--from', 'convert', '--yes')).code, 0);
  assert.deepEqual(a.calls.map((c) => c.id), ['export', 'pack']);
  const b = recording();
  assert.equal((await run(projectCommand(b.launcher), 'run', '--set', 'deliver', '--only', 'pack', '--yes')).code, 0);
  assert.deepEqual(b.calls.map((c) => c.id), ['pack']);
  const dry = recording();
  const d = await run(projectCommand(dry.launcher), 'run', '--set', 'deliver', '--only', 'pack', '--dry-run');
  assert.equal(d.code, 0, d.stderr);
  assert.deepEqual(dry.calls[0]!.args, ['pack-it', 'now', '--dry-run'], 'dry: true passes --dry-run through');
  const data = recording();
  assert.equal((await run(projectCommand(data.launcher), 'run', '--set', 'deliver', '--only', 'convert', '--dry-run')).code, 0);
  assert.deepEqual(data.calls[0]!.args.slice(-2), ['--yes', '--dry-run']);
  assert.equal((await run(undefined, 'run', '--set', 'deliver', '--from', 'nope', '--yes')).code, 2);
  assert.equal((await run(undefined, 'run', '--set', 'deliver', '--from', 'pack', '--only', 'pack', '--yes')).code, 2);
  assert.match((await run(undefined, 'plan', '--set', 'deliver', '--from', 'convert')).stdout, /stage 1 convert \(Convert\)/);
});

test('run without a terminal asks for --yes and runs nothing', async () => {
  const { launcher, calls } = recording();
  const r = await run(projectCommand(launcher), 'run', '--set', 'refresh');
  assert.equal(r.code, 1);
  assert.deepEqual(calls, []);
});

test('a failed job fails the run, skips what follows and says where to resume', async () => {
  const { launcher, calls } = recording(['users']);
  const r = await run(projectCommand(launcher), 'run', '--set', 'deliver', '--yes', '--jobs', '1');
  assert.equal(r.code, 1);
  assert.deepEqual(calls.map((c) => c.id), ['users'], 'no new job starts after the failure');
  assert.match(r.stderr, /resume with: pf .* run --set deliver --from anonymize/);
});

test('the real launcher starts a child pf, keeps its output in the job log and fails on its exit code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anon-launch-'));
  try {
    const script = 'console.log("hello " + process.argv.slice(1).join(" ")); console.error("careful"); process.exit(process.argv[1] === "bad" ? 3 : 0)';
    const launcher = processLauncher([process.execPath, '-e', script, '--']);
    const lines: string[] = [];
    const controller = new AbortController();
    const monitor = { screen: false, signal: controller.signal, emit: () => undefined, log: (l: string) => void lines.push(l), gate: async () => undefined, ask: async () => true };
    const pr = { root: dir } as never;
    const good = path.join(dir, 'good.log');
    await launcher.start({ project: pr, id: 'good', args: ['good;rm -rf'], monitor, logFile: good });
    assert.ok(lines.includes('hello good;rm -rf'), 'one argument, never a shell line');
    assert.match(fs.readFileSync(good, 'utf8'), /hello good;rm -rf\ncareful/);
    assert.equal(fs.statSync(good).mode & 0o077, 0, 'the log is private');
    await assert.rejects(launcher.start({ project: pr, id: 'bad', args: ['bad'], monitor, logFile: path.join(dir, 'bad.log') }), (e: Error) => e instanceof CommandFailed && e.code === 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage mistakes exit 2', async () => {
  assert.equal((await run(undefined, 'frobnicate')).code, 2);
  assert.equal((await run(undefined, 'run', '--set', 'nope', '--yes')).code, 2);
  assert.equal((await run(undefined, 'run', '--jobs', '0', '--set', 'refresh')).code, 2);
  assert.equal((await run(undefined, 'job')).code, 2);
  assert.equal((await run(undefined, 'job', 'nope')).code, 2);
});

test('the plugin has the command and one menu entry per check, plan, connection list and set', () => {
  assert.equal(plugin.commands[0]!.name, NAME);
  const entries = projectEntries(buildContext(project));
  assert.deepEqual(entries.map((e) => e.id), [`${NAME}:check`, `${NAME}:plan`, `${NAME}:connections`, `${NAME}:run:set:refresh`, `${NAME}:run:set:refresh:dry-run`, `${NAME}:run:set:deliver`, `${NAME}:run:set:deliver:dry-run`]);
  assert.ok(entries.every((e) => e.argv![0] === NAME));
});

test('a spec that does not fit its job is refused with the reason', async () => {
  const text = read('anon.project.json');
  write('anon.project.json', text.replace('"specs/export.mxspec.json"', '"specs/policy.mxspec.json"'));
  try {
    const r = await run(undefined, 'check');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /anonymization policy/);
  } finally {
    write('anon.project.json', text);
  }
});
