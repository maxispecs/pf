import type { Row } from '@pulpfixer/kit/io';
import { checkSpans, DETECTOR_LABELS, isDetectorLabel, textDetector, textDetectors, type DetectorLabel, type PreparedDetector, type TextSpan } from '@pulpfixer/kit/text-detector';
import { internals, parseIsoDate } from '../convert.js';
import { IoError } from '../errors.js';
import { compileFormula, type FormulaOptions } from '../formula/index.js';
import { CITIES, FAKE_DOMAIN, FIRST_NAMES, LAST_NAMES, STREETS, STREET_KINDS } from './fake.js';
import { below, canonical, pick } from './keyed.js';
import type { KnownValues } from './known.js';
import { mergeSpans, replaceSpans } from './scrub.js';

/** What a rule can use besides the value. */
export interface RuleContext {
  readonly table: string;
  readonly column: string;
  /** The whole input row (before any rule). */
  readonly row: Row;
  /** The personal values seen so far in this run, to search free text for. */
  readonly known: KnownValues;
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
  /** The values of this column are personal values of this kind: later `scrub` rules with `known` look for them in free text. */
  readonly learns?: DetectorLabel;
  /** This rule searches free text for the values other columns showed (`scrub` with `known`). */
  readonly wantsKnown?: boolean;
  /** Load what the rule needs (a detector). Awaited once before the first row; an error stops the pipe before anything is opened. */
  prepare?(): Promise<void>;
  /** Release what `prepare` loaded. Called when the pipe is over, whether or not it worked. */
  close?(): Promise<void>;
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

function rule(kind: string, apply: AnonRule['apply'], needs?: readonly string[], extra: Partial<AnonRule> = {}): AnonRule {
  return Object.freeze({ [RULE]: true, kind, apply, ...(needs ? { needs } : {}), ...extra }) as unknown as AnonRule;
}

/** A rule whose input values are personal values of `label` (a name, an email, ...), so `scrub` can look for them. */
const learning = (label: DetectorLabel): Partial<AnonRule> => ({ learns: label });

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

export interface ScrubOptions {
  /** The detector that finds the personal data in the text (`builtin` by default; `pf plugin install io-stella` adds `stella`). */
  detector?: string;
  /** Detector settings. `language` is the usual one (`stella` takes one or several codes). */
  language?: string | readonly string[];
  /** More detector settings, passed to it as they are (code only). */
  config?: unknown;
  /** What happens to what is found, by label (`person`, `email`, ...). A label not listed gets its default (see `SCRUB_DEFAULTS`). */
  labels?: Partial<Record<DetectorLabel, AnonRule>>;
  /** Also look for the personal values earlier tables showed (names, emails, ... that went through a keyed rule). Parents first, so those tables come before this one. */
  known?: boolean;
}

export interface CustomHelpers {
  hash: RuleContext['hash'];
  stream: RuleContext['stream'];
  row: Row;
  table: string;
  column: string;
}

/** What `scrub` does with each kind of finding when `labels` does not say. Names, emails, phones, addresses and IPs become keyed fakes; identifiers keep their shape; the rest is hidden. */
function scrubDefaults(): Record<DetectorLabel, AnonRule> {
  return {
    person: anon.name(),
    organization: anon.redact('[organization]'),
    email: anon.email(),
    phone: anon.phone(),
    address: anon.street(),
    place: anon.city(),
    date: anon.redact('[date]'),
    iban: anon.text(),
    account: anon.text(),
    card: anon.text(),
    id: anon.text(),
    ip: anon.ip(),
    url: anon.redact('[url]'),
    other: anon.redact('[redacted]'),
  };
}

/** The rule name `scrub` uses for each label by default, for the docs and `pf io check`. */
export const SCRUB_DEFAULTS: Readonly<Record<DetectorLabel, string>> = Object.freeze({
  person: 'name',
  organization: 'redact [organization]',
  email: 'email',
  phone: 'phone',
  address: 'street',
  place: 'city',
  date: 'redact [date]',
  iban: 'text',
  account: 'text',
  card: 'text',
  id: 'text',
  ip: 'ip',
  url: 'redact [url]',
  other: 'redact [redacted]',
});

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
    }, undefined, learning('email'));
  },
  /** A fake full name. */
  name: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('name', (v, c) => {
      const d = c.hash(ns('name', options.as), v);
      return `${pick(FIRST_NAMES, d, 0)} ${pick(LAST_NAMES, d, 1)}`;
    }, undefined, learning('person'));
  },
  firstName: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('firstName', (v, c) => pick(FIRST_NAMES, c.hash(ns('firstName', options.as), v), 0), undefined, learning('person'));
  },
  lastName: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('lastName', (v, c) => pick(LAST_NAMES, c.hash(ns('lastName', options.as), v), 0), undefined, learning('person'));
  },
  /** A fake username, unique per input. */
  username: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('username', (v, c) => {
      const d = c.hash(ns('username', options.as), canonical(v).trim().toLowerCase());
      return `${pick(FIRST_NAMES, d, 0).toLowerCase()}_${pick(LAST_NAMES, d, 1).toLowerCase()}_${d.subarray(8, 12).toString('hex')}`;
    }, undefined, learning('id'));
  },
  /** A fake phone number in the fictional 555-01xx range. */
  phone: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('phone', (v, c) => {
      const d = c.hash(ns('phone', options.as), v);
      return `+1-${200 + below(800, d, 0)}-555-01${String(below(100, d, 1)).padStart(2, '0')}`;
    }, undefined, learning('phone'));
  },
  /** A fake street address. */
  street: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('street', (v, c) => {
      const d = c.hash(ns('street', options.as), v);
      return `${1 + below(999, d, 0)} ${pick(STREETS, d, 1)} ${pick(STREET_KINDS, d, 2)}`;
    }, undefined, learning('address'));
  },
  /** A fake city. */
  city: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('city', (v, c) => pick(CITIES, c.hash(ns('city', options.as), v), 0), undefined, learning('place'));
  },
  /** A fake IP address from the documentation ranges (RFC 5737, RFC 3849). An IPv6 input gives IPv6. */
  ip: (options: KeyedOptions = {}): AnonRule => {
    checkAs(options.as);
    return rule('ip', (v, c) => {
      const d = c.hash(ns('ip', options.as), v);
      if (canonical(v).includes(':')) return `2001:db8::${d.readUInt16BE(0).toString(16)}:${d.readUInt16BE(2).toString(16)}`;
      const base = ['192.0.2', '198.51.100', '203.0.113'][below(3, d, 0)]!;
      return `${base}.${1 + below(254, d, 1)}`;
    }, undefined, learning('ip'));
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

  /**
   * Free text: find the personal data in it and replace each finding with a keyed fake. A detector (`builtin`, or
   * `stella` from `@pulpfixer/io-stella`) says **where** the findings are; the replacing is done by pf's own keyed
   * rules, so a name in a note becomes the same fake as the same name in a `name` column, and nothing is
   * reversible. Every label has a default rule (`SCRUB_DEFAULTS`) and `labels` changes it; a finding is never
   * kept unless a label is mapped to `anon.keep()` on purpose. **Best effort**: no detector catches everything,
   * so a column that must not leak at all should be `anon.null()`.
   */
  scrub: (options: ScrubOptions = {}): AnonRule => {
    const detectorId = options.detector ?? 'builtin';
    if (typeof detectorId !== 'string' || detectorId === '') throw new IoError('scrub "detector" must be the name of a detector');
    const language = options.language;
    if (language !== undefined && !(typeof language === 'string' && language !== '') && !(Array.isArray(language) && language.length > 0 && language.every((l) => typeof l === 'string' && l !== ''))) {
      throw new IoError('scrub "language" must be a language code or a non-empty list of them');
    }
    const config = options.config !== undefined ? options.config : language !== undefined ? { language } : {};
    const labelRules = new Map<DetectorLabel, AnonRule>(Object.entries(scrubDefaults()) as [DetectorLabel, AnonRule][]);
    for (const [label, r] of Object.entries(options.labels ?? {})) {
      if (!isDetectorLabel(label)) throw new IoError(`scrub: "${label}" is not a label (${DETECTOR_LABELS.join(', ')})`);
      if (!isRule(r)) throw new IoError(`scrub label "${label}": the rule must come from anon (anon.name(), anon.redact(), anon.keep(), ...)`);
      if (r.needs?.length || r.prepare || r.wantsKnown) throw new IoError(`scrub label "${label}": a rule that reads other columns or searches text (${r.kind}) cannot replace a finding`);
      labelRules.set(label, r);
    }
    const known = options.known === true;
    let prepared: PreparedDetector | undefined;
    return rule(
      'scrub',
      (v, c) => {
        if (!prepared) throw new IoError('the scrub rule is not ready: its policy must be prepared first (await policy.prepare(), which pf pipes do for you)');
        if (typeof v !== 'string') throw new Error(`a ${typeof v} is not text (scrub reads text columns)`);
        let found: (TextSpan & { value?: string })[];
        try {
          found = checkSpans(v, prepared.detect(v), `detector "${detectorId}"`);
        } catch (e) {
          throw new IoError(`scrub: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (known) found.push(...c.known.find(v));
        return replaceSpans(v, mergeSpans(found), (piece, label) => canonical(labelRules.get(label)!.apply(piece, c)));
      },
      undefined,
      {
        wantsKnown: known,
        async prepare() {
          if (prepared) return;
          const d = textDetector(detectorId);
          if (!d) {
            const have = textDetectors().map((x) => x.id);
            throw new IoError(`no text detector "${detectorId}" is installed${have.length ? `, have: ${have.join(', ')}` : ''}`, `pf plugin install io-${detectorId}`);
          }
          try {
            prepared = await d.prepare(config);
          } catch (e) {
            const hint = (e as { hint?: unknown } | null)?.hint;
            throw new IoError(`the text detector "${detectorId}" could not start: ${e instanceof Error ? e.message : String(e)}`, typeof hint === 'string' ? hint : undefined);
          }
        },
        async close() {
          const p = prepared;
          prepared = undefined;
          await p?.close();
        },
      },
    );
  },

  /** Your own rule. `value` is never `null` here. `hash` / `stream` are keyed like the built-in rules. */
  custom: (fn: (value: unknown, helpers: CustomHelpers) => unknown): AnonRule => {
    if (typeof fn !== 'function') throw new IoError('anon.custom needs a function');
    return rule('custom', (v, c) => fn(v, { hash: c.hash, stream: c.stream, row: c.row, table: c.table, column: c.column }));
  },
};
