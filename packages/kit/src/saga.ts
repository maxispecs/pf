import { RunCancelled, stepMonitor, type RunMonitor, type SagaStageInfo, type StepKind } from './run-monitor.js';

/**
 * A **saga**: one named run made of **stages** that run in order, each with **steps** that may run side by
 * side (up to the stage's `limit`). A step is a pipe or query of the package (run in this process), a `pf`
 * command (a child process, see `run-relay.ts`) or a shell command; `runSaga` does not care which, it only
 * runs `step.run` with a monitor that tags everything with the stage and the step, so the run view can show
 * the stage, the step and that step's progress bars and log.
 *
 * What a saga promises:
 *  - **one question** for the whole saga (every step that changes data is listed in it), none for a dry run or
 *    when nothing writes; the steps then run with the question already answered;
 *  - stages in order, with `gate()` (pause) before each step and a cancel that stops the running steps;
 *  - **a failed step** starts no new steps, lets the running ones finish, skips the later stages, and the error
 *    says which stages were kept. There is no transaction across stages: a finished stage is committed. The
 *    error carries `resumeFrom`, the stage to start again from (`--from <stage>`).
 */

export interface SagaStepRun {
  monitor: RunMonitor;
  dryRun: boolean;
}

export interface SagaStep {
  /** Unique inside its stage; no `/` and no spaces. */
  id: string;
  label: string;
  kind: StepKind;
  /** The step changes data (it makes the saga ask). Default false. */
  writes?: boolean;
  /** Lines for the checking phase: what it reads and writes. Runs before anything starts or is asked. */
  describe?(): string[] | Promise<string[]>;
  run(run: SagaStepRun): Promise<void>;
}

export interface SagaStage {
  id: string;
  /** Shown in the view; the id when absent. */
  label?: string;
  /** How many steps run at once. Default 1 (one after the other). */
  limit?: number;
  steps: SagaStep[];
}

export interface SagaSpec {
  title: string;
  stages: SagaStage[];
}

export interface SagaOptions {
  monitor: RunMonitor;
  dryRun?: boolean;
  /** Skip the question. */
  yes?: boolean;
  /** Start at this stage (the ones before are skipped). */
  from?: string;
  /** Run only this stage. */
  only?: string;
  /** The text for a failed step. Default: the first line of the error's message. */
  describeError?(e: unknown): string;
}

/** A saga that was set up wrongly (a clash of names, an unknown stage for `--from`): a usage error. */
export class SagaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SagaError';
  }
}

export type StageOutcome = 'done' | 'failed' | 'skipped' | 'cancelled';

export interface SagaReport {
  /** False when the question was declined: nothing ran. */
  ran: boolean;
  stages: { id: string; outcome: StageOutcome }[];
}

/** A step failed. The stages before it are kept, the later ones were skipped. */
export class SagaFailed extends Error {
  readonly hint: string;
  constructor(
    message: string,
    readonly stage: string,
    readonly step: string,
    /** Stages that finished and stay done. */
    readonly kept: string[],
    /** Stages that did not start. */
    readonly skipped: string[],
    readonly report: SagaReport,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'SagaFailed';
    this.hint = `fix it, then resume with --from ${stage}`;
  }
  /** The stage to start again from. */
  get resumeFrom(): string {
    return this.stage;
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Check the shape of a saga: ids that are safe and unique, a limit that is a whole number. Throws `SagaError`. */
export function checkSaga(spec: SagaSpec): void {
  if (!spec.title.trim()) throw new SagaError('a saga needs a title');
  if (!spec.stages.length) throw new SagaError(`saga "${spec.title}" has no stages`);
  const stages = new Set<string>();
  for (const st of spec.stages) {
    if (!ID.test(st.id)) throw new SagaError(`saga "${spec.title}": stage id "${st.id}" must be letters, digits, "." "_" "-" (no "/" or spaces)`);
    if (stages.has(st.id)) throw new SagaError(`saga "${spec.title}": stage "${st.id}" is listed twice`);
    stages.add(st.id);
    if (!st.steps.length) throw new SagaError(`saga "${spec.title}": stage "${st.id}" has no steps`);
    if (st.limit !== undefined && (!Number.isInteger(st.limit) || st.limit < 1)) throw new SagaError(`saga "${spec.title}": stage "${st.id}" limit must be a whole number of at least 1`);
    const steps = new Set<string>();
    for (const sp of st.steps) {
      if (!ID.test(sp.id)) throw new SagaError(`saga "${spec.title}": step id "${sp.id}" in stage "${st.id}" must be letters, digits, "." "_" "-"`);
      if (steps.has(sp.id)) throw new SagaError(`saga "${spec.title}": step "${sp.id}" is listed twice in stage "${st.id}"`);
      steps.add(sp.id);
    }
  }
}

/** The shape the run view and the catalog show: stages with labels, steps with kinds. */
export const sagaInfo = (spec: SagaSpec): SagaStageInfo[] =>
  spec.stages.map((st) => ({ id: st.id, label: st.label ?? st.id, steps: st.steps.map((sp) => ({ id: sp.id, label: sp.label, kind: sp.kind })) }));

const firstLine = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e);
  return (text.split('\n')[0] ?? '').slice(0, 300);
};

/**
 * Run a saga. Resolves with a report (`ran: false` when the question was declined); rejects with `RunCancelled`
 * when the watcher cancelled, with `SagaFailed` when a step failed, and with `SagaError` for a bad saga or an
 * unknown `--from` / `--only` stage (before anything runs).
 */
export async function runSaga(spec: SagaSpec, opts: SagaOptions): Promise<SagaReport> {
  const { monitor } = opts;
  const dryRun = opts.dryRun === true;
  checkSaga(spec);
  if (opts.from !== undefined && opts.only !== undefined) throw new SagaError('--from and --only cannot be used together');
  const names = spec.stages.map((s) => s.id).join(', ');
  const at = (id: string, flag: string): number => {
    const n = spec.stages.findIndex((s) => s.id === id);
    if (n < 0) throw new SagaError(`${flag} ${id}: saga "${spec.title}" has no such stage. Stages: ${names}`);
    return n;
  };
  const first = opts.from !== undefined ? at(opts.from, '--from') : opts.only !== undefined ? at(opts.only, '--only') : 0;
  const last = opts.only !== undefined ? first : spec.stages.length - 1;
  const selected = spec.stages.slice(first, last + 1);
  const describeError = opts.describeError ?? firstLine;

  const report: SagaReport = { ran: false, stages: spec.stages.map((s) => ({ id: s.id, outcome: 'skipped' as StageOutcome })) };
  const setOutcome = (id: string, outcome: StageOutcome): void => {
    report.stages.find((s) => s.id === id)!.outcome = outcome;
  };
  const step = (stage: string, id: string, status: 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled', detail?: string): void =>
    monitor.emit({ type: 'step', stage, step: id, status, ...(detail ? { detail } : {}) });

  monitor.emit({ type: 'saga', title: spec.title, stages: sagaInfo(spec) });
  spec.stages.forEach((st, n) => {
    const out = n < first ? `before ${opts.from !== undefined ? '--from' : '--only'} ${spec.stages[first]!.id}` : n > last ? `after --only ${spec.stages[first]!.id}` : null;
    for (const sp of st.steps) step(st.id, sp.id, out ? 'skipped' : 'waiting', out ?? undefined);
  });

  // 1. check: what each step says it will do
  monitor.emit({ type: 'phase', phase: 'checking' });
  const writers: string[] = [];
  for (const st of selected) {
    for (const sp of st.steps) {
      const sm = stepMonitor(monitor, st.id, sp.id);
      try {
        for (const line of (await sp.describe?.()) ?? []) sm.log(line, 'dim');
      } finally {
        sm.dispose();
      }
      if (sp.writes) writers.push(`${st.id}/${sp.id}`);
    }
  }
  if (monitor.signal.aborted) throw new RunCancelled();

  // 2. one question for the whole saga
  if (writers.length && !dryRun && opts.yes !== true) {
    monitor.emit({ type: 'phase', phase: 'confirming' });
    const stepCount = selected.reduce((n, s) => n + s.steps.length, 0);
    const question = `"${spec.title}" runs ${selected.length} stage${selected.length === 1 ? '' : 's'} (${stepCount} step${stepCount === 1 ? '' : 's'}) and changes data in: ${writers.join(', ')}. Run it?`;
    if (!(await monitor.ask(question, { flag: '--yes' }))) {
      monitor.log('nothing was run', 'dim');
      monitor.emit({ type: 'phase', phase: 'cancelled', detail: 'nothing was run' });
      for (const st of selected) for (const sp of st.steps) step(st.id, sp.id, 'skipped', 'not confirmed');
      return report;
    }
  }
  report.ran = true;

  // 3. the stages, in order
  monitor.emit({ type: 'phase', phase: 'running' });
  let failure: { stage: SagaStage; step: SagaStep; error: unknown } | null = null;
  let cancelled = false;
  for (const st of selected) {
    if (failure || cancelled || monitor.signal.aborted) {
      cancelled = cancelled || monitor.signal.aborted;
      for (const sp of st.steps) step(st.id, sp.id, cancelled ? 'cancelled' : 'skipped', cancelled ? undefined : `stage ${failure!.stage.id} failed`);
      setOutcome(st.id, cancelled ? 'cancelled' : 'skipped');
      continue;
    }
    const queue = [...st.steps];
    let stageFailed = false;
    const runStep = async (sp: SagaStep): Promise<void> => {
      const sm = stepMonitor(monitor, st.id, sp.id);
      step(st.id, sp.id, 'running');
      try {
        await sp.run({ monitor: sm, dryRun });
        step(st.id, sp.id, 'done');
      } catch (e) {
        if (e instanceof RunCancelled || monitor.signal.aborted) {
          cancelled = true;
          step(st.id, sp.id, 'cancelled');
        } else {
          stageFailed = true;
          failure ??= { stage: st, step: sp, error: e };
          step(st.id, sp.id, 'failed', describeError(e));
        }
      } finally {
        sm.dispose();
      }
    };
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failure || cancelled || monitor.signal.aborted || !queue.length) return;
        await monitor.gate();
        if (failure || cancelled || monitor.signal.aborted) return;
        const sp = queue.shift();
        if (!sp) return;
        await runStep(sp);
      }
    };
    await Promise.all(Array.from({ length: Math.min(st.limit ?? 1, st.steps.length) }, worker));
    cancelled = cancelled || monitor.signal.aborted;
    for (const sp of queue) step(st.id, sp.id, cancelled ? 'cancelled' : 'skipped', cancelled ? undefined : 'an earlier step failed');
    setOutcome(st.id, cancelled ? 'cancelled' : stageFailed ? 'failed' : 'done');
  }

  if (cancelled) throw new RunCancelled();
  if (failure) {
    const f: { stage: SagaStage; step: SagaStep; error: unknown } = failure;
    const kept = report.stages.filter((s) => s.outcome === 'done').map((s) => s.id);
    const skipped = report.stages.filter((s) => s.outcome === 'skipped').map((s) => s.id).filter((id) => selected.some((s) => s.id === id));
    const why = describeError(f.error).replace(/[.\s]+$/, '');
    const parts = [`step "${f.step.label}" of stage "${f.stage.label ?? f.stage.id}" failed: ${why}.`];
    parts.push(kept.length ? `Done and kept (there is no undo across stages): ${kept.join(', ')}.` : 'No stage had finished.');
    if (skipped.length) parts.push(`Not started: ${skipped.join(', ')}.`);
    throw new SagaFailed(parts.join(' '), f.stage.id, f.step.id, kept, skipped, report, f.error);
  }
  return report;
}
