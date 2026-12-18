import path from 'node:path';
import type { Context } from './context.js';
import { shellCmd } from './exec.js';
import { flagName, parseParams, type ParamDef, type Params } from './params.js';
import { parseParamsInteractive } from './params-prompt.js';
import type { CatalogSaga, CatalogSagaStage } from './run-catalog.js';
import { catalogParams } from './run-catalog.js';
import { runCmdMonitored } from './run-command.js';
import { runPfMonitored } from './run-relay.js';
import { runSession, sessionExit, type RunMonitor, type StepKind } from './run-monitor.js';
import { SagaError, SagaFailed, checkSaga, runSaga, type SagaSpec, type SagaStep } from './saga.js';
import { err } from './ui/palette.js';
import { badge, termLine } from './ui/text.js';
import { takeFlag, takeOption } from './util.js';

/**
 * Sagas for a pipe or query package: the declaration (`SagaDef`, what `definePipes({ sagas })` and
 * `defineQueries({ sagas })` take), its checks at definition time, its catalog entry, and `runSagaCommand`,
 * the one command that runs a saga under the run view. The package-specific part (how a pipe or a query step
 * runs) is a callback, so plugin-io and plugin-db share everything else.
 *
 *   sagas: {
 *     deliver: {
 *       summary: 'Fetch, anonymize and pack a month',
 *       params: { month: { required: true } },
 *       stages: [
 *         { id: 'download', steps: [{ pipe: 'fetch-users' }, { pipe: 'fetch-orders' }] },
 *         { id: 'anonymize', limit: 2, steps: [{ pipe: 'anon-users', params: (p) => ({ month: p.month }) }] },
 *         { id: 'pack', steps: [{ pf: ['excel-pack', 'build'] }, { run: 'tar czf out.tgz out/', writes: true }] },
 *       ],
 *     },
 *   }
 */

/** The values for a step's own parameters: an object, or a function of the saga's parameters. Default: the saga's parameters with the same names. */
export type StepParams = Record<string, unknown> | ((p: Params) => Record<string, unknown>);

interface StepCommon {
  /** Unique inside the stage. Default: derived from what it runs (`fetch-users`, `pf-excel-pack-build`). */
  id?: string;
  /** Shown in the view. Default: the pipe, query or command. */
  label?: string;
}

/** A pipe of the same package, run in this process. */
export interface PipeStepDef extends StepCommon {
  pipe: string;
  params?: StepParams;
}

/** A query of the same package, run in this process. */
export interface QueryStepDef extends StepCommon {
  query: string;
  params?: StepParams;
}

/**
 * A `pf` command, run as a child process whose progress comes up to this view. It changes data unless `writes`
 * says false (so the saga's one question lists it). `yes` adds `--yes` (the question was already answered); `dry`
 * adds `--dry-run` on a dry run. **Without `dry: true` the step is not run at all under `--dry-run`**: pf cannot
 * know that an arbitrary command is safe.
 */
export interface PfStepDef extends StepCommon {
  pf: readonly string[] | ((p: Params) => string[]);
  writes?: boolean;
  yes?: boolean;
  dry?: boolean;
}

/** A shell command in the folder pf runs in (or `cwd`, relative to it). Skipped under `--dry-run`. It changes data unless `writes` says false. */
export interface ShellStepDef extends StepCommon {
  run: string | ((p: Params) => string);
  writes?: boolean;
  cwd?: string;
}

export type SagaStepDef = PipeStepDef | QueryStepDef | PfStepDef | ShellStepDef;

export interface SagaStageDef {
  id: string;
  label?: string;
  /** Steps that run at once. Default 1 (one after the other). */
  limit?: number;
  steps: SagaStepDef[];
}

export interface SagaDef {
  summary: string;
  params?: Record<string, ParamDef>;
  stages: SagaStageDef[];
}

export const stepKindOf = (s: SagaStepDef): StepKind => ('pipe' in s ? 'pipe' : 'query' in s ? 'query' : 'pf' in s ? 'pf' : 'shell');

const slug = (text: string): string => text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'step';

function defaultId(s: SagaStepDef): string {
  if ('pipe' in s) return s.pipe;
  if ('query' in s) return s.query;
  if ('pf' in s) return typeof s.pf === 'function' ? 'pf' : `pf-${slug(s.pf.slice(0, 3).join('-'))}`;
  return typeof s.run === 'function' ? 'run' : slug((s.run.trim().split(/\s+/)[0] ?? 'run').replace(/^.*\//, ''));
}

function defaultLabel(s: SagaStepDef): string {
  if ('pipe' in s) return s.pipe;
  if ('query' in s) return s.query;
  if ('pf' in s) return typeof s.pf === 'function' ? 'pf command' : `pf ${s.pf.slice(0, 3).join(' ')}`;
  return typeof s.run === 'function' ? 'command' : s.run.trim().replace(/\s+/g, ' ').slice(0, 40);
}

/** The ids and labels of a stage's steps: explicit ones as given, the rest derived and made unique (`fetch`, `fetch-2`). */
export function stepNames(stage: SagaStageDef): { id: string; label: string }[] {
  const taken = new Set(stage.steps.flatMap((s) => (s.id ? [s.id] : [])));
  const used = new Set<string>();
  return stage.steps.map((s) => {
    let id = s.id;
    if (!id) {
      const base = defaultId(s);
      id = base;
      for (let n = 2; taken.has(id) || used.has(id); n++) id = `${base}-${n}`;
    }
    used.add(id);
    return { id, label: s.label ?? defaultLabel(s) };
  });
}

/** Flags that belong to the saga command itself; a saga parameter may not take them. */
const RESERVED = new Set(['from', 'only', 'yes', 'dryRun', 'plain', 'noUi', 'batchSize', 'db', 'json', 'csv', 'table', 'help', 'list']);

export interface SagaOwners {
  /** The pipes of the package (a pipe step must name one), when it has pipes. */
  pipes?: Record<string, { params?: Record<string, ParamDef> }>;
  /** The queries of the package. */
  queries?: Record<string, { params?: Record<string, ParamDef> }>;
}

/**
 * Check the sagas of a package when it is defined (a mistake is found when pf loads the package, not on a run):
 * names, parameter names, ids, limits, and that each pipe or query step names one the package has. Throws `Error`.
 */
export function validateSagas(pkg: string, sagas: Record<string, SagaDef>, owners: SagaOwners, taken: readonly string[]): void {
  for (const [name, def] of Object.entries(sagas)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`saga name "${name}" in ${pkg} must be lowercase letters, digits and dashes`);
    if (taken.includes(name)) throw new Error(`"${name}" in ${pkg} is both a saga and a pipe or query: they share one name space`);
    for (const key of Object.keys(def.params ?? {})) {
      if (RESERVED.has(key)) throw new Error(`saga "${name}" in ${pkg}: the parameter "${key}" is a flag of the command itself (${flagName(key)}), pick another name`);
    }
    try {
      checkSaga(infoSpec(name, def));
    } catch (e) {
      throw new Error(`${pkg}: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const stage of def.stages) {
      for (const s of stage.steps) {
        if ('pipe' in s) {
          if (!owners.pipes) throw new Error(`saga "${name}" in ${pkg}: stage "${stage.id}" has a pipe step ("${s.pipe}") but this package has no pipes`);
          if (!Object.hasOwn(owners.pipes, s.pipe)) throw new Error(`saga "${name}" in ${pkg}: stage "${stage.id}" runs the pipe "${s.pipe}", which this package does not have (it has: ${Object.keys(owners.pipes).join(', ') || 'none'})`);
        } else if ('query' in s) {
          if (!owners.queries) throw new Error(`saga "${name}" in ${pkg}: stage "${stage.id}" has a query step ("${s.query}") but this package has no queries`);
          if (!Object.hasOwn(owners.queries, s.query)) throw new Error(`saga "${name}" in ${pkg}: stage "${stage.id}" runs the query "${s.query}", which this package does not have (it has: ${Object.keys(owners.queries).join(', ') || 'none'})`);
        } else if ('pf' in s) {
          if (typeof s.pf !== 'function' && (!Array.isArray(s.pf) || !s.pf.length || s.pf.some((w) => typeof w !== 'string' || !w))) throw new Error(`saga "${name}" in ${pkg}: a pf step needs the words after "pf" (['excel-pack', 'build'])`);
        } else if (!('run' in s) || (typeof s.run !== 'function' && (typeof s.run !== 'string' || !s.run.trim()))) {
          throw new Error(`saga "${name}" in ${pkg}: a step needs pipe, query, pf or run`);
        }
      }
    }
  }
}

/** A saga with steps that do nothing: its shape, for checks and the catalog. */
function infoSpec(name: string, def: SagaDef): SagaSpec {
  return {
    title: name,
    stages: def.stages.map((st) => {
      const names = stepNames(st);
      return { id: st.id, ...(st.label ? { label: st.label } : {}), ...(st.limit !== undefined ? { limit: st.limit } : {}), steps: st.steps.map((s, n) => ({ id: names[n]!.id, label: names[n]!.label, kind: stepKindOf(s), run: async () => undefined })) };
    }),
  };
}

/** `pf billing deliver --month <month> [--from <stage>] [--only <stage>] [--dry-run] [--yes]`. */
export function sagaUsage(pkg: string, name: string, def: SagaDef, extra: readonly string[] = []): string {
  const parts = Object.entries(def.params ?? {}).map(([k, p]) => {
    const arg = p.type === 'boolean' ? flagName(k) : `${flagName(k)} <${k}>`;
    return p.required ? arg : `[${arg}]`;
  });
  return ['pf', pkg, name, ...parts, '[--from <stage>]', '[--only <stage>]', '[--dry-run]', '[--yes]', ...extra].join(' ');
}

/** The catalog entry of a saga. `writesOf` says whether a pipe or query step writes (null when it depends on the parameters). */
export function sagaCatalog(pkg: string, name: string, def: SagaDef, writesOf: (step: PipeStepDef | QueryStepDef) => boolean | null, extra: readonly string[] = []): CatalogSaga {
  const all: (boolean | null)[] = [];
  const stages: CatalogSagaStage[] = def.stages.map((st) => {
    const names = stepNames(st);
    return {
      id: st.id,
      label: st.label ?? st.id,
      limit: st.limit ?? 1,
      steps: st.steps.map((s, n) => {
        const writes = 'pipe' in s || 'query' in s ? writesOf(s) : (s.writes ?? true);
        all.push(writes);
        return { id: names[n]!.id, label: names[n]!.label, kind: stepKindOf(s), writes };
      }),
    };
  });
  return {
    name,
    summary: def.summary,
    usage: sagaUsage(pkg, name, def, extra),
    params: catalogParams(def.params),
    writes: all.includes(true) ? true : all.includes(null) ? null : false,
    stages,
  };
}

/** The values for a step's parameters: what it was given (or the saga's parameters of the same names), checked against the target's definitions. */
export function stepParams(target: Record<string, ParamDef> | undefined, given: StepParams | undefined, saga: Params, where: string): Params {
  const mapped = given === undefined ? Object.fromEntries(Object.keys(target ?? {}).flatMap((k) => (saga[k] === undefined ? [] : [[k, saga[k]]]))) : typeof given === 'function' ? given(saga) : given;
  const argv: string[] = [];
  for (const [k, v] of Object.entries(mapped)) {
    if (v === undefined || v === null) continue;
    if (!target || !Object.hasOwn(target, k)) throw new SagaError(`${where}: "${k}" is not a parameter of it`);
    if (target[k]!.type === 'boolean') {
      if (v === true || v === 'true') argv.push(flagName(k));
      else if (v !== false && v !== 'false') throw new SagaError(`${where}: ${flagName(k)} must be true or false`);
      continue;
    }
    argv.push(flagName(k), String(v));
  }
  const parsed = parseParams(target, argv);
  if ('error' in parsed) throw new SagaError(`${where}: ${parsed.error}`);
  return parsed.values;
}

/** What a package hands over for its own step kinds. */
export interface OwnStep {
  step: PipeStepDef | QueryStepDef;
  id: string;
  label: string;
  /** The saga's parameters. */
  params: Params;
}

/** `pf` and shell steps, which every package runs the same way. */
function commonStep(s: PfStepDef | ShellStepDef, id: string, label: string, params: Params, ctx: Context): SagaStep {
  if ('pf' in s) {
    const argv = typeof s.pf === 'function' ? s.pf(params) : [...s.pf];
    if (!argv.length || argv.some((w) => typeof w !== 'string' || !w)) throw new SagaError(`step "${label}": a pf step needs the words after "pf"`);
    return {
      id,
      label,
      kind: 'pf',
      writes: s.writes ?? true,
      describe: () => [`runs pf ${argv.join(' ')}${s.dry ? '' : ' (not run under --dry-run)'}`],
      async run({ monitor, dryRun }) {
        if (dryRun && !s.dry) {
          monitor.log('dry run: not run (the step does not say it supports --dry-run)', 'dim');
          return;
        }
        await runPfMonitored([...argv, ...(s.yes ? ['--yes'] : []), ...(dryRun && s.dry ? ['--dry-run'] : [])], { monitor, cwd: ctx.cwd });
      },
    };
  }
  const line = typeof s.run === 'function' ? s.run(params) : s.run;
  if (typeof line !== 'string' || !line.trim()) throw new SagaError(`step "${label}": a shell step needs a command`);
  const cwd = path.resolve(ctx.cwd, s.cwd ?? '.');
  return {
    id,
    label,
    kind: 'shell',
    writes: s.writes ?? true,
    describe: () => [`runs ${line}${cwd === ctx.cwd ? '' : ` (in ${path.relative(ctx.cwd, cwd) || '.'})`} (not run under --dry-run)`],
    async run({ monitor, dryRun }) {
      if (dryRun) {
        monitor.log(`dry run: would run ${line}`, 'dim');
        return;
      }
      await runCmdMonitored(shellCmd(line, cwd), { monitor, base: ctx.cwd });
    },
  };
}

/** The saga as something `runSaga` can run, for these parameters. `own` makes the pipe and query steps. */
export function buildSagaSpec(name: string, def: SagaDef, params: Params, ctx: Context, own: (o: OwnStep) => SagaStep): SagaSpec {
  return {
    title: name,
    stages: def.stages.map((st) => {
      const names = stepNames(st);
      return {
        id: st.id,
        ...(st.label ? { label: st.label } : {}),
        ...(st.limit !== undefined ? { limit: st.limit } : {}),
        steps: st.steps.map((s, n) => {
          const { id, label } = names[n]!;
          return 'pipe' in s || 'query' in s ? own({ step: s, id, label, params }) : commonStep(s, id, label, params, ctx);
        }),
      };
    }),
  };
}

export interface SagaCommandOptions {
  pkg: string;
  name: string;
  def: SagaDef;
  ctx: Context;
  /** The arguments after the saga's name. */
  args: string[];
  usage: string;
  /** Takes the package's own flags (`--batch-size`, `--db`) out of `rest`; returns an error text, or null. */
  takeExtras?(rest: string[]): string | null;
  /** Makes the step for a pipe or query of the package. */
  makeStep(o: OwnStep): SagaStep;
}

const say = (s: string): void => void process.stderr.write(`${s}\n`);

function usageError(msg: string, usage: string): number {
  const c = err();
  say(`${badge.error(msg, c)}\n  ${c.dim('usage')} ${termLine(usage, c)}`);
  return 2;
}

/**
 * `pf <pkg> <saga> ...`: read the flags, then run the saga under `runSession` (the view on a terminal, plain lines
 * otherwise). Exit 0 when it ran, 1 when it failed or was declined, 2 for a usage error, 130 when cancelled.
 */
export async function runSagaCommand(o: SagaCommandOptions): Promise<number> {
  const { pkg, name, def, ctx, usage } = o;
  const rest = [...o.args];
  const yes = takeFlag(rest, '--yes', '-y');
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const plain = takeFlag(rest, '--plain', '--no-ui');
  const from = takeOption(rest, '--from');
  const only = takeOption(rest, '--only');
  for (const [flag, v] of [['--from', from], ['--only', only]] as const) if (v === undefined && rest.includes(flag)) return usageError(`${flag} needs a stage`, usage);
  const extra = o.takeExtras?.(rest);
  if (extra) return usageError(extra, usage);
  const stages = def.stages.map((s) => s.id);
  for (const [flag, v] of [['--from', from], ['--only', only]] as const) if (v !== undefined && !stages.includes(v)) return usageError(`${flag} ${v}: ${pkg} ${name} has no such stage. Stages: ${stages.join(', ')}`, usage);
  if (from !== undefined && only !== undefined) return usageError('--from and --only cannot be used together', usage);
  const parsed = await parseParamsInteractive(def.params, rest);
  if ('error' in parsed) return usageError(parsed.error, usage);
  if (rest.length) return usageError(`unexpected ${rest.join(' ')}`, usage);

  const session = await runSession({
    title: `${pkg} ${name}`,
    dryRun,
    plain,
    start: ({ monitor, dryRun: dry, resumeFrom }) =>
      runSaga(buildSagaSpec(name, def, parsed.values, ctx, o.makeStep), {
        monitor,
        dryRun: dry,
        yes,
        ...(only !== undefined ? { only: resumeFrom ?? only } : from !== undefined || resumeFrom !== undefined ? { from: resumeFrom ?? from! } : {}),
      }),
  });
  const c = err();
  if (session.ok) return session.value?.ran ? 0 : 1;
  if (session.cancelled) {
    say(c.dim(`${pkg} ${name} was cancelled`));
    return sessionExit(session);
  }
  const e = session.error;
  if (e instanceof SagaError) return usageError(e.message, usage);
  if (e instanceof SagaFailed) {
    say(`${badge.error(`${pkg} ${name}: ${e.message}`, c)}\n  ${c.dim('resume with')} ${termLine(`pf ${pkg} ${name} --from ${e.stage} (and the same options)`, c)}`);
    return 1;
  }
  const hint = (e as { hint?: unknown } | null)?.hint;
  say(`${badge.error(e instanceof Error ? e.message : `${pkg} ${name} failed: ${String(e)}`, c)}${typeof hint === 'string' ? `\n  ${c.dim('try')} ${termLine(hint, c)}` : ''}`);
  return 1;
}

export type { RunMonitor };
