import fs from 'node:fs';
import path from 'node:path';
import type { RunMonitor } from '@pulpfixer/kit/run-monitor';
import { runPfMonitored } from '@pulpfixer/kit/run-relay';
import type { SagaSpec, SagaStep } from '@pulpfixer/kit/saga';
import { isPfJob, type Project } from './project.js';
import type { Plan } from './plan.js';

/**
 * A run is a **saga**: the stages of a set in order, each job of a stage a step, the jobs of a stage in parallel
 * (up to `limit`). Every step is a child `pf` process (a data job runs as `pf <name> job <id> --yes`, a `pf` job
 * as the command it names), so a job cannot take the others down, and its progress bars and log come up into the
 * run view. The key is never in argv or here: each child reads it itself.
 */

/** What starting one job needs. */
export interface JobLaunch {
  project: Project;
  id: string;
  /** The words after `pf`. */
  args: string[];
  monitor: RunMonitor;
  /** Where the job's own output is kept (the file is created, mode 0600). */
  logFile: string;
}

/** How a job is started: it resolves when the job worked and rejects (`CommandFailed`, `RunCancelled`) when not. Replaceable in tests. */
export interface Launcher {
  start(launch: JobLaunch): Promise<void>;
}

/** The real launcher: the same pf, as a child process, no shell. `pf` replaces the program that starts it (tests). */
export function processLauncher(pf?: readonly string[]): Launcher {
  return { start: ({ project, args, monitor, logFile }) => runPfMonitored(args, { monitor, cwd: project.root, logFile, ...(pf ? { pf } : {}) }) };
}

export interface SagaPlanOptions {
  project: Project;
  plan: Plan;
  /** The command of this project (`pf <name> ...`). */
  name: string;
  /** Jobs of a stage that run at once. */
  limit: number;
  batch?: number | undefined;
  /** A folder for one log file per job. Created (0700) when the first job starts. */
  logDir: string;
  launcher: Launcher;
  /** One line about what a job reads and writes, for the checking phase. */
  describe(id: string): string;
}

/** The plan as a saga for `runSaga`. */
export function planSaga(o: SagaPlanOptions): SagaSpec {
  const logFile = (id: string): string => {
    fs.mkdirSync(o.logDir, { recursive: true, mode: 0o700 });
    return path.join(o.logDir, `${id}.log`);
  };
  const step = (id: string): SagaStep => {
    const job = o.project.jobs[id]!;
    const label = job.summary ? `${id}: ${job.summary}` : id;
    if (isPfJob(job)) {
      return {
        id,
        label: id,
        kind: 'pf',
        writes: job.writes,
        describe: () => [`${label}: runs pf ${job.pf.join(' ')}${job.dry ? '' : ' (not run under --dry-run)'}`],
        async run({ monitor, dryRun }) {
          if (dryRun && !job.dry) {
            monitor.log('dry run: not run (the job does not say it supports --dry-run)', 'dim');
            return;
          }
          await o.launcher.start({ project: o.project, id, args: [...job.pf, ...(job.yes ? ['--yes'] : []), ...(dryRun ? ['--dry-run'] : [])], monitor, logFile: logFile(id) });
        },
      };
    }
    return {
      id,
      label: id,
      kind: 'pf',
      writes: true,
      describe: () => [o.describe(id)],
      async run({ monitor, dryRun }) {
        const args = [o.name, 'job', id, '--yes', ...(dryRun ? ['--dry-run'] : []), ...(o.batch !== undefined ? ['--batch-size', String(o.batch)] : [])];
        await o.launcher.start({ project: o.project, id, args, monitor, logFile: logFile(id) });
      },
    };
  };
  return {
    title: `${o.name} ${o.plan.label}`,
    stages: o.plan.stages.map((st) => ({ id: st.id, label: st.label, limit: o.limit, steps: st.jobs.map(step) })),
  };
}
