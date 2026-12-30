import type { Row } from '@pulpfixer/kit/io';
import { IoError } from './errors.js';

/**
 * Conversions: a definition that looks like the row it produces.
 *
 *   const invoice = convert({
 *     id: 'invoice_id',                              // a string copies a column
 *     customer: { name: 'cust_name' },               // an object nests
 *     amount: field.decimal('amount_cents').shift(-2), // a field converts, strictly
 *     label: (row) => `${row.first} ${row.last}`,    // a function computes
 *   });
 *
 * The result is a function `(row, index?) => row` with an inferred output type, so it is a `transform`,
 * a `.map` callback or a `.convert` step. A value that cannot be converted throws a `ConvertError` that names
 * the row, the field and the column: nothing is guessed and nothing is skipped.
 */

/** A conversion that failed for one value. `field` is the output path (`customer.email`), `row` is 1-based. */
export class ConvertError extends IoError {
  constructor(
    message: string,
    hint?: string,
    readonly field?: string,
    readonly row?: number,
  ) {
    super(message, hint);
    this.name = 'ConvertError';
  }
}

/** Why one value was refused, before the row and field are known. */
class Failure extends Error {
  constructor(
    readonly reason: string,
    readonly value?: unknown,
    readonly hint?: string,
    readonly empty = false,
  ) {
    super(reason);
  }
}

const isMissing = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** A column by its exact name first, then as a dotted path through nested objects and arrays. */
function pick(row: Row, path: string): unknown {
  if (Object.hasOwn(row, path)) return row[path];
  if (!path.includes('.')) return undefined;
  let cur: unknown = row;
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Row)[part];
  }
  return cur;
}

const SHOWN_MAX = 40;
function show(v: unknown): string {
  let s: string;
  if (typeof v === 'string') s = JSON.stringify(v);
  else if (typeof v === 'bigint') s = String(v);
  else if (v instanceof Date) s = Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
  else {
    try {
      s = JSON.stringify(v) ?? String(v);
    } catch {
      s = String(v);
    }
  }
  return s.length > SHOWN_MAX ? `${s.slice(0, SHOWN_MAX - 1)}…` : s;
}

interface FieldState {
  missing?: { value: unknown };
  rescue?: { value: unknown };
  /** Where the raw value comes from when it is not a column (a formula). `source` is then only a label for errors. */
  read?: (row: Row) => unknown;
}

/**
 * One typed conversion of one column. Fields are immutable: every step returns a new one.
 * `optional`, `default` and `catch` end a field (they say what happens when there is no usable value), so
 * they come last: `field.number('qty').div(10).optional()`.
 */
export class Field<T> {
  constructor(
    /** The column read (an exact name or a dotted path), or undefined for a constant. */
    readonly source: string | undefined,
    protected readonly parse: (raw: unknown) => T,
    protected readonly state: FieldState = {},
  ) {}

  /** The converted value of this field in `row`. Throws a plain `Error` naming the column when it cannot. */
  read(row: Row): T {
    try {
      return this.fromRow(row);
    } catch (e) {
      if (e instanceof Failure) throw new Error(describe(e, this.source));
      throw e;
    }
  }

  /**
   * The same field, reading its raw value with `read` instead of from a column (a formula, a lookup table).
   * `label` names it in errors. Steps chained afterwards (`trim`, `shift`, ...) work as usual.
   */
  readWith(label: string, read: (row: Row) => unknown): this {
    const Self = this.constructor as new (source: string | undefined, parse: (raw: unknown) => T, state: FieldState) => this;
    return new Self(label, this.parse, { ...this.state, read });
  }

  /** @internal Throws `Failure`; `convert` turns it into a `ConvertError`. */
  fromRow(row: Row): T {
    try {
      const reads = this.state.read !== undefined || this.source !== undefined;
      const raw = this.state.read ? this.state.read(row) : this.source === undefined ? undefined : pick(row, this.source);
      if (reads && isMissing(raw)) {
        if (this.state.missing) return this.state.missing.value as T;
        throw new Failure('is empty', raw, `make it optional or give it a default: ${this.source} has no value in this row`, true);
      }
      return this.parse(raw);
    } catch (e) {
      if (e instanceof Failure && this.state.rescue) return this.state.rescue.value as T;
      throw e;
    }
  }
}

/** A field that can still be chained: the typed builders return these. */
export class Step<T> extends Field<T> {
  protected next<U>(parse: (raw: unknown) => U): Step<U> {
    return new Step(this.source, parse, this.state as FieldState);
  }

  /** Change the converted value. A throw becomes a conversion error for this field. */
  map<U>(fn: (value: T) => U): Step<U> {
    return this.next((raw) => {
      const value = this.parse(raw);
      try {
        return fn(value);
      } catch (e) {
        if (e instanceof Failure) throw e;
        throw new Failure(`cannot be converted (${e instanceof Error ? e.message : String(e)})`, raw);
      }
    });
  }

  /** What happens without a usable value, both at once (`optional` / `default` and `catch`). Used by the JSON loader. */
  ends(missing?: { value: unknown }, rescue?: { value: unknown }): Field<any> {
    return new Field<any>(this.source, this.parse, { ...this.state, ...(missing ? { missing } : {}), ...(rescue ? { rescue } : {}) });
  }

  /** No value (missing, null or empty text) gives null instead of an error. */
  optional(): Field<T | null> {
    return new Field<T | null>(this.source, this.parse, { ...this.state, missing: { value: null } });
  }

  /** No value (missing, null or empty text) gives `value` instead of an error. */
  default(value: T): Field<T> {
    return new Field<T>(this.source, this.parse, { ...this.state, missing: { value } });
  }

  /** Any value that cannot be converted (and a missing one) gives `value`. Use it for data you decided to forgive. */
  catch<V>(value: V): Field<T | V> {
    return new Field<T | V>(this.source, this.parse, { ...this.state, rescue: { value } });
  }
}

function describe(f: Failure, source: string | undefined): string {
  if (f.empty) return `${source ?? 'the value'} is empty`;
  return source === undefined ? `${show(f.value)} ${f.reason}` : `${show(f.value)} in ${source} ${f.reason}`;
}

// ---- text ----

function toText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'bigint' || typeof raw === 'boolean') return String(raw);
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.toISOString();
  throw new Failure('is not text', raw);
}

export class TextField extends Step<string> {
  /** Cut spaces at both ends. */
  trim(): TextField {
    return new TextField(this.source, (raw) => this.parse(raw).trim(), this.state);
  }

  lower(): TextField {
    return new TextField(this.source, (raw) => this.parse(raw).toLowerCase(), this.state);
  }

  upper(): TextField {
    return new TextField(this.source, (raw) => this.parse(raw).toUpperCase(), this.state);
  }
}

// ---- numbers ----

const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;

function toNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Failure('is not a number', raw);
    return raw;
  }
  if (typeof raw === 'bigint') {
    if (raw > BigInt(Number.MAX_SAFE_INTEGER) || raw < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Failure('is too large for a number', raw, 'field.decimal keeps every digit, as text');
    }
    return Number(raw);
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!PLAIN_NUMBER.test(s)) throw new Failure('is not a number', raw);
    const n = Number(s);
    if (!/[.]/.test(s) && !Number.isSafeInteger(n)) throw new Failure('is too large for a number', raw, 'field.decimal keeps every digit, as text');
    return n;
  }
  throw new Failure('is not a number', raw);
}

function wholeNumber(n: number, raw: unknown): number {
  if (!Number.isInteger(n)) throw new Failure('is not a whole number', raw);
  return n;
}

function checkFactor(n: number, what: string): void {
  if (!Number.isFinite(n) || n === 0) throw new ConvertError(`${what} needs a finite number other than 0 (got ${String(n)})`);
}

export class NumberField extends Step<number> {
  /** Divide. This is floating point: money belongs in `field.decimal`. */
  div(n: number): NumberField {
    checkFactor(n, 'div');
    return new NumberField(this.source, (raw) => this.parse(raw) / n, this.state);
  }

  /** Multiply. This is floating point: money belongs in `field.decimal`. */
  times(n: number): NumberField {
    checkFactor(n, 'times');
    return new NumberField(this.source, (raw) => this.parse(raw) * n, this.state);
  }

  /** Round to `places` decimals (half away from zero). */
  round(places = 0): NumberField {
    if (!Number.isInteger(places) || places < 0 || places > 15) throw new ConvertError(`round needs a whole number of places from 0 to 15 (got ${String(places)})`);
    return new NumberField(
      this.source,
      (raw) => {
        const v = this.parse(raw);
        const r = Number(`${Math.round(Number(`${Math.abs(v)}e${places}`))}e-${places}`);
        return v < 0 ? -r : r;
      },
      this.state,
    );
  }
}

// ---- exact decimals, as text ----

interface Dec {
  neg: boolean;
  /** Every digit, the integer part then the fractional part. At least `scale` long. */
  digits: string;
  /** How many of the last digits are fractional. */
  scale: number;
}

const DEC = /^([+-])?(\d*)(?:\.(\d*))?$/;
const MAX_SHIFT = 100;

function settle(d: Dec): Dec {
  return /^0*$/.test(d.digits) ? { ...d, neg: false } : d;
}

function parseDec(s: string): Dec | null {
  const m = DEC.exec(s.trim());
  if (!m) return null;
  const int = m[2] ?? '';
  const frac = m[3] ?? '';
  if (int === '' && frac === '') return null;
  return settle({ neg: m[1] === '-', digits: int + frac, scale: frac.length });
}

function toDec(raw: unknown): Dec {
  let text: string | undefined;
  if (typeof raw === 'string') text = raw;
  else if (typeof raw === 'bigint') text = String(raw);
  else if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (Number.isInteger(raw) && !Number.isSafeInteger(raw)) throw new Failure('is too large to keep exactly as a number', raw, 'read the column as text');
    text = String(raw);
    if (/e/i.test(text)) throw new Failure('is too large or small to keep exactly as a number', raw, 'read the column as text');
  }
  const d = text === undefined ? null : parseDec(text);
  if (!d) throw new Failure('is not a decimal number', raw);
  return d;
}

function decText(d: Dec): string {
  const digits = d.digits.padStart(d.scale + 1, '0');
  const cut = digits.length - d.scale;
  const int = digits.slice(0, cut).replace(/^0+(?=\d)/, '');
  const frac = digits.slice(cut);
  return `${d.neg ? '-' : ''}${int}${d.scale > 0 ? `.${frac}` : ''}`;
}

function shiftDec(d: Dec, n: number): Dec {
  let scale = d.scale - n;
  let digits = d.digits;
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  return settle({ neg: d.neg, digits: digits.padStart(scale, '0'), scale });
}

function placesDec(d: Dec, n: number): Dec {
  if (d.scale <= n) return settle({ ...d, digits: d.digits + '0'.repeat(n - d.scale), scale: n });
  const cut = d.scale - n;
  const at = d.digits.length - cut;
  let keep = d.digits.slice(0, at) || '0';
  if ((d.digits[at] ?? '0') >= '5') keep = (BigInt(keep) + 1n).toString();
  return settle({ neg: d.neg, digits: keep.padStart(n, '0'), scale: n });
}

function checkWhole(n: number, what: string, min: number, max: number): void {
  if (!Number.isInteger(n) || n < min || n > max) throw new ConvertError(`${what} needs a whole number from ${min} to ${max} (got ${String(n)})`);
}

/** A decimal number kept as text, digit for digit: nothing goes through floating point. */
export class DecimalField extends Step<string> {
  /** Move the decimal point: `shift(-2)` turns cents `1234` into `"12.34"`, `shift(3)` turns `"1.5"` into `"1500"`. */
  shift(n: number): DecimalField {
    checkWhole(n, 'shift', -MAX_SHIFT, MAX_SHIFT);
    return new DecimalField(this.source, (raw) => decText(shiftDec(toDec(this.parse(raw)), n)), this.state);
  }

  /** Exactly `n` decimals: pads with zeros, or rounds half away from zero. */
  places(n: number): DecimalField {
    checkWhole(n, 'places', 0, MAX_SHIFT);
    return new DecimalField(this.source, (raw) => decText(placesDec(toDec(this.parse(raw)), n)), this.state);
  }
}

// ---- booleans ----

const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', '1', 'on']);
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', '0', 'off']);

function toBool(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (raw === 1 || raw === 1n) return true;
  if (raw === 0 || raw === 0n) return false;
  if (typeof raw === 'string') {
    const w = raw.trim().toLowerCase();
    if (TRUE_WORDS.has(w)) return true;
    if (FALSE_WORDS.has(w)) return false;
  }
  throw new Failure('is not true or false', raw, 'accepted: true/false, yes/no, y/n, t/f, on/off, 1/0');
}

// ---- dates ----

export type DateFormat = 'iso' | 'epoch-s' | 'epoch-ms';

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

function fromIso(s: string, raw: unknown): Date {
  const m = ISO.exec(s.trim());
  if (!m) throw new Failure('is not an ISO date', raw, 'use field.date(column, "epoch-s") or "epoch-ms" for numbers; ISO is 2026-10-31 or 2026-10-31T12:30:00Z');
  const [y, mo, d, h = 0, mi = 0, sec = 0] = [m[1], m[2], m[3], m[4], m[5], m[6]].map((x) => (x === undefined ? undefined : Number(x))) as number[];
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
  let offset = 0;
  const zone = m[8];
  if (zone && zone.toUpperCase() !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2) || '0');
    if (oh > 23 || om > 59) throw new Failure('has an invalid time zone', raw);
    offset = (zone[0] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const date = new Date(Date.UTC(y!, mo! - 1, d!, h, mi, sec, ms));
  const real = date.getUTCFullYear() === y && date.getUTCMonth() === mo! - 1 && date.getUTCDate() === d && date.getUTCHours() === h && date.getUTCMinutes() === mi && date.getUTCSeconds() === sec;
  if (!real) throw new Failure('is not a real date', raw);
  return new Date(date.getTime() - offset * 60_000);
}

/** A `Date` from ISO 8601 text (no zone means UTC), or null when the text is not one. */
export function parseIsoDate(text: string): Date | null {
  try {
    return fromIso(text, text);
  } catch {
    return null;
  }
}

function dateParser(format: DateFormat): (raw: unknown) => Date {
  return (raw) => {
    if (raw instanceof Date) {
      if (Number.isNaN(raw.getTime())) throw new Failure('is not a valid date', raw);
      return new Date(raw.getTime());
    }
    if (format === 'iso') {
      if (typeof raw === 'string') return fromIso(raw, raw);
      throw new Failure('is not an ISO date', raw, 'for numbers use field.date(column, "epoch-s") or "epoch-ms"');
    }
    const n = typeof raw === 'string' && /^[+-]?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : raw;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Failure(`is not an epoch in ${format === 'epoch-s' ? 'seconds' : 'milliseconds'}`, raw);
    const date = new Date(format === 'epoch-s' ? n * 1000 : n);
    if (Number.isNaN(date.getTime())) throw new Failure('is out of range for a date', raw);
    return date;
  };
}

export class DateField extends Step<Date> {
  /** The date as ISO 8601 text (`2026-10-31T12:30:00.000Z`). */
  iso(): Step<string> {
    return new Step(this.source, (raw) => this.parse(raw).toISOString(), this.state);
  }
}

// ---- builders ----

function checkSource(source: string, what: string): string {
  if (typeof source !== 'string' || source === '') throw new ConvertError(`${what} needs the name of a column`);
  return source;
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Failure('is not valid JSON', raw);
  }
}

/** The typed builders of a conversion: `field.number('qty')`, `field.date('created', 'epoch-s')`, ... */
export const field = {
  /** Text. Numbers, booleans and dates become their text. */
  text: (source: string): TextField => new TextField(checkSource(source, 'field.text'), toText),
  /** A finite number from a number or plain decimal text (no hex, no exponent). Too large to be exact is an error: use `decimal`. */
  number: (source: string): NumberField => new NumberField(checkSource(source, 'field.number'), toNumber),
  /** A whole number. */
  int: (source: string): NumberField => new NumberField(checkSource(source, 'field.int'), (raw) => wholeNumber(toNumber(raw), raw)),
  /** An exact decimal kept as text (`"12.34"`), for money and anything that must not go through floating point. */
  decimal: (source: string): DecimalField => new DecimalField(checkSource(source, 'field.decimal'), (raw) => decText(toDec(raw))),
  /** true/false, yes/no, y/n, t/f, on/off, 1/0. */
  bool: (source: string): Step<boolean> => new Step(checkSource(source, 'field.bool'), toBool),
  /** A `Date` from ISO text (no zone means UTC), a `Date`, or an epoch when `format` says so. */
  date: (source: string, format: DateFormat = 'iso'): DateField => {
    if (format !== 'iso' && format !== 'epoch-s' && format !== 'epoch-ms') throw new ConvertError(`field.date format must be "iso", "epoch-s" or "epoch-ms" (got ${String(format)})`);
    return new DateField(checkSource(source, 'field.date'), dateParser(format));
  },
  /** JSON text parsed into a value; a value that is already an object or array is kept. */
  json: (source: string): Step<unknown> => new Step(checkSource(source, 'field.json'), parseJson),
  /** One of a fixed list. The output type is the union of the values. */
  oneOf: <const T extends string | number>(source: string, values: readonly [T, ...T[]]): Step<T> => {
    checkSource(source, 'field.oneOf');
    if (!Array.isArray(values) || values.length === 0) throw new ConvertError('field.oneOf needs a list of values');
    const list = [...values];
    return new Step(source, (raw) => {
      const text = typeof raw === 'string' ? raw.trim() : raw;
      const hit = list.find((v) => v === text || String(v) === String(text));
      if (hit === undefined) throw new Failure(`is not one of ${list.map(String).join(', ')}`, raw);
      return hit;
    });
  },
  /** The same value in every row. */
  const: <T>(value: T): Step<T> => new Step<T>(undefined, () => value),
};

// ---- convert ----

/** What one output key is made of. */
export type SpecValue = string | Field<any> | ((row: Row) => unknown) | ConvertSpec;

export interface ConvertSpec {
  [key: string]: SpecValue;
}

type NoUndefined<R> = R extends undefined ? null : R;

type ConvertedValue<V> =
  V extends Field<infer T> ? T : V extends string ? unknown : V extends (...args: never[]) => infer R ? NoUndefined<R> : V extends object ? Converted<V> : never;

/** The row a spec produces. */
export type Converted<S> = { [K in keyof S]: ConvertedValue<S[K]> };

type Merge<A, B> = string extends keyof A ? A & B : Omit<A, keyof B> & B;

/** A conversion: call it on a row. It is also what `transform` and `Flow.map` / `Flow.convert` take. */
export interface Converter<Out = Row> {
  /**
   * `index` (a 0-based row number) only makes errors say which row failed. It is typed `unknown` so a converter
   * also fits `transform(row, params)`, where the pipe passes the params and pf supplies the row number itself.
   */
  (row: Row, index?: unknown): Out;
  /** The output keys, in order (with `keep`, the input's own columns come first at run time). */
  readonly fields: readonly string[];
  readonly spec: ConvertSpec;
  readonly keep: boolean;
  /** A new converter with more fields; a key that exists is replaced as a whole. */
  extend<E extends ConvertSpec>(more: E): Converter<Merge<Out, Converted<E>>>;
}

export interface ConvertOptions {
  /** Start from the input row and apply the spec over it, instead of producing only the spec's keys. */
  keep?: boolean;
}

/** What marks a function as a converter (`Symbol.for`, so every copy of plugin-io agrees). */
export const CONVERTER_BRAND = Symbol.for('pulpfixer.converter');
const BRAND = CONVERTER_BRAND;

export const isConverter = (v: unknown): v is Converter<any> => typeof v === 'function' && (v as unknown as Record<symbol, unknown>)[BRAND] === true;

type Node = (row: Row, index: number | undefined) => unknown;

function failed(e: unknown, path: string, source: string | undefined, index: number | undefined): Error {
  if (e instanceof ConvertError) return e;
  const where = index === undefined ? '' : `row ${index + 1}, `;
  const row = index === undefined ? undefined : index + 1;
  if (e instanceof Failure) return new ConvertError(`${where}field "${path}": ${describe(e, source)}`, e.hint, path, row);
  return new ConvertError(`${where}field "${path}": ${e instanceof Error ? e.message : String(e)}`, undefined, path, row);
}

function compileValue(v: unknown, path: string): Node {
  if (typeof v === 'string') {
    checkSource(v, `field "${path}"`);
    return (row) => pick(row, v) ?? null;
  }
  if (v instanceof Field) {
    return (row, index) => {
      try {
        return v.fromRow(row);
      } catch (e) {
        throw failed(e, path, v.source, index);
      }
    };
  }
  if (typeof v === 'function') {
    const fn = v as (row: Row) => unknown;
    return (row, index) => {
      try {
        return fn(row) ?? null;
      } catch (e) {
        throw failed(e, path, undefined, index);
      }
    };
  }
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    const entries = compileSpec(v as ConvertSpec, path);
    return (row, index) => build(entries, {}, row, index);
  }
  throw new ConvertError(`field "${path}" must be a column name, a field, a function or an object (got ${show(v)})`);
}

function compileSpec(spec: ConvertSpec, prefix: string): Array<[string, Node]> {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) throw new ConvertError('convert needs an object that says what each output field is made of');
  return Object.entries(spec).map(([key, value]) => {
    if (key === '__proto__') throw new ConvertError('"__proto__" cannot be a field name');
    return [key, compileValue(value, prefix ? `${prefix}.${key}` : key)];
  });
}

function build(entries: Array<[string, Node]>, out: Row, row: Row, index: number | undefined): Row {
  for (const [key, node] of entries) out[key] = node(row, index);
  return out;
}

/**
 * Define a conversion. A string copies a column (exact name first, then a dotted path into nested data), a
 * `field.*` converts one, a function computes from the whole input row, an object nests. A missing value is
 * `null`, so every row has the same keys.
 */
export function convert<const S extends ConvertSpec>(spec: S, options: { keep: true }): Converter<{ [key: string]: unknown } & Converted<S>>;
export function convert<const S extends ConvertSpec>(spec: S, options?: { keep?: false }): Converter<Converted<S>>;
export function convert(spec: ConvertSpec, options: ConvertOptions = {}): Converter<Row> {
  const keep = options.keep === true;
  const entries = compileSpec(spec, '');
  const run = (row: Row, index?: unknown): Row => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new ConvertError(`${typeof index === 'number' ? `row ${index + 1}: ` : ''}convert needs a row (an object), got ${row === null ? 'null' : typeof row}`);
    }
    return build(entries, keep ? { ...row } : {}, row, typeof index === 'number' ? index : undefined);
  };
  return Object.defineProperties(run, {
    fields: { value: Object.freeze(entries.map(([k]) => k)) },
    spec: { value: spec },
    keep: { value: keep },
    extend: { value: (more: ConvertSpec) => convert({ ...spec, ...more }, { keep } as { keep: true }) },
    [BRAND]: { value: true },
  }) as unknown as Converter<Row>;
}

/**
 * Building blocks of mxspec (the formula language and the JSON loaders) (same package, not part of the API):
 * the strict coercions, the exact decimal arithmetic and the `Failure` they throw.
 * @internal
 */
export const internals = { Failure, pick, show, toText, toNumber, wholeNumber, toBool, toDec, decText, shiftDec, placesDec, dateParser, isMissing };
export type { Dec };
