import os from 'node:os';
import path from 'node:path';
import type { Context } from '@pulpfixer/kit/context';
import { runSession, sessionExit } from '@pulpfixer/kit/run-monitor';
import { runSaga, SagaError, SagaFailed } from '@pulpfixer/kit/saga';
import type { Command, Entry } from '@pulpfixer/kit/types';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { definePipes, readKey } from '@pulpfixer/plugin-io/api';
import { endRef, ensureOutputDirs, jobPipe, loadJobSpec } from './job.js';
import { planSaga, processLauncher, type Launcher } from './launch.js';
import { jobsOf, planRun, selectStages, UsageError, type Plan } from './plan.js';
import { describeEnd, isPfJob, loadProject, PROJECT_FILE, type Project } from './project.js';

export type { JobLaunch, Launcher } from './launch.js';

/** The command and the folder name of this project: `pf {{name}} ...`. */
export const NAME = '{{name}}';
export const SUMMARY = '{{summary}}';

const USAGE = `Usage:
  pf ${NAME} check                                  validate the project and every spec it uses (reads no data and no key)
  pf ${NAME} connections                            the connections and what they point at
  pf ${NAME} plan [--set <name> | --job <id>] [--from <stage> | --only <stage>]
                                                  the stages a run would go through
  pf ${NAME} run [--set <name> | --job <id>] [--from <stage> | --only <stage>] [--jobs <n>] [--dry-run] [--yes] [--batch-size <n>] [--plain]
                                                  run the saga: its stages in order, the jobs of a stage in parallel processes,
                                                  with the stage and each job's progress on the run screen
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

function describePlan(project: Project, plan: Plan, limit: number): string[] {
  const lines = [`${plan.label}: ${plan.jobs} job${plan.jobs === 1 ? '' : 's'} in ${plan.stages.length} stage${plan.stages.length === 1 ? '' : 's'}, up to ${limit} at once`];
  plan.stages.forEach((stage, i) => {
    lines.push(`  stage ${i + 1} ${stage.id}${stage.label !== stage.id ? ` (${stage.label})` : ''}${stage.jobs.length > 1 ? ', in parallel' : ''}`);
    for (const id of stage.jobs) lines.push(`    ${describeJob(project, id)}`);
  });
  return lines;
}

/** One line about a job: what it reads and writes, or the command it runs. Holds no secret. */
function describeJob(project: Project, id: string): string {
  const job = project.jobs[id]!;
  if (isPfJob(job)) return `${id}: pf ${job.pf.join(' ')}`;
  const tables = job.tables ? ` [${job.tables.join(', ')}]` : '';
  return `${id}${tables}: ${describeEnd(project, job.from, job.tables?.[0])}  ->  ${describeEnd(project, job.to, job.tables?.[0])}`;
}

/** Everything a job needs that can be known without reading data: its spec, its ends, its key. */
function checkJob(project: Project, id: string, withKey: boolean): void {
  const job = project.jobs[id]!;
  if (isPfJob(job)) return;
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
    const job = project.jobs[id]!;
    if (isPfJob(job)) continue;
    const spec = loadJobSpec(project, job);
    if (spec.kind === 'anonymization') policies.add(`${job.spec} (key ${spec.policy.key})`);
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
  const from = takeOption(rest, '--from');
  const only = takeOption(rest, '--only');
  if (rest.length) return usageError(`unexpected ${rest.join(' ')}`);
  const project = loadProject(ctx.cwd);
  for (const line of describePlan(project, selectStages(planRun(project, { set, job }), { from, only }), defaultJobs())) out(line);
  return 0;
}

const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

async function run(ctx: Context, args: string[], launcher: Launcher): Promise<number> {
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const yes = takeFlag(rest, '--yes', '-y');
  const plain = takeFlag(rest, '--plain', '--no-ui');
  const set = takeOption(rest, '--set');
  const jobOpt = takeOption(rest, '--job');
  const from = takeOption(rest, '--from');
  const only = takeOption(rest, '--only');
  const limit = wholeNumber(takeOption(rest, '--jobs'), '--jobs', 64) ?? defaultJobs();
  const batch = wholeNumber(takeOption(rest, '--batch-size'), '--batch-size', 1_000_000);
  if (rest.length) return usageError(`unexpected ${rest.join(' ')}`);

  const project = loadProject(ctx.cwd);
  const full = planRun(project, { set, job: jobOpt });
  const chosen = selectStages(full, { from, only });
  // Everything that can be wrong before data moves is wrong now: a bad spec, an end, a missing key.
  for (const id of jobsOf(chosen)) checkJob(project, id, true);

  const logDir = path.join(project.root, '.pf', 'logs', `${stamp(new Date())}-${full.label.replace(/[^a-z0-9]+/g, '-')}`);
  const t0 = Date.now();
  const session = await runSession({
    title: `${NAME} ${full.label}`,
    dryRun,
    plain,
    start: ({ monitor, dryRun: dry, resumeFrom }) => {
      // "Run again from here" in the view resumes at the stage that failed.
      const plan = resumeFrom === undefined ? chosen : selectStages(full, { from: resumeFrom });
      return runSaga(planSaga({ project, plan, name: NAME, limit, batch, logDir, launcher, describe: (id) => describeJob(project, id) }), { monitor, dryRun: dry, yes });
    },
  });
  if (session.ok) {
    if (!session.value?.ran) return 1;
    say(`${dryRun ? 'dry run: ' : ''}${chosen.jobs} job${chosen.jobs === 1 ? '' : 's'} in ${chosen.stages.length} stage${chosen.stages.length === 1 ? '' : 's'} worked in ${seconds(Date.now() - t0)}`);
    return 0;
  }
  if (session.cancelled) {
    say(`${NAME} ${full.label} was cancelled`);
    return sessionExit(session);
  }
  const e = session.error;
  if (e instanceof SagaError) return usageError(e.message);
  if (e instanceof SagaFailed) {
    say(`error: ${e.message}`);
    say(`  the logs of the jobs are in ${path.relative(process.cwd(), logDir) || logDir}`);
    say(`  resume with: pf ${NAME} run ${jobOpt !== undefined ? `--job ${jobOpt}` : `--set ${full.label}`} --from ${e.stage}`);
    return 1;
  }
  return failWith(e);
}

async function job(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const id = rest.shift();
  if (!id || id.startsWith('-')) return usageError('name the job: pf ' + NAME + ' job <id>');
  const project = loadProject(ctx.cwd);
  if (!Object.hasOwn(project.jobs, id)) throw new UsageError(`no job "${id}" (jobs: ${Object.keys(project.jobs).join(', ')})`);
  const data = project.jobs[id]!;
  if (isPfJob(data)) throw new UsageError(`job "${id}" runs pf ${data.pf.join(' ')}: it is not a data job, \`pf ${NAME} run\` starts it`);
  const { def, args: choose } = jobPipe(project, data);
  if (!rest.includes('--dry-run') && !rest.includes('-n')) ensureOutputDirs(project, data);
  const pipes = definePipes({ name: NAME, summary: SUMMARY, pipes: { job: def } });
  return pipes.commands[0]!.run(ctx, ['job', ...choose, ...rest]);
}

/** `pf {{name}}`: the project's command. `launcher` is how `run` starts jobs. */
export function projectCommand(launcher: Launcher = processLauncher()): Command {
  return {
    name: NAME,
    summary: SUMMARY,
    group: 'Tools',
    usage: `pf ${NAME} [check|connections|plan|run|job] [--set <name>] [--job <id>] [--from <stage>] [--jobs <n>] [--dry-run] [--yes]`,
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
