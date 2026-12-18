import type { Context } from '@pulpfixer/kit/context';
import { ioAdapter, type IoRef, type IoSink, type IoSource, type Row } from '@pulpfixer/kit/io';
import { catalogDocument, catalogParams, type CatalogItem } from '@pulpfixer/kit/run-catalog';
import { runSession, sessionExit } from '@pulpfixer/kit/run-monitor';
import { runSagaCommand, sagaCatalog, sagaUsage, stepParams, validateSagas, type OwnStep, type SagaDef } from '@pulpfixer/kit/saga-define';
import type { SagaStep } from '@pulpfixer/kit/saga';
import { flagName, type ParamDef, type Params } from '@pulpfixer/kit/params';
import { parseParamsInteractive } from '@pulpfixer/kit/params-prompt';
import type { Plugin } from '@pulpfixer/kit/plugin';
import type { Command, Entry, Group } from '@pulpfixer/kit/types';
import { err } from '@pulpfixer/kit/ui/palette';
import { badge, termLine, usageTable } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { isConverter } from './convert.js';
import { IoError } from './errors.js';
import { DEFAULT_BATCH_SIZE, from, type Flow, type FlowSource } from './flow.js';
import { runPipe, type PipeSpec } from './run.js';

export { parseParams, type ParamDef, type Params } from '@pulpfixer/kit/params';

/** What `run` receives. */
export interface PipeRun {
  params: Params;
  /** The opened inputs by name. Start a chain with `from(inputs.name)`. pf closes them. */
  inputs: Record<string, IoSource>;
  /** The opened outputs by name. End a chain with `.to(outputs.name)`. pf closes them and tells each whether the pipe worked. */
  outputs: Record<string, IoSink>;
  /** `from(source)` with this run's batch size. */
  from(source: FlowSource): Flow;
  ctx: Context;
  /** True under `--dry-run`: outputs report what they would do instead of doing it. */
  dryRun: boolean;
  /** One line of progress (stderr). */
  log(line: string): void;
}

/** What `transform` may return: a row, several rows, or nothing to drop the row. */
export type Transformed = Row | Row[] | null | undefined;

export interface PipeDef {
  summary: string;
  params?: Record<string, ParamDef>;
  /** Where rows come from: `{ orders: dbSource({ ... }) }`. The names are how `run` finds them. */
  inputs?: Record<string, IoRef> | ((params: Params) => Record<string, IoRef>);
  /** Where rows go: `{ report: csvSink({ ... }) }`. */
  outputs?: Record<string, IoRef> | ((params: Params) => Record<string, IoRef>);
  /** Runs before anything is opened or asked (a missing key or plugin is reported here, not halfway). */
  prepare?(params: Params): Promise<void> | void;
  /** Runs when the pipe is over, whether or not it worked. */
  cleanup?(params: Params): Promise<void> | void;
  /** The coupling, in code. Without it the pipe copies its one input to every output (through `transform` when there is one). */
  run?(p: PipeRun): unknown;
  /**
   * Used when there is no `run`: change each row on its way. Either a function (return a row, an array of rows,
   * or null to drop it) or a `convert({ ... })` conversion, whose errors name the row number.
   */
  transform?(row: Row, params: Params): Transformed | Promise<Transformed>;
}

export interface PipePackage {
  /** The command: `pf <name> <pipe>`. */
  name: string;
  summary: string;
  group?: Group;
  pipes: Record<string, PipeDef>;
  /**
   * Sagas: named runs of stages (download, anonymize, pack), each with steps that are pipes of this package,
   * `pf` commands or shell commands. `pf <name> <saga> [--from <stage>] [--only <stage>]`; the run view shows the
   * stage and the running step's progress. See `@pulpfixer/kit/saga-define`.
   */
  sagas?: Record<string, SagaDef>;
}

export type { SagaDef, SagaStageDef, SagaStepDef } from '@pulpfixer/kit/saga-define';

/** `pf etl copy --from <from> [--dry-run] [--yes]`. */
export function pipeUsage(pkg: string, name: string, def: PipeDef): string {
  const parts = Object.entries(def.params ?? {}).map(([k, p]) => {
    const arg = p.type === 'boolean' ? flagName(k) : `${flagName(k)} <${k}>`;
    return p.required ? arg : `[${arg}]`;
  });
  return ['pf', pkg, name, ...parts, '[--dry-run]', '[--yes]'].join(' ');
}

const say = (s: string): void => void process.stderr.write(s + '\n');
const usageError = (msg: string, usage?: string): number => {
  const c = err();
  say(`${badge.error(msg, c)}${usage ? `\n  ${c.dim('usage')} ${termLine(usage, c)}` : ''}`);
  return 2;
};
const fail = (msg: string, hint?: string): number => {
  const c = err();
  say(`${badge.error(msg, c)}${hint ? `\n  ${c.dim('try')} ${termLine(hint, c)}` : ''}`);
  return 1;
};

function refsOf(def: PipeDef['inputs'], params: Params, role: string): Record<string, IoRef> {
  const refs = typeof def === 'function' ? def(params) : (def ?? {});
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) throw new IoError(`${role} must be an object of IO references`);
  return refs;
}

const rowsOf = (t: Transformed): Row[] => (t === null || t === undefined ? [] : Array.isArray(t) ? t : [t]);

/** The pipe as something `runPipe` can run: declared refs and a body. Exported for tests. */
export function pipeSpec(pkg: string, name: string, def: PipeDef, params: Params, batchSize: number): PipeSpec {
  const label = `${pkg} ${name}`;
  const inputs = refsOf(def.inputs, params, 'inputs');
  const outputs = refsOf(def.outputs, params, 'outputs');
  return {
    label,
    inputs,
    outputs,
    ...(def.prepare ? { prepare: async () => def.prepare!(params) } : {}),
    ...(def.cleanup ? { cleanup: async () => def.cleanup!(params) } : {}),
    async body({ inputs: ins, outputs: outs }, io) {
      const sinks = Object.values(outs);
      if (def.run) {
        return def.run({ params, inputs: ins, outputs: outs, from: (s) => from(s, batchSize), ctx: io.ctx, dryRun: io.dryRun, log: io.log });
      }
      const names = Object.keys(ins);
      if (names.length !== 1) throw new IoError(`the pipe "${name}" has ${names.length} inputs: without a run() it copies exactly one, so write a run() to say how they combine`);
      if (sinks.length === 0) throw new IoError(`the pipe "${name}" has no outputs`);
      let flow = from(ins[names[0]!]!, batchSize);
      const transform = def.transform;
      if (isConverter(transform)) flow = flow.convert(transform);
      else if (transform) flow = flow.flatMap(async (row) => rowsOf(await transform(row, params)));
      await flow.to(...sinks);
    },
  };
}

/** The ends a pipe declares, when they do not depend on its parameters. */
function staticRefs(def: PipeDef['inputs']): Record<string, IoRef> | null {
  return def && typeof def === 'object' ? def : null;
}

/** `pf <pkg> list --json`: what the `pf io` browser reads (see `kit/src/run-catalog.ts`). */
/** Whether a pipe writes: one of its outputs is not harmless. Null while the outputs depend on the parameters. */
function pipeWrites(def: PipeDef): boolean | null {
  const outs = staticRefs(def.outputs);
  return outs ? Object.values(outs).some((r) => !ioAdapter(r.adapter)?.harmless) : def.outputs === undefined ? false : null;
}

/** A saga step that runs a pipe of the package in this process. The saga asked once, so the pipe does not ask again. */
function pipeStep(pkg: PipePackage, o: OwnStep, batchSize: number, ctx: Context): SagaStep {
  if (!('pipe' in o.step)) throw new IoError(`step "${o.label}" is not a pipe`);
  const name = o.step.pipe;
  const def = pkg.pipes[name]!;
  const values = stepParams(def.params, o.step.params, o.params, `step "${o.label}" (pipe ${name})`);
  const spec = pipeSpec(pkg.name, name, def, values, batchSize);
  const ends = (refs: Record<string, IoRef>): string => Object.values(refs).map((r) => r.adapter).join(', ') || 'nothing';
  return {
    id: o.id,
    label: o.label,
    kind: 'pipe',
    writes: Object.values(spec.outputs).some((r) => !ioAdapter(r.adapter)?.harmless),
    describe: () => [`pipe ${name}: reads ${ends(spec.inputs)}, writes ${ends(spec.outputs)}`],
    async run({ monitor, dryRun }) {
      await runPipe(spec, { ctx, dryRun, yes: true, batchSize, monitor });
    },
  };
}

export function pipeCatalog(pkg: PipePackage): ReturnType<typeof catalogDocument> {
  const items: CatalogItem[] = Object.entries(pkg.pipes).map(([name, def]) => {
    const ins = staticRefs(def.inputs);
    const outs = staticRefs(def.outputs);
    return {
      name,
      summary: def.summary,
      usage: pipeUsage(pkg.name, name, def),
      params: catalogParams(def.params),
      // A pipe writes when one of its outputs is not harmless (the terminal, memory). Unknown while the outputs depend on the parameters.
      writes: pipeWrites(def),
      inputs: ins ? Object.keys(ins) : null,
      outputs: outs ? Object.keys(outs) : null,
    };
  });
  const sagas = Object.entries(pkg.sagas ?? {}).map(([name, def]) =>
    sagaCatalog(pkg.name, name, def, (s) => ('pipe' in s ? pipeWrites(pkg.pipes[s.pipe]!) : null), ['[--batch-size <n>]']),
  );
  return catalogDocument('pipes', pkg.name, pkg.summary, items, sagas);
}

function listPipes(pkg: PipePackage, json = false): number {
  if (json) {
    process.stdout.write(JSON.stringify(pipeCatalog(pkg), null, 2) + '\n');
    return 0;
  }
  const rows = Object.entries(pkg.pipes).map(([name, def]) => ({ usage: pipeUsage(pkg.name, name, def), summary: def.summary }));
  for (const [name, def] of Object.entries(pkg.sagas ?? {})) {
    rows.push({ usage: sagaUsage(pkg.name, name, def, ['[--batch-size <n>]']), summary: `${def.summary} (saga: ${def.stages.map((s) => s.id).join(' > ')})` });
  }
  process.stdout.write(`${pkg.summary}\n${usageTable(rows, err())}\n`);
  say(err().dim('Asks before it writes (--yes skips it). --dry-run shows what each output would do. --batch-size <n> sets the rows per batch. --plain turns off the progress screen.'));
  return 0;
}

/**
 * A plugin for a set of named pipes. This is what a pipe package default-exports:
 *
 *   export default definePipes({
 *     name: 'billing-export',
 *     summary: 'Billing data to CSV',
 *     pipes: {
 *       monthly: {
 *         summary: 'Invoices of a month to a CSV file',
 *         params: { month: { required: true, help: 'YYYY-MM' }, out: { default: 'invoices.csv' } },
 *         inputs: ({ month }) => ({ invoices: dbSource({ connection: 'billing', query: sql`SELECT ... WHERE period = ${month}` }) }),
 *         outputs: ({ out }) => ({ file: csvSink({ path: out, mode: 'overwrite' }) }),
 *         transform: (row) => ({ ...row, amount: Number(row.amount) / 100 }),
 *       },
 *     },
 *   });
 *
 * `pf billing-export` lists the pipes; `pf billing-export monthly --month 2026-10 [--dry-run] [--yes]` runs one.
 * A pipe that needs more than copying with a `transform` has a `run` that does the coupling itself.
 */
export function definePipes(pkg: PipePackage): Plugin {
  if (!/^[a-z][a-z0-9-]*$/.test(pkg.name)) throw new Error(`pipe package name "${pkg.name}" must be lowercase letters, digits and dashes`);
  for (const [name, def] of Object.entries(pkg.pipes)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`pipe name "${name}" must be lowercase letters, digits and dashes`);
    if (def.run && def.transform) throw new Error(`pipe "${name}" has both run and transform: use one`);
  }
  if (pkg.sagas) validateSagas(pkg.name, pkg.sagas, { pipes: pkg.pipes }, Object.keys(pkg.pipes));

  const command: Command = {
    name: pkg.name,
    summary: pkg.summary,
    group: pkg.group ?? 'Tools',
    usage: `pf ${pkg.name} [pipe${pkg.sagas ? '|saga' : ''}] [--param value ...] [--dry-run] [--yes] [--batch-size <n>] [--plain]${pkg.sagas ? ' [--from <stage>] [--only <stage>]' : ''}`,
    async run(ctx, args) {
      const rest = [...args];
      const name = rest[0];
      if (!name || name === 'list' || name === 'help' || name === '--json') return listPipes(pkg, rest.includes('--json'));
      const saga = pkg.sagas && Object.hasOwn(pkg.sagas, name) ? pkg.sagas[name] : undefined;
      if (saga) {
        rest.shift();
        let batch = DEFAULT_BATCH_SIZE;
        return runSagaCommand({
          pkg: pkg.name,
          name,
          def: saga,
          ctx,
          args: rest,
          usage: sagaUsage(pkg.name, name, saga, ['[--batch-size <n>]']),
          takeExtras(r) {
            const raw = takeOption(r, '--batch-size');
            if (raw === undefined) return null;
            batch = Number(raw);
            return Number.isInteger(batch) && batch >= 1 ? null : `--batch-size must be a whole number of at least 1 (got "${raw}")`;
          },
          makeStep: (o) => pipeStep(pkg, o, batch, ctx),
        });
      }
      const def = Object.hasOwn(pkg.pipes, name) ? pkg.pipes[name] : undefined;
      if (!def) return usageError(`no pipe "${name}" in ${pkg.name}. Have: ${[...Object.keys(pkg.pipes), ...Object.keys(pkg.sagas ?? {})].join(', ')}`);
      rest.shift();

      const usage = pipeUsage(pkg.name, name, def);
      const yes = takeFlag(rest, '--yes', '-y');
      const dryRun = takeFlag(rest, '--dry-run', '-n');
      const plain = takeFlag(rest, '--plain', '--no-ui');
      const sizeRaw = takeOption(rest, '--batch-size');
      const batchSize = sizeRaw === undefined ? DEFAULT_BATCH_SIZE : Number(sizeRaw);
      if (!Number.isInteger(batchSize) || batchSize < 1) return usageError(`--batch-size must be a whole number of at least 1 (got "${String(sizeRaw)}")`, usage);
      const parsed = await parseParamsInteractive(def.params, rest);
      if ('error' in parsed) return usageError(parsed.error, usage);
      if (rest.length) return usageError(`unexpected ${rest.join(' ')}`, usage);

      const hintOf = (e: unknown): string | undefined => {
        const hint = (e as { hint?: unknown } | null)?.hint;
        return typeof hint === 'string' ? hint : undefined;
      };
      // On a terminal the run shows its progress, log and buttons (pause, cancel, run again); otherwise it prints lines.
      const session = await runSession({
        title: `${pkg.name} ${name}`,
        dryRun,
        plain,
        start: ({ monitor, dryRun: dry }) => runPipe(pipeSpec(pkg.name, name, def, parsed.values, batchSize), { ctx, dryRun: dry, yes, batchSize, monitor }),
        describeError: (e) => (e instanceof Error ? e.message : String(e)),
      });
      if (session.ok) return session.value?.ran ? 0 : 1;
      if (session.cancelled) {
        say(err().dim(`${pkg.name} ${name} was cancelled`));
        return sessionExit(session);
      }
      const e = session.error;
      // IoError and the errors of adapters (a missing connection says which command adds it) carry a hint.
      const hint = hintOf(e);
      if (e instanceof IoError || (e instanceof Error && hint !== undefined)) return fail((e as Error).message, hint);
      return fail(`${pkg.name} ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    },
  };
  const own = (ctx: Context): Entry[] => {
    const entries: Entry[] = [];
    for (const [name, def] of Object.entries(pkg.pipes)) {
      const usage = pipeUsage(pkg.name, name, def);
      entries.push({
        name: `${pkg.name} ${name}`,
        summary: def.summary,
        group: 'pipes',
        cli: usage,
        id: `${pkg.name}:${name}`,
        argv: [pkg.name, name],
        icon: 'play',
        featured: false,
        run: () => command.run(ctx, [name]),
      });
      entries.push({
        name: `${pkg.name} ${name} (dry run)`,
        summary: def.summary,
        group: 'pipes',
        cli: usage.replace('[--dry-run]', '--dry-run'),
        id: `${pkg.name}:${name}:dry-run`,
        argv: [pkg.name, name, '--dry-run'],
        icon: 'beaker',
        featured: false,
        run: () => command.run(ctx, [name, '--dry-run']),
      });
    }
    for (const [name, def] of Object.entries(pkg.sagas ?? {})) {
      const usage = sagaUsage(pkg.name, name, def, ['[--batch-size <n>]']);
      entries.push({
        name: `${pkg.name} ${name}`,
        summary: def.summary,
        group: 'sagas',
        cli: usage,
        id: `${pkg.name}:${name}`,
        argv: [pkg.name, name],
        icon: 'run-all',
        featured: false,
        run: () => command.run(ctx, [name]),
      });
      entries.push({
        name: `${pkg.name} ${name} (dry run)`,
        summary: def.summary,
        group: 'sagas',
        cli: usage.replace('[--dry-run]', '--dry-run'),
        id: `${pkg.name}:${name}:dry-run`,
        argv: [pkg.name, name, '--dry-run'],
        icon: 'beaker',
        featured: false,
        run: () => command.run(ctx, [name, '--dry-run']),
      });
    }
    return entries;
  };
  return {
    name: pkg.name,
    summary: pkg.summary,
    commands: [command],
    entries: (ctx) => [{ name: pkg.name, summary: pkg.summary, group: command.group, run: () => command.run(ctx, []) }],
    own,
  };
}
