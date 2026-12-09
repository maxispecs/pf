import os from 'node:os';
import path from 'node:path';
import type { Context } from '@pulpfixer/kit/context';
import type { Command, Entry } from '@pulpfixer/kit/types';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { definePipes, readKey } from '@pulpfixer/plugin-io/api';
import { endRef, ensureOutputDirs, jobPipe, loadJobSpec } from './job.js';
import { jobsOf, planRun, UsageError, type Plan } from './plan.js';
import { describeEnd, loadProject, PROJECT_FILE, type Project } from './project.js';
import { runStages, spawnJobs, type JobResult, type StartJob } from './runner.js';

/** The command and the folder name of this project: `pf {{name}} ...`. */
export const NAME = '{{name}}';
export const SUMMARY = '{{summary}}';

const USAGE = `Usage:
  pf ${NAME} check                                  validate the project and every spec it uses (reads no data and no key)
  pf ${NAME} connections                            the connections and what they point at
  pf ${NAME} plan [--set <name> | --job <id>]       the stages a run would go through
  pf ${NAME} run [--set <name> | --job <id>] [--jobs <n>] [--dry-run] [--yes] [--batch-size <n>]
                                                  run the jobs, the jobs of a stage in parallel processes
  pf ${NAME} job <id> [--dry-run] [--yes] [--batch-size <n>]
                                                  one job in this process (what run starts for each job)`;

const say = (line: string): void => void process.stderr.write(`${line}\n`);
const out = (line: string): void => void process.stdout.write(`${line}\n`);

/** Print what went wrong and the exit code: 2 for a wrong request, 1 for everything else. */
function failWith(e: unknown): number {
  const message = e instanceof Error ? e.message : String(e);
  const hint = (e as { hint?: unknown } | null)?.hint;
  say(`error: ${message}`);
  if (typeof hint === 'string') say(`  ${hint}`);
  return e instanceof UsageError ? 2 : 1;
}

const usageError = (message: string): number => (say(`error: ${message}\n${USAGE}`), 2);

/** The most jobs that run at once unless `--jobs` says otherwise. */
export const defaultJobs = (): number => Math.min(4, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);

function wholeNumber(raw: string | undefined, flag: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new UsageError(`${flag} must be a whole number from 1 to ${max} (got "${raw}")`);
  return n;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

function describePlan(project: Project, plan: Plan, limit: number): string[] {
  const lines = [`${plan.label}: ${plan.jobs} job${plan.jobs === 1 ? '' : 's'} in ${plan.stages.length} stage${plan.stages.length === 1 ? '' : 's'}, up to ${limit} at once`];
  plan.stages.forEach((stage, i) => {
    lines.push(`  stage ${i + 1}${stage.length > 1 ? ' (in parallel)' : ''}`);
    for (const id of stage) {
      const job = project.jobs[id]!;
      const tables = job.tables ? ` [${job.tables.join(', ')}]` : '';
      lines.push(`    ${id}${tables}: ${describeEnd(project, job.from, job.tables?.[0])}  ->  ${describeEnd(project, job.to, job.tables?.[0])}`);
    }
  });
  return lines;
}

/** Everything a job needs that can be known without reading data: its spec, its ends, its key. */
function checkJob(project: Project, id: string, withKey: boolean): void {
  const job = project.jobs[id]!;
  const spec = loadJobSpec(project, job);
  for (const table of job.tables ?? [undefined]) {
    endRef(project, 'from', job.from, table);
    endRef(project, 'to', job.to, table);
  }
  if (withKey && spec.kind === 'anonymization') readKey(spec.policy.key);
}

function check(ctx: Context): number {
  const project = loadProject(ctx.cwd);
  const ids = Object.keys(project.jobs);
  const policies = new Set<string>();
  for (const id of ids) {
    checkJob(project, id, false);
    const spec = loadJobSpec(project, project.jobs[id]!);
    if (spec.kind === 'anonymization') policies.add(`${project.jobs[id]!.spec} (key ${spec.policy.key})`);
  }
  out(`${PROJECT_FILE}: ${Object.keys(project.connections).length} connections, ${ids.length} jobs, ${Object.keys(project.sets).length} sets`);
  for (const p of policies) out(`  policy ${p}`);
  out('ok: the project and its specs are valid (no data and no key were read)');
  return 0;
}

function connections(ctx: Context): number {
  const project = loadProject(ctx.cwd);
  for (const [name, c] of Object.entries(project.connections)) {
    const what = c.type === 'db' ? `pf db connection ${c.connection}` : c.type === 's3' ? `s3://${c.bucket}/${c.prefix ?? ''}${c.profile ? `  (profile ${c.profile})` : ''}${c.endpoint ? `  (endpoint ${c.endpoint})` : ''}` : `folder ${c.dir}`;
    out(`${name.padEnd(Math.max(...Object.keys(project.connections).map((n) => n.length)))}  ${c.type.padEnd(4)}  ${what}`);
  }
  return 0;
}

function plan(ctx: Context, args: string[]): number {
  const rest = [...args];
  const set = takeOption(rest, '--set');
  const job = takeOption(rest, '--job');
  if (rest.length) return usageError(`unexpected ${rest.join(' ')}`);
  const project = loadProject(ctx.cwd);
  for (const line of describePlan(project, planRun(project, { set, job }), defaultJobs())) out(line);
  return 0;
}

/** How `run` starts a job: this same program, as a child process (replaceable in tests). */
export interface Launcher {
  start(project: Project, argsFor: (id: string) => string[], logDir: string): StartJob;
}

export const processLauncher: Launcher = {
  start: (project, argsFor, logDir) => spawnJobs({ command: [process.execPath, ...process.execArgv, process.argv[1]!], argsFor, cwd: project.root, logDir, say }),
};

const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');

async function run(ctx: Context, args: string[], launcher: Launcher): Promise<number> {
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const yes = takeFlag(rest, '--yes', '-y');
  const set = takeOption(rest, '--set');
  const jobOpt = takeOption(rest, '--job');
  const limit = wholeNumber(takeOption(rest, '--jobs'), '--jobs', 64) ?? defaultJobs();
  const batch = wholeNumber(takeOption(rest, '--batch-size'), '--batch-size', 1_000_000);
  if (rest.length) return usageError(`unexpected ${rest.join(' ')}`);

  const project = loadProject(ctx.cwd);
  const chosen = planRun(project, { set, job: jobOpt });
  // Everything that can be wrong before data moves is wrong now: a bad spec, an end, a missing key.
  for (const id of jobsOf(chosen)) checkJob(project, id, true);

  for (const line of describePlan(project, chosen, limit)) say(line);
  if (!dryRun && !yes && !(await confirm(`Run ${chosen.jobs} job${chosen.jobs === 1 ? '' : 's'} now? Outputs are written.`, false, { flag: '--yes' }))) {
    say('nothing was run');
    return 1;
  }

  const logDir = path.join(project.root, '.pf', 'logs', `${stamp(new Date())}-${chosen.label.replace(/[^a-z0-9]+/g, '-')}`);
  const argsFor = (id: string): string[] => [NAME, 'job', id, '--yes', ...(dryRun ? ['--dry-run'] : []), ...(batch !== undefined ? ['--batch-size', String(batch)] : [])];
  const t0 = Date.now();
  const { ok, results } = await runStages(chosen.stages, launcher.start(project, argsFor, logDir), {
    limit,
    onStart: (id) => say(`start  ${id}`),
    onDone: (r) => say(`${r.status === 'ok' ? 'done ' : r.status === 'failed' ? 'FAILED' : 'skip  '} ${r.id}${r.status === 'skipped' ? '  (an earlier job failed)' : `  ${seconds(r.ms)}`}`),
  });
  summarize(results, Date.now() - t0, dryRun);
  return ok ? 0 : 1;
}

function summarize(results: JobResult[], ms: number, dryRun: boolean): void {
  const width = Math.max(...results.map((r) => r.id.length));
  say('');
  for (const r of results) say(`  ${r.status.padEnd(7)} ${r.id.padEnd(width)}  ${r.status === 'skipped' ? '' : seconds(r.ms)}${r.status === 'failed' && r.log ? `  see ${path.relative(process.cwd(), r.log)}` : ''}`);
  const bad = results.filter((r) => r.status !== 'ok').length;
  say(bad === 0 ? `${dryRun ? 'dry run: ' : ''}${results.length} job${results.length === 1 ? '' : 's'} worked in ${seconds(ms)}` : `${results.filter((r) => r.status === 'failed').length} failed, ${results.filter((r) => r.status === 'skipped').length} skipped (${seconds(ms)})`);
}

async function job(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const id = rest.shift();
  if (!id || id.startsWith('-')) return usageError('name the job: pf ' + NAME + ' job <id>');
  const project = loadProject(ctx.cwd);
  if (!Object.hasOwn(project.jobs, id)) throw new UsageError(`no job "${id}" (jobs: ${Object.keys(project.jobs).join(', ')})`);
  const { def, args: choose } = jobPipe(project, project.jobs[id]!);
  if (!rest.includes('--dry-run') && !rest.includes('-n')) ensureOutputDirs(project, project.jobs[id]!);
  const pipes = definePipes({ name: NAME, summary: SUMMARY, pipes: { job: def } });
  return pipes.commands[0]!.run(ctx, ['job', ...choose, ...rest]);
}

/** `pf {{name}}`: the project's command. `launcher` is how `run` starts jobs. */
export function projectCommand(launcher: Launcher = processLauncher): Command {
  return {
    name: NAME,
    summary: SUMMARY,
    group: 'Tools',
    usage: `pf ${NAME} [check|connections|plan|run|job] [--set <name>] [--job <id>] [--jobs <n>] [--dry-run] [--yes]`,
    async run(ctx, args) {
      const [sub, ...rest] = args;
      try {
        switch (sub) {
          case undefined:
          case 'help':
          case '--help':
          case '-h':
            out(USAGE);
            return 0;
          case 'check':
            return rest.length ? usageError(`unexpected ${rest.join(' ')}`) : check(ctx);
          case 'connections':
            return rest.length ? usageError(`unexpected ${rest.join(' ')}`) : connections(ctx);
          case 'plan':
            return plan(ctx, rest);
          case 'run':
            return await run(ctx, rest, launcher);
          case 'job':
            return await job(ctx, rest);
          default:
            return usageError(`unknown command "${sub}"`);
        }
      } catch (e) {
        return failWith(e);
      }
    },
  };
}

/** The menu entries and buttons: check, plan, connections, and a run (and a dry run) of every set. */
export function projectEntries(ctx: Context): Entry[] {
  const command = projectCommand();
  const entry = (label: string, summary: string, argv: string[], icon: string): Entry => ({
    name: `${NAME} ${label}`,
    summary,
    group: 'anonymization',
    cli: `pf ${[NAME, ...argv].join(' ')}`,
    id: `${NAME}:${argv.join(':').replace(/--/g, '')}`,
    argv: [NAME, ...argv],
    icon,
    featured: false,
    run: () => command.run(ctx, argv),
  });
  const entries = [entry('check', 'Validate the project and its specs (reads no data)', ['check'], 'checklist'), entry('plan', 'Show the stages of a run', ['plan'], 'list-tree'), entry('connections', 'List the connections', ['connections'], 'plug')];
  let sets: string[] = [];
  try {
    sets = Object.keys(loadProject(ctx.cwd).sets);
  } catch {
    // not in the project folder, or the file is invalid: `check` says which
  }
  for (const s of sets) {
    entries.push(entry(`run ${s}`, `Run the set ${s}`, ['run', '--set', s], 'play'));
    entries.push(entry(`run ${s} (dry run)`, `Show what the set ${s} would do, write nothing`, ['run', '--set', s, '--dry-run'], 'beaker'));
  }
  return entries;
}
