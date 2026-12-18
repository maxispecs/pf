import type { Context } from '@pulpfixer/kit/context';
import type { Plugin } from '@pulpfixer/kit/plugin';
import type { Command, Entry, Group } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { catalogDocument, catalogParams, type CatalogItem } from '@pulpfixer/kit/run-catalog';
import { RunCancelled, runSession, sessionExit, throwIfCancelled, type RunMonitor } from '@pulpfixer/kit/run-monitor';
import { runSagaCommand, sagaCatalog, sagaUsage, stepParams, validateSagas, type OwnStep, type SagaDef } from '@pulpfixer/kit/saga-define';
import type { SagaStep } from '@pulpfixer/kit/saga';
import { badge, termLine, usageTable } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { flagName, type ParamDef, type Params } from '@pulpfixer/kit/params';
import { parseParamsInteractive } from '@pulpfixer/kit/params-prompt';
import { withDb, type Db } from './client.js';
import { DbError } from './errors.js';
import { render, type Format } from './output.js';
import type { CompiledQuery } from '@pulpfixer/kit/db';

export { parseParams, type ParamDef, type Params, type ParsedParams } from '@pulpfixer/kit/params';

export interface QueryContext {
  ctx: Context;
  /** True under `--dry-run`: writes are shown, not run. */
  dryRun: boolean;
}

export interface QueryDef {
  summary: string;
  params?: Record<string, ParamDef>;
  /** The query changes data: it confirms first (`--yes` skips it) and honors `--dry-run`. Without this, writes are refused. */
  writes?: boolean;
  /** Return rows (an array of objects, or what `db.query` gives), or nothing. */
  run(db: Db, params: Params, q: QueryContext): unknown;
}

export interface QueryPackage {
  /** The command: `pf <name> <query>`. */
  name: string;
  summary: string;
  /** The connection to use unless `--db <name>` says otherwise (see `pf db add`). */
  connection: string;
  /** The driver `pf db add` suggests when the connection is missing. */
  driver?: string;
  group?: Group;
  queries: Record<string, QueryDef>;
  /**
   * Sagas: named runs of stages, each with steps that are queries of this package, `pf` commands or shell
   * commands. `pf <name> <saga> [--from <stage>] [--only <stage>] [--db <connection>]`. A query step's result
   * rows are counted, not printed. See `@pulpfixer/kit/saga-define`.
   */
  sagas?: Record<string, SagaDef>;
}

export type { SagaDef, SagaStageDef, SagaStepDef } from '@pulpfixer/kit/saga-define';

/** `pf revrec monthly --month <month> [--product <product>]`. */
export function queryUsage(pkg: string, name: string, def: QueryDef): string {
  const parts = Object.entries(def.params ?? {}).map(([k, p]) => {
    const arg = p.type === 'boolean' ? flagName(k) : `${flagName(k)} <${k}>`;
    return p.required ? arg : `[${arg}]`;
  });
  return ['pf', pkg, name, ...parts].join(' ');
}

const fail = (msg: string, hint?: string): number => {
  const c = err();
  process.stderr.write(`${badge.error(msg, c)}${hint ? `\n  ${c.dim('try')} ${termLine(hint, c)}` : ''}\n`);
  return 1;
};

/** `pf <pkg> list --json`: what the `pf io` browser reads (see `kit/src/run-catalog.ts`). */
export function queryCatalog(pkg: QueryPackage): ReturnType<typeof catalogDocument> {
  const items: CatalogItem[] = Object.entries(pkg.queries).map(([name, def]) => ({
    name,
    summary: def.summary,
    usage: queryUsage(pkg.name, name, def),
    params: catalogParams(def.params),
    writes: def.writes === true,
  }));
  const sagas = Object.entries(pkg.sagas ?? {}).map(([name, def]) =>
    sagaCatalog(pkg.name, name, def, (s) => ('query' in s ? pkg.queries[s.query]!.writes === true : null), ['[--db <connection>]']),
  );
  return catalogDocument('queries', pkg.name, pkg.summary, items, sagas);
}

function listQueries(pkg: QueryPackage, connection: string, json = false): number {
  if (json) {
    process.stdout.write(JSON.stringify(queryCatalog(pkg), null, 2) + '\n');
    return 0;
  }
  const c = out();
  const rows = Object.entries(pkg.queries).map(([name, def]) => ({
    usage: queryUsage(pkg.name, name, def),
    summary: def.summary + (def.writes ? ' (changes data)' : ''),
  }));
  for (const [name, def] of Object.entries(pkg.sagas ?? {})) {
    rows.push({ usage: sagaUsage(pkg.name, name, def, ['[--db <connection>]']), summary: `${def.summary} (saga: ${def.stages.map((s) => s.id).join(' > ')})` });
  }
  process.stdout.write(`${c.bold(pkg.summary)}\n${usageTable(rows, c)}\n`);
  process.stderr.write(
    `${err().dim(`Uses the "${connection}" connection (--db <name> for another). Output: --json, --csv. Changes data only after a confirmation (--yes skips it, --dry-run shows). --plain turns off the progress screen.`)}\n`,
  );
  return 0;
}

function formatOf(args: string[]): Format | string {
  const json = takeFlag(args, '--json');
  const csv = takeFlag(args, '--csv');
  const tbl = takeFlag(args, '--table');
  if ([json, csv, tbl].filter(Boolean).length > 1) return 'use one of --json, --csv, --table';
  return json ? 'json' : csv ? 'csv' : 'table';
}

/** What one run of a query needs. */
export interface QueryRunOptions {
  ctx: Context;
  /** The connection name. */
  connection: string;
  format: Format;
  params: Params;
  yes: boolean;
  dryRun: boolean;
  monitor: RunMonitor;
}

/**
 * One run of a query under a monitor: confirm if it writes, connect, run, and render the result to text.
 * Cancel closes the connection (the server drops the statement and rolls back an open transaction) and the
 * run fails with `RunCancelled`. The text is returned, not printed: the caller prints it after the view closes.
 */
export async function runQuery(pkg: QueryPackage, name: string, def: QueryDef, o: QueryRunOptions): Promise<{ ran: boolean; text: string }> {
  const { monitor, connection, yes, dryRun: dry } = o;
  const c = err();
  monitor.emit({ type: 'phase', phase: 'checking' });
  if (def.writes && !dry && !yes) {
    monitor.emit({ type: 'phase', phase: 'confirming' });
    if (!(await monitor.ask(`"${pkg.name} ${name}" changes data in the "${connection}" connection. Run it?`, { flag: '--yes' }))) {
      monitor.log(c.dim('nothing was run'));
      monitor.emit({ type: 'phase', phase: 'cancelled', detail: 'nothing was run' });
      return { ran: false, text: '' };
    }
  }
  const onDryWrite = (q: CompiledQuery) => {
    monitor.log(`${c.dim('would run')} ${q.text}${q.values.length ? c.dim(`   ${JSON.stringify(q.values, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`) : ''}`);
  };
  throwIfCancelled(monitor);
  monitor.emit({ type: 'phase', phase: 'opening', detail: `connecting to "${connection}"` });
  monitor.log(c.dim(`${dry ? 'dry run of' : 'running'} ${pkg.name} ${name} on "${connection}"`));
  const result = await withDb(
    connection,
    async (db) => {
      throwIfCancelled(monitor);
      monitor.emit({ type: 'phase', phase: 'running' });
      const running = Promise.resolve(def.run(db, o.params, { ctx: o.ctx, dryRun: dry }));
      running.catch(() => undefined);
      // Cancel closes the connection: the server drops the statement and rolls back an open transaction.
      let onAbort: () => void = () => undefined;
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => {
          void db.close().catch(() => undefined);
          reject(new RunCancelled());
        };
        if (monitor.signal.aborted) onAbort();
        else monitor.signal.addEventListener('abort', onAbort, { once: true });
      });
      cancelled.catch(() => undefined);
      try {
        return await Promise.race([running, cancelled]);
      } finally {
        monitor.signal.removeEventListener('abort', onAbort);
      }
    },
    { writes: def.writes ? (dry ? 'dry' : 'allow') : 'deny', onDryWrite, ...(pkg.driver ? { driver: pkg.driver } : {}) },
  );
  const n = Array.isArray(result) ? result.length : Array.isArray((result as { rows?: unknown } | null)?.rows) ? (result as { rows: unknown[] }).rows.length : undefined;
  if (n !== undefined) {
    monitor.emit({ type: 'counter', name: 'result', role: 'work', rows: n });
    monitor.log(c.dim(`${n} row${n === 1 ? '' : 's'}`));
  }
  return { ran: true, text: render(result, o.format, out()) };
}

/** A saga step that runs a query of the package. The saga asked once, so the query does not ask again. */
function queryStep(pkg: QueryPackage, o: OwnStep, connection: string, ctx: Context): SagaStep {
  if (!('query' in o.step)) throw new DbError(`step "${o.label}" is not a query`);
  const name = o.step.query;
  const def = pkg.queries[name]!;
  const values = stepParams(def.params, o.step.params, o.params, `step "${o.label}" (query ${name})`);
  return {
    id: o.id,
    label: o.label,
    kind: 'query',
    writes: def.writes === true,
    describe: () => [`query ${name} on "${connection}"${def.writes ? ' (changes data)' : ''}`],
    async run({ monitor, dryRun }) {
      await runQuery(pkg, name, def, { ctx, connection, format: 'table', params: values, yes: true, dryRun, monitor });
    },
  };
}

/**
 * A plugin for a set of named queries on one connection. This is what a query package default-exports:
 *
 *   export default defineQueries({
 *     name: 'revrec',
 *     summary: 'Revenue recognition',
 *     connection: 'billing',
 *     queries: {
 *       monthly: {
 *         summary: 'Recognized revenue for a month',
 *         params: { month: { required: true, help: 'YYYY-MM' } },
 *         run: (db, { month }) => db.all(sql`SELECT ... WHERE period = ${month}`),
 *       },
 *     },
 *   });
 *
 * `pf revrec` lists the queries; `pf revrec monthly --month 2026-10 [--csv|--json] [--db other]` runs one.
 */
export function defineQueries(pkg: QueryPackage): Plugin {
  if (pkg.sagas) validateSagas(pkg.name, pkg.sagas, { queries: pkg.queries }, Object.keys(pkg.queries));
  const command: Command = {
    name: pkg.name,
    summary: pkg.summary,
    group: pkg.group ?? 'Tools',
    usage: `pf ${pkg.name} [query${pkg.sagas ? '|saga' : ''}] [--param value ...] [--json|--csv] [--db <connection>] [--plain]${pkg.sagas ? ' [--from <stage>] [--only <stage>]' : ''}`,
    async run(ctx, args) {
      const rest = [...args];
      const dbOpt = takeOption(rest, '--db');
      const connection = dbOpt ?? pkg.connection;
      const name = rest[0];
      if (!name || name === 'list' || name === 'help') return listQueries(pkg, connection, rest.includes('--json'));
      const saga = pkg.sagas && Object.hasOwn(pkg.sagas, name) ? pkg.sagas[name] : undefined;
      if (saga) {
        rest.shift();
        return runSagaCommand({
          pkg: pkg.name,
          name,
          def: saga,
          ctx,
          args: rest,
          usage: sagaUsage(pkg.name, name, saga, ['[--db <connection>]']),
          makeStep: (o) => queryStep(pkg, o, connection, ctx),
        });
      }
      const def = Object.hasOwn(pkg.queries, name) ? pkg.queries[name] : undefined;
      if (!def) {
        process.stderr.write(`${badge.error(`no query "${name}" in ${pkg.name}. Have: ${[...Object.keys(pkg.queries), ...Object.keys(pkg.sagas ?? {})].join(', ')}`, err())}\n`);
        return 2;
      }
      rest.shift();

      const format = formatOf(rest);
      if (format !== 'table' && format !== 'json' && format !== 'csv') return (process.stderr.write(`${badge.error(format, err())}\n`), 2);
      const yes = takeFlag(rest, '--yes', '-y');
      const dryRun = takeFlag(rest, '--dry-run', '-n');
      const plain = takeFlag(rest, '--plain', '--no-ui');
      const parsed = await parseParamsInteractive(def.params, rest);
      if ('error' in parsed) return (process.stderr.write(`${badge.error(parsed.error, err())}\n  ${err().dim('usage')} ${termLine(queryUsage(pkg.name, name, def), err())}\n`), 2);
      if (rest.length) return (process.stderr.write(`${badge.error(`unexpected ${rest.join(' ')}`, err())}\n  ${err().dim('usage')} ${termLine(queryUsage(pkg.name, name, def), err())}\n`), 2);

      // On a terminal the run shows its phases, a log and a Cancel button; otherwise it prints lines. The result is
      // printed after the screen is closed, so it never mixes with the view.
      const session = await runSession({
        title: `${pkg.name} ${name}`,
        dryRun,
        plain,
        canPause: false,
        start: ({ monitor, dryRun: dry }) => runQuery(pkg, name, def, { ctx, connection, format, params: parsed.values, yes, dryRun: dry, monitor }),
      });
      if (session.ok) {
        const done = session.value!;
        if (!done.ran) return 1;
        if (done.text) process.stdout.write(done.text + '\n');
        return 0;
      }
      if (session.cancelled) {
        process.stderr.write(`${err().dim(`${pkg.name} ${name} was cancelled`)}\n`);
        return sessionExit(session);
      }
      const e = session.error;
      if (e instanceof DbError) return fail(e.message, e.hint);
      return fail(`${pkg.name} ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    },
  };
  const own = (ctx: Context): Entry[] => {
    const entries: Entry[] = [];
    for (const [name, def] of Object.entries(pkg.queries)) {
      const usage = queryUsage(pkg.name, name, def);
      entries.push({
        name: `${pkg.name} ${name}`,
        summary: def.summary,
        group: 'queries',
        cli: usage,
        id: `${pkg.name}:${name}`,
        argv: [pkg.name, name],
        icon: 'play',
        featured: false,
        run: () => command.run(ctx, [name]),
      });
      if (def.writes) {
        entries.push({
          name: `${pkg.name} ${name} (dry run)`,
          summary: def.summary,
          group: 'queries',
          cli: `${usage} --dry-run`,
          id: `${pkg.name}:${name}:dry-run`,
          argv: [pkg.name, name, '--dry-run'],
          icon: 'beaker',
          featured: false,
          run: () => command.run(ctx, [name, '--dry-run']),
        });
      }
    }
    for (const [name, def] of Object.entries(pkg.sagas ?? {})) {
      const usage = sagaUsage(pkg.name, name, def, ['[--db <connection>]']);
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
