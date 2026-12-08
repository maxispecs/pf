import type { Row } from '@pulpfixer/kit/io';
import { internals, parseIsoDate } from '../convert.js';
import { IoError } from '../errors.js';
import { compileFormula, type FormulaOptions } from '../formula/index.js';
import { CITIES, FAKE_DOMAIN, FIRST_NAMES, LAST_NAMES, STREETS, STREET_KINDS } from './fake.js';
import { below, canonical, pick } from './keyed.js';

/** What a rule can use besides the value. */
export interface RuleContext {
  readonly table: string;
  readonly column: string;
  /** The whole input row (before any rule). */
  readonly row: Row;
  /** 32 keyed bytes for `value` in `namespace`: same key, namespace and value, same bytes. */
  hash(namespace: string, value: unknown): Buffer;
  /** Any number of keyed bytes. */
  stream(namespace: string, value: unknown, bytes: number): Buffer;
}

/** What happens to the values of one column. `null` is never given to a rule: it stays `null`. */
export interface AnonRule {
  readonly kind: string;
  /** Other columns of the row this rule reads (the policy checks they exist). */
  readonly needs?: readonly string[];
  apply(value: unknown, ctx: RuleContext): unknown;
}

const RULE = Symbol.for('pulpfixer.anon.rule');
const SKIP = Symbol.for('pulpfixer.anon.skip');

export const isRule = (v: unknown): v is AnonRule => typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[RULE] === true;

/** A table left out of the copy. */
export interface TableSkip {
  readonly [SKIP]: true;
}
export const isSkip = (v: unknown): v is TableSkip => typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[SKIP] === true;

function rule(kind: string, apply: AnonRule['apply'], needs?: readonly string[]): AnonRule {
  return Object.freeze({ [RULE]: true, kind, apply, ...(needs ? { needs } : {}) }) as unknown as AnonRule;
}

const ns = (kind: string, as?: string): string => (as ? `${kind}:${as}` : kind);

function checkAs(as: string | undefined): void {
  if (as !== undefined && (typeof as !== 'string' || as === '')) throw new IoError('"as" must be a non-empty name');
}

function whole(n: number, what: string, min: number): void {
  if (!Number.isInteger(n) || n < min) throw new IoError(`${what} needs a whole number of at least ${min} (got ${String(n)})`);
}

// ---- date helpers ----

const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Change a date, keeping its kind: a `Date` stays a `Date`, ISO text stays ISO text (a plain day stays a plain day). */
function mapDate(value: unknown, fn: (d: Date) => Date): unknown {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('the value is not a valid date');
    return fn(new Date(value.getTime()));
  }
  if (typeof value === 'string') {
    const d = parseIsoDate(value.trim());
    // the value is not echoed: in an anonymization run it may be personal data
    if (!d) throw new Error('the value is not an ISO date');
    const out = fn(d).toISOString();
    return DATE_ONLY.test(value.trim()) ? out.slice(0, 10) : out;
  }
  throw new Error(`a ${typeof value} is not a date (use a Date or ISO text)`);
}

// ---- number helper ----

function roundTo(value: unknown, step: number): unknown {
  const round = (n: number): number => Number((Math.round(n / step) * step).toPrecision(12));
  if (typeof value === 'number' && Number.isFinite(value)) return round(value);
  if (typeof value === 'bigint') {
    if (!Number.isInteger(step)) throw new Error('a whole number column needs a whole number step');
    const s = BigInt(step);
    const neg = value < 0n;
    const abs = neg ? -value : value;
    const r = ((abs + s / 2n) / s) * s;
    return neg ? -r : r;
  }
  if (typeof value === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(value.trim())) return String(round(Number(value)));
  throw new Error(`a ${typeof value} is not a number`);
}

// ---- masking helpers ----

const textOf = (value: unknown): string[] => [...canonical(value)];

export interface MaskOptions {
  /** Characters kept at the start (default 0). */
  keepStart?: number;
  /** Characters kept at the end (default 0). */
  keepEnd?: number;
  /** The replacement character (default `*`). */
  char?: string;
}

export interface KeyedOptions {
  /** A name that gives this column its own fakes: two columns with the same `as` (or none) map the same value to the same fake. */
  as?: string;
}

export interface HashOptions extends KeyedOptions {
  /** Hex characters kept, 1 to 64 (default 16). */
  length?: number;
}

export interface ShiftOptions extends KeyedOptions {
  /** The most days a date moves, either way. */
  days: number;
  /** Another column that decides the move, so every date of one person (or order) moves the same amount. */
  by?: string;
}

export interface CustomHelpers {
  hash: RuleContext['hash'];
  stream: RuleContext['stream'];
  row: Row;
  table: string;
  column: string;
}

/**
 * The rules of a policy, one per column. Every rule except `keep` takes a value out of the data. A rule
 * that is keyed (the fakes, `hash`, `date.shift`) maps the same value to the same result under the same key,
 * in every table, which keeps joins and foreign keys working; a different key gives different fakes.
 */
export const anon = {
  /** Not personal: the value is copied as it is. Say it on purpose; a column with no rule stops the pipe. */
  keep: (): AnonRule => rule('keep', (v) => v),
  /** Drop the value: `null`. */
  null: (): AnonRule => rule('null', () => null),
  /** The same value in every row. */
  const: (value: unknown): AnonRule => rule('const', () => value),
  /** A fixed text in place of the value. */
  redact: (text = '***'): AnonRule => rule('redact', () => text),
  /** This table is not copied at all. */
  skip: (): TableSkip => Object.freeze({ [SKIP]: true }) as TableSkip,

  /** A keyed hex token: the same value always gives the same token, nothing else is recoverable. */
  hash: (options: HashOptions = {}): AnonRule => {
    const length = options.length ?? 16;
    if (!Number.isInteger(length) || length < 1 || length > 64) throw new IoError(`hash length must be a whole number from 1 to 64 (got ${String(length)})`);
    checkAs(options.as);
    return rule('hash', (v, c) => c.hash(ns('hash', options.as), v).toString('hex').slice(0, length));
  },
  /** A fake email at example.invalid, unique per input (a short hash is part of it). Spaces and case are ignored. */
  email: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('email', (v, c) => {
      const d = c.hash(ns('email', options.as), canonical(v).trim().toLowerCase());
      return `${pick(FIRST_NAMES, d, 0).toLowerCase()}.${pick(LAST_NAMES, d, 1).toLowerCase()}.${d.subarray(8, 12).toString('hex')}@${FAKE_DOMAIN}`;
    });
  },
  /** A fake full name. */
  name: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('name', (v, c) => {
      const d = c.hash(ns('name', options.as), v);
      return `${pick(FIRST_NAMES, d, 0)} ${pick(LAST_NAMES, d, 1)}`;
    });
  },
  firstName: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('firstName', (v, c) => pick(FIRST_NAMES, c.hash(ns('firstName', options.as), v), 0));
  },
  lastName: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('lastName', (v, c) => pick(LAST_NAMES, c.hash(ns('lastName', options.as), v), 0));
  },
  /** A fake username, unique per input. */
  username: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('username', (v, c) => {
      const d = c.hash(ns('username', options.as), canonical(v).trim().toLowerCase());
      return `${pick(FIRST_NAMES, d, 0).toLowerCase()}_${pick(LAST_NAMES, d, 1).toLowerCase()}_${d.subarray(8, 12).toString('hex')}`;
    });
  },
  /** A fake phone number in the fictional 555-01xx range. */
  phone: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('phone', (v, c) => {
      const d = c.hash(ns('phone', options.as), v);
      return `+1-${200 + below(800, d, 0)}-555-01${String(below(100, d, 1)).padStart(2, '0')}`;
    });
  },
  /** A fake street address. */
  street: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('street', (v, c) => {
      const d = c.hash(ns('street', options.as), v);
      return `${1 + below(999, d, 0)} ${pick(STREETS, d, 1)} ${pick(STREET_KINDS, d, 2)}`;
    });
  },
  /** A fake city. */
  city: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('city', (v, c) => pick(CITIES, c.hash(ns('city', options.as), v), 0));
  },
  /** A fake IP address from the documentation ranges (RFC 5737, RFC 3849). An IPv6 input gives IPv6. */
  ip: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('ip', (v, c) => {
      const d = c.hash(ns('ip', options.as), v);
      if (canonical(v).includes(':')) return `2001:db8::${d.readUInt16BE(0).toString(16)}:${d.readUInt16BE(2).toString(16)}`;
      const base = ['192.0.2', '198.51.100', '203.0.113'][below(3, d, 0)]!;
      return `${base}.${1 + below(254, d, 1)}`;
    });
  },
  /** A UUID (version 4 shaped) derived from the value. */
  uuid: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('uuid', (v, c) => {
      const b = Buffer.from(c.hash(ns('uuid', options.as), v).subarray(0, 16));
      b[6] = (b[6]! & 0x0f) | 0x40;
      b[8] = (b[8]! & 0x3f) | 0x80;
      const h = b.toString('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    });
  },
  /** Text of the same length and shape: letters become letters (case kept), digits digits, the rest stays. */
  text: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('text', (v, c) => {
      const chars = textOf(v);
      const bytes = c.stream(ns('text', options.as), v, chars.length);
      return chars
        .map((ch, i) => {
          const b = bytes[i]!;
          if (/[a-z]/.test(ch)) return String.fromCharCode(97 + (b % 26));
          if (/[A-Z]/.test(ch)) return String.fromCharCode(65 + (b % 26));
          if (/[0-9]/.test(ch)) return String(b % 10);
          if (/\p{L}/u.test(ch)) return String.fromCharCode(97 + (b % 26));
          return ch;
        })
        .join('');
    });
  },

  /** Hide the middle: `mask({ keepEnd: 4 })` turns an IBAN into `******3000`. A value too short to keep that much is hidden whole. */
  mask: (options: MaskOptions = {}): AnonRule => {
    const { keepStart = 0, keepEnd = 0, char = '*' } = options;
    whole(keepStart, 'mask keepStart', 0);
    whole(keepEnd, 'mask keepEnd', 0);
    if ([...char].length !== 1) throw new IoError('mask char must be one character');
    return rule('mask', (v) => {
      const s = textOf(v);
      if (s.length <= keepStart + keepEnd) return s.map(() => char).join('');
      return s.map((ch, i) => (i < keepStart || i >= s.length - keepEnd ? ch : char)).join('');
    });
  },
  /** Keep only the first `n` characters (a postcode `10115` becomes `101`). */
  truncate: (n: number): AnonRule => {
    whole(n, 'truncate', 0);
    return rule('truncate', (v) => textOf(v).slice(0, n).join(''));
  },

  date: {
    /** Keep the year: 1987-06-14 becomes 1987-01-01. */
    year: (): AnonRule => rule('date.year', (v) => mapDate(v, (d) => new Date(Date.UTC(d.getUTCFullYear(), 0, 1)))),
    /** Keep the year and month: 1987-06-14 becomes 1987-06-01. */
    month: (): AnonRule => rule('date.month', (v) => mapDate(v, (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)))),
    /** Move the date by a keyed number of whole days, at most `days` either way. The time of day stays. */
    shift: (options: ShiftOptions): AnonRule => {
      whole(options.days, 'date.shift days', 1);
      checkAs(options.as);
      const by = options.by;
      if (by !== undefined && (typeof by !== 'string' || by === '')) throw new IoError('date.shift "by" must be the name of a column');
      return rule(
        'date.shift',
        (v, c) => {
          const seed = by === undefined ? v : c.row[by];
          const offset = below(2 * options.days + 1, c.hash(ns('date.shift', options.as), seed ?? v), 0) - options.days;
          return mapDate(v, (d) => new Date(d.getTime() + offset * DAY_MS));
        },
        by === undefined ? undefined : [by],
      );
    },
  },

  number: {
    /** Round to the nearest multiple of `step` (ages to 10, amounts to 100). Numbers stay numbers, numeric text stays text. */
    round: (step: number): AnonRule => {
      if (!Number.isFinite(step) || step <= 0) throw new IoError(`number.round needs a step above 0 (got ${String(step)})`);
      return rule('number.round', (v) => roundTo(v, step));
    },
  },

  /**
   * A formula over the value and the row: `anon.expr("left(value, 1) & '.'")`. `value` is this column's
   * value (never null here); every other name is a column of the same row (`col('value')` reaches a column
   * that is itself called value). The columns it names must have a rule in the table.
   */
  expr: (text: string, options?: FormulaOptions): AnonRule => {
    let f;
    try {
      f = compileFormula(text, options);
    } catch (e) {
      throw new IoError(`anon.expr: ${e instanceof Error ? e.message : String(e)}`);
    }
    const formula = f;
    // a dotted name is a path into a column's data, which the policy cannot check
    const needs = formula.names.filter((n) => n !== 'value' && !n.includes('.'));
    return rule(
      'expr',
      (v, c) => formula.run((name) => (name === 'value' ? v : internals.pick(c.row, name))),
      needs.length ? needs : undefined,
    );
  },

  /** Your own rule. `value` is never `null` here. `hash` / `stream` are keyed like the built-in rules. */
  custom: (fn: (value: unknown, helpers: CustomHelpers) => unknown): AnonRule => {
    if (typeof fn !== 'function') throw new IoError('anon.custom needs a function');
    return rule('custom', (v, c) => fn(v, { hash: c.hash, stream: c.stream, row: c.row, table: c.table, column: c.column }));
  },
};
