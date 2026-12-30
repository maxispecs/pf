import { internals } from '../convert.js';
import { FormulaError } from './parse.js';

const { Failure, toText, toNumber, toBool, toDec, decText, placesDec, dateParser, isMissing } = internals;

/** The longest text a function may produce. */
export const MAX_TEXT = 1_048_576;
const MAX_PAD = 1000;
const DAY_MS = 86_400_000;

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth'];
const nth = (i: number): string => ORDINAL[i] ?? `#${i + 1}`;

/** What a built-in function sees: its arguments, coerced strictly. No error ever carries a value. */
export interface Call {
  readonly name: string;
  readonly args: readonly unknown[];
  text(i: number): string;
  num(i: number): number;
  whole(i: number, min?: number): number;
  bool(i: number): boolean;
  date(i: number): Date;
  has(i: number): boolean;
  fail(message: string): never;
}

export interface FnDef {
  min: number;
  max: number;
  /** Arguments arrive as thunks and are evaluated only when asked (`if`, `coalesce`). */
  lazy?: boolean;
  /** The function sees null arguments itself. Otherwise a null argument gives null. */
  nulls?: 'pass';
  run(c: Call): unknown;
}

const reasonOf = (e: unknown): string => (e instanceof Failure ? e.reason : e instanceof Error ? e.message : String(e));

export function makeCall(name: string, args: readonly unknown[]): Call {
  const guard = <T>(i: number, fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof FormulaError) throw e;
      throw new FormulaError(`${name}(): the ${nth(i)} value ${reasonOf(e)}`);
    }
  };
  return {
    name,
    args,
    text: (i) => guard(i, () => toText(args[i])),
    num: (i) => guard(i, () => toNumber(args[i])),
    whole: (i, min) => {
      const n = guard(i, () => toNumber(args[i]));
      if (!Number.isInteger(n) || (min !== undefined && n < min)) throw new FormulaError(`${name}(): the ${nth(i)} value must be a whole number${min !== undefined ? ` of at least ${min}` : ''}`);
      return n;
    },
    bool: (i) => guard(i, () => toBool(args[i])),
    date: (i) => guard(i, () => dateParser('iso')(args[i])),
    has: (i) => args[i] !== undefined && args[i] !== null,
    fail: (message) => {
      throw new FormulaError(`${name}(): ${message}`);
    },
  };
}

// ---- shared meaning of values ----

const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;

function numLike(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && PLAIN_NUMBER.test(v.trim())) return Number(v.trim());
  return undefined;
}

/** `=`: null equals only null; a number and numeric text compare as numbers; otherwise same type and value. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  const aNum = typeof a === 'number' || typeof a === 'bigint';
  const bNum = typeof b === 'number' || typeof b === 'bigint';
  if (aNum && bNum) return Number(a) === Number(b);
  if (aNum && typeof b === 'string') return numLike(b) === Number(a);
  if (bNum && typeof a === 'string') return numLike(a) === Number(b);
  return a === b;
}

/** Order for `<` `>`: numbers (or numbers against numeric text), dates, or two texts. Null when it cannot be told. */
export function compareValues(a: unknown, b: unknown, op: string): number {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  const aNum = typeof a === 'number' || typeof a === 'bigint';
  const bNum = typeof b === 'number' || typeof b === 'bigint';
  if (aNum || bNum) {
    const x = aNum ? Number(a) : numLike(a);
    const y = bNum ? Number(b) : numLike(b);
    if (x === undefined || y === undefined) throw new FormulaError(`${op} cannot compare a number with a value that is not a number`);
    return x - y;
  }
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  throw new FormulaError(`${op} compares numbers, dates or texts of the same kind`);
}

/** `and` / `or` / `not` / `if`: null and blank text are false; text such as yes/no/1/0 is read like `field.bool`. */
export function truthy(v: unknown, what: string): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && v.trim() === '') return false;
  try {
    return toBool(v);
  } catch (e) {
    throw new FormulaError(`${what} needs true or false but the value ${reasonOf(e)}`);
  }
}

function limitText(s: string, name: string): string {
  if (s.length > MAX_TEXT) throw new FormulaError(`${name}(): the result is longer than ${MAX_TEXT} characters`);
  return s;
}

const chars = (s: string): string[] => [...s];

function roundHalfAway(v: number, places: number): number {
  const r = Number(`${Math.round(Number(`${Math.abs(v)}e${places}`))}e-${places}`);
  return v < 0 ? -r : r;
}

function pad2(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

function formatDate(d: Date, pattern: string): string {
  const tokens: Array<[string, () => string]> = [
    ['yyyy', () => pad2(d.getUTCFullYear(), 4)],
    ['mm', () => pad2(d.getUTCMonth() + 1)],
    ['dd', () => pad2(d.getUTCDate())],
    ['HH', () => pad2(d.getUTCHours())],
    ['MM', () => pad2(d.getUTCMinutes())],
    ['SS', () => pad2(d.getUTCSeconds())],
  ];
  let out = '';
  for (let i = 0; i < pattern.length; ) {
    const hit = tokens.find(([t]) => pattern.startsWith(t, i));
    if (hit) {
      out += hit[1]();
      i += hit[0].length;
    } else {
      out += pattern[i];
      i++;
    }
  }
  return out;
}

function parseJsonText(c: Call): unknown {
  const v = c.args[0];
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return c.fail('the text is not valid JSON');
  }
}

const SEP_MAX = Number.POSITIVE_INFINITY;

const DEFS: Record<string, FnDef> = {
  // ---- text ----
  upper: { min: 1, max: 1, run: (c) => c.text(0).toUpperCase() },
  lower: { min: 1, max: 1, run: (c) => c.text(0).toLowerCase() },
  trim: { min: 1, max: 1, run: (c) => c.text(0).trim() },
  left: { min: 2, max: 2, run: (c) => chars(c.text(0)).slice(0, c.whole(1, 0)).join('') },
  right: {
    min: 2,
    max: 2,
    run: (c) => {
      const s = chars(c.text(0));
      const n = c.whole(1, 0);
      return n === 0 ? '' : s.slice(-n).join('');
    },
  },
  substr: {
    min: 2,
    max: 3,
    run: (c) => {
      const s = chars(c.text(0));
      const start = c.whole(1, 1) - 1;
      return (c.has(2) ? s.slice(start, start + c.whole(2, 0)) : s.slice(start)).join('');
    },
  },
  replace: {
    min: 3,
    max: 3,
    run: (c) => {
      const find = c.text(1);
      if (find === '') c.fail('the text to find is empty');
      return limitText(c.text(0).split(find).join(c.text(2)), 'replace');
    },
  },
  length: { min: 1, max: 1, run: (c) => chars(c.text(0)).length },
  split: {
    min: 3,
    max: 3,
    run: (c) => {
      const sep = c.text(1);
      if (sep === '') c.fail('the separator is empty');
      return c.text(0).split(sep)[c.whole(2, 1) - 1] ?? null;
    },
  },
  pad_start: {
    min: 2,
    max: 3,
    run: (c) => {
      const width = c.whole(1, 0);
      if (width > MAX_PAD) c.fail(`the width is more than ${MAX_PAD}`);
      const fill = c.has(2) ? c.text(2) : ' ';
      if (chars(fill).length !== 1) c.fail('the fill must be one character');
      const s = c.text(0);
      const missing = width - chars(s).length;
      return missing > 0 ? fill.repeat(missing) + s : s;
    },
  },
  contains: { min: 2, max: 2, run: (c) => c.text(0).includes(c.text(1)) },
  starts_with: { min: 2, max: 2, run: (c) => c.text(0).startsWith(c.text(1)) },
  ends_with: { min: 2, max: 2, run: (c) => c.text(0).endsWith(c.text(1)) },
  text: { min: 1, max: 1, run: (c) => c.text(0) },

  // ---- numbers ----
  number: { min: 1, max: 1, run: (c) => c.num(0) },
  int: {
    min: 1,
    max: 1,
    run: (c) => {
      const n = c.num(0);
      if (!Number.isInteger(n)) c.fail('the value is not a whole number');
      return n;
    },
  },
  round: {
    min: 1,
    max: 2,
    run: (c) => {
      const places = c.has(1) ? c.whole(1, 0) : 0;
      if (places > 15) c.fail('at most 15 places');
      return roundHalfAway(c.num(0), places);
    },
  },
  floor: { min: 1, max: 1, run: (c) => Math.floor(c.num(0)) },
  ceil: { min: 1, max: 1, run: (c) => Math.ceil(c.num(0)) },
  abs: { min: 1, max: 1, run: (c) => Math.abs(c.num(0)) },
  min: { min: 1, max: SEP_MAX, nulls: 'pass', run: (c) => extreme(c, Math.min) },
  max: { min: 1, max: SEP_MAX, nulls: 'pass', run: (c) => extreme(c, Math.max) },
  decimal: {
    min: 1,
    max: 2,
    run: (c) => {
      let d;
      try {
        d = toDec(c.args[0]);
      } catch (e) {
        return c.fail(`the first value ${reasonOf(e)}`);
      }
      if (c.has(1)) {
        const places = c.whole(1, 0);
        if (places > 100) c.fail('at most 100 places');
        d = placesDec(d, places);
      }
      return decText(d);
    },
  },

  // ---- dates ----
  date: {
    min: 1,
    max: 2,
    run: (c) => {
      const format = c.has(1) ? c.text(1) : 'iso';
      if (format !== 'iso' && format !== 'epoch-s' && format !== 'epoch-ms') c.fail('the format must be "iso", "epoch-s" or "epoch-ms"');
      try {
        return dateParser(format as 'iso' | 'epoch-s' | 'epoch-ms')(c.args[0]);
      } catch (e) {
        return c.fail(`the value ${reasonOf(e)}`);
      }
    },
  },
  year: { min: 1, max: 1, run: (c) => c.date(0).getUTCFullYear() },
  month: { min: 1, max: 1, run: (c) => c.date(0).getUTCMonth() + 1 },
  day: { min: 1, max: 1, run: (c) => c.date(0).getUTCDate() },
  add_days: {
    min: 2,
    max: 2,
    run: (c) => {
      const d = new Date(c.date(0).getTime() + c.whole(1) * DAY_MS);
      if (Number.isNaN(d.getTime())) c.fail('the result is out of range for a date');
      return d;
    },
  },
  days_between: { min: 2, max: 2, run: (c) => Math.trunc((c.date(1).getTime() - c.date(0).getTime()) / DAY_MS) },
  iso: { min: 1, max: 1, run: (c) => c.date(0).toISOString() },
  format_date: { min: 2, max: 2, run: (c) => formatDate(c.date(0), c.text(1)) },

  // ---- logic ----
  if: {
    min: 2,
    max: 3,
    lazy: true,
    nulls: 'pass',
    run: (c) => {
      const thunks = c.args as unknown as Array<() => unknown>;
      if (truthy(thunks[0]!(), 'if()')) return thunks[1]!();
      return thunks[2] ? thunks[2]() : null;
    },
  },
  coalesce: {
    min: 1,
    max: SEP_MAX,
    lazy: true,
    nulls: 'pass',
    run: (c) => {
      for (const thunk of c.args as unknown as Array<() => unknown>) {
        const v = thunk();
        if (!isMissing(v)) return v;
      }
      return null;
    },
  },
  is_null: { min: 1, max: 1, nulls: 'pass', run: (c) => c.args[0] === null || c.args[0] === undefined },
  is_empty: { min: 1, max: 1, nulls: 'pass', run: (c) => isMissing(c.args[0]) },
  in: { min: 2, max: SEP_MAX, nulls: 'pass', run: (c) => c.args.slice(1).some((v) => sameValue(c.args[0], v)) },
  json: { min: 1, max: 1, run: (c) => parseJsonText(c) },
};

function extreme(c: Call, pick: (...n: number[]) => number): number | null {
  const values: number[] = [];
  c.args.forEach((v, i) => {
    if (v === null || v === undefined) return;
    values.push(c.num(i));
  });
  return values.length === 0 ? null : pick(...values);
}

export const BUILTINS: ReadonlyMap<string, FnDef> = new Map(Object.entries(DEFS));

/** `col(name)` is handled by the compiler: it names a column with spaces or symbols. */
export const SPECIAL_FUNCTIONS = ['col'] as const;

/** Every function a formula can call, sorted. */
export const FORMULA_FUNCTIONS: readonly string[] = Object.freeze([...BUILTINS.keys(), ...SPECIAL_FUNCTIONS].sort());

