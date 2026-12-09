import type { Project } from './project.js';

/** What `run` would do: the stages of one set (or of one job), in order. */
export interface Plan {
  /** The set's name, or `job <id>` for a single job. */
  label: string;
  /** Jobs of one stage run in parallel; the next stage starts when they have all worked. */
  stages: string[][];
  /** How many jobs in all. */
  jobs: number;
}

/** A request pf cannot act on (an unknown set or job). Exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * Choose what to run: `--job <id>` is that one job; `--set <name>` is that set; with neither, the project's only
 * set (a project with several asks you to choose).
 */
export function planRun(project: Project, choice: { set?: string | undefined; job?: string | undefined } = {}): Plan {
  if (choice.set !== undefined && choice.job !== undefined) throw new UsageError('give --set or --job, not both');
  if (choice.job !== undefined) {
    if (!Object.hasOwn(project.jobs, choice.job)) throw new UsageError(`no job "${choice.job}" (jobs: ${Object.keys(project.jobs).join(', ')})`);
    return { label: `job ${choice.job}`, stages: [[choice.job]], jobs: 1 };
  }
  const names = Object.keys(project.sets);
  let name = choice.set;
  if (name === undefined) {
    if (names.length !== 1) throw new UsageError(`the project has ${names.length} sets: choose one with --set (${names.join(', ')}), or one job with --job`);
    name = names[0]!;
  }
  if (!Object.hasOwn(project.sets, name)) throw new UsageError(`no set "${name}" (sets: ${names.join(', ')})`);
  const stages = project.sets[name]!.stages.map((s) => [...s]);
  return { label: name, stages, jobs: stages.reduce((n, s) => n + s.length, 0) };
}

/** The jobs of a plan, in order. */
export const jobsOf = (plan: Plan): string[] => plan.stages.flat();
