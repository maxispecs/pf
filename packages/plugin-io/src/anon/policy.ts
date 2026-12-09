import type { IoRef, Row } from '@pulpfixer/kit/io';
import type { ParamDef, Params } from '@pulpfixer/kit/params';
import { CONVERTER_BRAND, ConvertError, convert, type ConvertSpec, type Converter } from '../convert.js';
import type { PipeDef, PipeRun } from '../define.js';
import { IoError } from '../errors.js';
import { Hasher } from './keyed.js';
import { KnownValues } from './known.js';
import { checkKeyName, readKey } from './keys.js';
import { isRule, isSkip, type AnonRule, type RuleContext, type TableSkip } from './rules.js';

/** The rules of one table (a rule for each column) or `anon.skip()`. */
export type TablePolicy = Record<string, AnonRule> | TableSkip;

export interface AnonymizationOptions {
  /** The name of the key (`pf io key create <name>`). It is read when the first row is converted, never at definition. */
  key: string;
  /** Every table by name, in the order they are copied (parents first, so foreign keys have something to point at). */
  tables: Record<string, TablePolicy>;
}

/** A pipe made from a policy: where each table comes from and where it goes. */
export interface PolicyPipe {
  summary: string;
  /** More flags for the pipe. `tables` is added by the policy. */
  params?: Record<string, ParamDef>;
  /** Where the rows of `table` come from. */
  from(table: string, params: Params): IoRef;
  /** Where the anonymized rows of `table` go. */
  to(table: string, params: Params): IoRef;
  /** Allow an output that is the same database connection (or file) as its input. Off by default: that overwrites real data with fakes. */
  allowSameConnection?: boolean;
}

export interface AnonPolicy {
  /** The key name. */
  readonly key: string;
  /** The tables that are copied, in order. */
  readonly tables: readonly string[];
  /** The tables the policy leaves out. */
  readonly skipped: readonly string[];
  /** The columns of a table that has rules, in the policy's order. */
  columns(table: string): readonly string[];
  /** The conversion of one table: it refuses a column with no rule, and a rule for a column that is not there. */
  table(name: string): Converter<Row>;
  /** A pipe that copies every table (or `--tables a,b`) from `from` to `to`, anonymized. */
  pipe(def: PolicyPipe): PipeDef;
  /**
   * Load what the rules need (the key, the text detector of a `scrub` rule) for these tables (default: all), before the
   * first row. A pipe from `pipe()` does it for you; call it yourself before running `table(name)` by hand. It reports a
   * missing key or detector with the command that fixes it.
   */
  prepare(tables?: readonly string[]): Promise<void>;
  /** Release what `prepare` loaded and forget the values learned during the run. A pipe from `pipe()` does it for you. */
  close(): Promise<void>;
}

const NAME_OK = (s: string): boolean => typeof s === 'string' && s !== '' && s !== '__proto__' && !s.includes(',');

const list = (names: string[]): string => names.join(', ');

function validate(options: AnonymizationOptions): { order: string[]; rules: Map<string, Map<string, AnonRule>>; skipped: string[] } {
  if (!options || typeof options !== 'object') throw new IoError('anonymization needs { key, tables }');
  checkKeyName(options.key);
  if (!options.tables || typeof options.tables !== 'object' || Array.isArray(options.tables)) throw new IoError('anonymization needs tables: an object of table name to its column rules');
  const order: string[] = [];
  const skipped: string[] = [];
  const rules = new Map<string, Map<string, AnonRule>>();
  for (const [table, spec] of Object.entries(options.tables)) {
    if (!NAME_OK(table)) throw new IoError(`"${table}" is not a usable table name (not empty, no comma)`);
    if (isSkip(spec)) {
      skipped.push(table);
      continue;
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new IoError(`table ${table}: give an object of column rules, or anon.skip()`);
    const columns = new Map<string, AnonRule>();
    for (const [column, rule] of Object.entries(spec)) {
      if (!NAME_OK(column)) throw new IoError(`table ${table}: "${column}" is not a usable column name`);
      if (!isRule(rule)) throw new IoError(`table ${table}, column ${column}: the rule must come from anon (anon.keep(), anon.email(), ...)`);
      columns.set(column, rule);
    }
    if (columns.size === 0) throw new IoError(`table ${table} has no columns: list every column with a rule, or use anon.skip() to leave the table out`);
    for (const [column, rule] of columns) {
      for (const needed of rule.needs ?? []) {
        if (!columns.has(needed)) throw new IoError(`table ${table}, column ${column}: the rule reads column "${needed}", which has no rule in this table`);
      }
    }
    rules.set(table, columns);
    order.push(table);
  }
  if (order.length === 0) throw new IoError('the policy copies no table: every table is skipped');
  return { order, rules, skipped };
}

/**
 * A policy for anonymizing tables: every column of every table has a rule, so nothing personal gets through
 * because someone forgot it. A column that has no rule, or a rule for a column that is no longer there, stops
 * the pipe (and the outputs discard what they held). The keyed rules map the same value to the same fake in
 * every table, so joins and foreign keys keep working.
 */
export function anonymization(options: AnonymizationOptions): AnonPolicy {
  const { order, rules, skipped } = validate(options);
  const keyName = options.key;

  let hasher: Hasher | undefined;
  /** The key, read once. A missing key is an `IoError` with the command that makes it. */
  const keyed = (): Hasher => (hasher ??= new Hasher(readKey(keyName)));

  const converters = new Map<string, Converter<Row>>();

  // Personal values seen so far, only kept when some rule will search for them (`scrub` with `known`).
  const wantsKnown = [...rules.values()].some((cols) => [...cols.values()].some((r) => r.wantsKnown));
  let known = new KnownValues();

  function tableConverter(name: string): Converter<Row> {
    const columns = rules.get(name);
    if (!columns) {
      if (skipped.includes(name)) throw new IoError(`table ${name} is skipped by the policy`);
      throw new IoError(`the policy has no table "${name}". Have: ${list(order)}`);
    }
    const names = [...columns.keys()];

    // One closure per column: the row in, the converted value out.
    const spec: ConvertSpec = {};
    for (const [column, rule] of columns) {
      spec[column] = (row: Row) => {
        const value = row[column];
        if (value === null || value === undefined) return null;
        const h = keyed();
        if (wantsKnown && rule.learns) known.add(rule.learns, value);
        const ctx: RuleContext = {
          table: name,
          column,
          row,
          known,
          hash: (namespace, v) => h.digest(namespace, v),
          stream: (namespace, v, bytes) => h.stream(namespace, v, bytes),
        };
        return rule.apply(value, ctx);
      };
    }
    const base = convert(spec);

    // Column sets already checked: a row with the same columns is not checked again.
    const seen = new Set<string>();
    const check = (row: Row, index: number | undefined): void => {
      const have = Object.keys(row);
      const id = have.join('\0');
      if (seen.has(id)) return;
      const missing = have.filter((c) => !columns.has(c));
      const absent = names.filter((c) => !Object.hasOwn(row, c));
      const at = index === undefined ? undefined : index + 1;
      const where = at === undefined ? '' : `row ${at}: `;
      if (missing.length) {
        throw new ConvertError(
          `table ${name}: ${where}${missing.length === 1 ? 'column' : 'columns'} ${list(missing)} ${missing.length === 1 ? 'has' : 'have'} no anonymization rule (add anon.keep() for a column that is not personal, anon.null() to drop it)`,
          undefined,
          undefined,
          at,
        );
      }
      if (absent.length) {
        throw new ConvertError(
          `table ${name}: ${where}the policy has ${absent.length === 1 ? 'a rule' : 'rules'} for ${absent.length === 1 ? 'a column' : 'columns'} that ${absent.length === 1 ? 'is' : 'are'} not in the data: ${list(absent)} (a typo, or the schema changed)`,
          undefined,
          undefined,
          at,
        );
      }
      seen.add(id);
    };

    const run = (row: Row, index?: unknown): Row => {
      const i = typeof index === 'number' ? index : undefined;
      if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new ConvertError(`table ${name}: convert needs a row (an object)`);
      keyed(); // a missing key stops here with its own message, not inside a field
      check(row, i);
      try {
        return base(row, i);
      } catch (e) {
        if (e instanceof ConvertError) throw new ConvertError(`table ${name}: ${e.message}`, e.hint, e.field, e.row);
        throw e;
      }
    };
    return Object.defineProperties(run, {
      fields: { value: Object.freeze(names) },
      spec: { value: base.spec },
      keep: { value: false },
      extend: {
        value: () => {
          throw new IoError(`the conversion of table ${name} comes from the policy and cannot be extended: add the column to the policy`);
        },
      },
      [CONVERTER_BRAND]: { value: true },
    }) as unknown as Converter<Row>;
  }

  function selected(params: Params): string[] {
    const raw = params.tables;
    if (raw === undefined || raw === '') return [...order];
    const wanted = String(raw)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = wanted.filter((t) => !order.includes(t));
    if (bad.length) {
      const skippedHit = bad.filter((t) => skipped.includes(t));
      throw new IoError(
        skippedHit.length
          ? `${list(skippedHit)} ${skippedHit.length === 1 ? 'is' : 'are'} skipped by the policy`
          : `unknown ${bad.length === 1 ? 'table' : 'tables'} ${list(bad)}. Have: ${list(order)}`,
      );
    }
    return order.filter((t) => wanted.includes(t));
  }

  /** An output that would overwrite its own input: the same db connection, or the same file. */
  function sameEnd(a: IoRef, b: IoRef): string | undefined {
    const ca = (a.config ?? {}) as Record<string, unknown>;
    const cb = (b.config ?? {}) as Record<string, unknown>;
    if (a.adapter === b.adapter && typeof ca.connection === 'string' && ca.connection === cb.connection) return `the connection "${ca.connection}"`;
    if (typeof ca.path === 'string' && ca.path === cb.path) return `the file ${ca.path}`;
    return undefined;
  }

  const preparedRules = new Set<AnonRule>();

  const policy: AnonPolicy = {
    key: keyName,
    tables: order,
    skipped,
    columns(table) {
      const c = rules.get(table);
      if (!c) throw new IoError(`the policy has no table "${table}"`);
      return [...c.keys()];
    },
    table(name) {
      let c = converters.get(name);
      if (!c) converters.set(name, (c = tableConverter(name)));
      return c;
    },
    async prepare(tables) {
      keyed(); // a missing key stops here with its own message
      for (const t of tables ?? order) {
        const columns = rules.get(t);
        if (!columns) throw new IoError(skipped.includes(t) ? `table ${t} is skipped by the policy` : `the policy has no table "${t}". Have: ${list(order)}`);
        for (const rule of columns.values()) {
          if (!rule.prepare || preparedRules.has(rule)) continue;
          await rule.prepare();
          preparedRules.add(rule);
        }
      }
    },
    async close() {
      known = new KnownValues();
      const done = [...preparedRules];
      preparedRules.clear();
      for (const rule of done) await rule.close?.();
    },
    pipe(def) {
      if (def.params && Object.hasOwn(def.params, 'tables')) throw new IoError('a policy pipe adds the "tables" flag itself: choose another name for yours');
      const build = (params: Params): { inputs: Record<string, IoRef>; outputs: Record<string, IoRef> } => {
        keyed(); // before anything is opened: a missing key is reported with its hint, not halfway
        const inputs: Record<string, IoRef> = {};
        const outputs: Record<string, IoRef> = {};
        for (const t of selected(params)) {
          inputs[t] = def.from(t, params);
          outputs[t] = def.to(t, params);
          const same = def.allowSameConnection ? undefined : sameEnd(inputs[t], outputs[t]);
          if (same) {
            throw new IoError(`table ${t} would be read from and written to ${same}: that overwrites the real data with fakes (write to another database or file; allowSameConnection: true allows it)`);
          }
        }
        return { inputs, outputs };
      };
      return {
        summary: def.summary,
        params: { ...def.params, tables: { help: `only these tables, comma separated (default: ${list(order)})` } },
        inputs: (params) => build(params).inputs,
        outputs: (params) => build(params).outputs,
        prepare: (params) => policy.prepare(selected(params)),
        cleanup: () => policy.close(),
        async run(p: PipeRun) {
          for (const t of selected(p.params)) {
            const result = await p.from(p.inputs[t]!).convert(policy.table(t)).to(p.outputs[t]!);
            p.log(`${t}: ${result.rows} rows`);
          }
        },
      };
    },
  };
  return policy;
}
