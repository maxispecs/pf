import { DETECTOR_LABELS, isDetectorLabel, type DetectorLabel } from '@pulpfixer/kit/text-detector';
import { anon, type AnonRule } from '../anon/rules.js';
import { anonymization, type AnonPolicy, type TablePolicy } from '../anon/policy.js';
import { didYouMean } from '../suggest.js';
import { checkHeader, checkKeys, errorText, has, isObject, join, needString, optBool, optNumber, optString, SpecError, type Obj, type SpecOptions } from './common.js';

export type Kind = 'string' | 'number' | 'whole' | 'boolean' | 'any';

interface RuleSpec {
  /** Options by name and what they must be. */
  options: Record<string, Kind>;
  required: readonly string[];
  build(o: Obj, options: SpecOptions, path: string): AnonRule;
}

const num = (o: Obj, k: string): number => o[k] as number;
const str = (o: Obj, k: string): string | undefined => o[k] as string | undefined;
const as = (o: Obj): { as?: string } => (str(o, 'as') === undefined ? {} : { as: str(o, 'as')! });

const KEYED: RuleSpec['options'] = { as: 'string' };

/** Every rule an mxspec policy can name, with its options. `custom` is code-only. */
const RULES: Record<string, RuleSpec> = {
  keep: { options: {}, required: [], build: () => anon.keep() },
  null: { options: {}, required: [], build: () => anon.null() },
  const: { options: { value: 'any' }, required: ['value'], build: (o) => anon.const(o.value) },
  redact: { options: { text: 'string' }, required: [], build: (o) => anon.redact(str(o, 'text')) },
  hash: { options: { length: 'whole', as: 'string' }, required: [], build: (o) => anon.hash({ ...as(o), ...(has(o, 'length') ? { length: num(o, 'length') } : {}) }) },
  email: { options: KEYED, required: [], build: (o) => anon.email(as(o)) },
  name: { options: KEYED, required: [], build: (o) => anon.name(as(o)) },
  firstName: { options: KEYED, required: [], build: (o) => anon.firstName(as(o)) },
  lastName: { options: KEYED, required: [], build: (o) => anon.lastName(as(o)) },
  username: { options: KEYED, required: [], build: (o) => anon.username(as(o)) },
  phone: { options: KEYED, required: [], build: (o) => anon.phone(as(o)) },
  street: { options: KEYED, required: [], build: (o) => anon.street(as(o)) },
  city: { options: KEYED, required: [], build: (o) => anon.city(as(o)) },
  ip: { options: KEYED, required: [], build: (o) => anon.ip(as(o)) },
  uuid: { options: KEYED, required: [], build: (o) => anon.uuid(as(o)) },
  text: { options: KEYED, required: [], build: (o) => anon.text(as(o)) },
  mask: {
    options: { keepStart: 'whole', keepEnd: 'whole', char: 'string' },
    required: [],
    build: (o) => anon.mask({ ...(has(o, 'keepStart') ? { keepStart: num(o, 'keepStart') } : {}), ...(has(o, 'keepEnd') ? { keepEnd: num(o, 'keepEnd') } : {}), ...(str(o, 'char') !== undefined ? { char: str(o, 'char')! } : {}) }),
  },
  truncate: { options: { length: 'whole' }, required: ['length'], build: (o) => anon.truncate(num(o, 'length')) },
  'date.year': { options: {}, required: [], build: () => anon.date.year() },
  'date.month': { options: {}, required: [], build: () => anon.date.month() },
  'date.shift': {
    options: { days: 'whole', by: 'string', as: 'string' },
    required: ['days'],
    build: (o) => anon.date.shift({ days: num(o, 'days'), ...(str(o, 'by') !== undefined ? { by: str(o, 'by')! } : {}), ...as(o) }),
  },
  'number.round': { options: { step: 'number' }, required: ['step'], build: (o) => anon.number.round(num(o, 'step')) },
  expr: { options: { expr: 'string' }, required: ['expr'], build: (o, options) => anon.expr(str(o, 'expr')!, options) },
  scrub: {
    options: { detector: 'string', language: 'any', known: 'boolean', labels: 'any' },
    required: [],
    build(o, options, path) {
      const language = o.language;
      if (has(o, 'language') && !(typeof language === 'string' && language !== '') && !(Array.isArray(language) && language.length > 0 && language.every((l) => typeof l === 'string' && l !== ''))) {
        throw new SpecError(join(path, 'language'), 'must be a language code or a non-empty list of them');
      }
      const labels: Partial<Record<DetectorLabel, AnonRule>> = {};
      if (has(o, 'labels')) {
        const given = o.labels;
        if (!isObject(given)) throw new SpecError(join(path, 'labels'), `must be an object of label to rule (labels: ${DETECTOR_LABELS.join(', ')})`);
        for (const [label, v] of Object.entries(given)) {
          const at = join(join(path, 'labels'), label);
          if (!isDetectorLabel(label)) throw new SpecError(at, `unknown label "${label}"${didYouMean(label, DETECTOR_LABELS)}`, `labels: ${DETECTOR_LABELS.join(', ')}`);
          labels[label] = buildRule(v, at, options).rule;
        }
      }
      return anon.scrub({
        ...(str(o, 'detector') !== undefined ? { detector: str(o, 'detector')! } : {}),
        ...(has(o, 'language') ? { language: language as string | string[] } : {}),
        ...(o.known === true ? { known: true } : {}),
        labels,
      });
    },
  },
};

/** The rule names an mxspec policy accepts, sorted. The JSON Schema file lists the same. */
export const ANON_RULE_NAMES: readonly string[] = Object.freeze(Object.keys(RULES).sort());

/** The options of each rule and which are required (what the JSON Schema file lists). */
export const ANON_RULE_INFO: Readonly<Record<string, { options: Readonly<Record<string, Kind>>; required: readonly string[] }>> = Object.freeze(
  Object.fromEntries(Object.entries(RULES).map(([k, v]) => [k, { options: v.options, required: v.required }])),
);

export interface AnonymizationSpec {
  readonly kind: 'anonymization';
  readonly description?: string;
  readonly policy: AnonPolicy;
  /** `table.column` and its rule, for `pf io check`. */
  readonly outline: ReadonlyArray<readonly [string, string]>;
}

function buildRule(v: unknown, path: string, options: SpecOptions): { rule: AnonRule; text: string } {
  let name: string;
  let o: Obj = {};
  if (typeof v === 'string') {
    name = v;
  } else if (isObject(v)) {
    name = needString(v, 'rule', path);
    o = v;
  } else {
    throw new SpecError(path, 'must be a rule name or an object with a "rule"');
  }
  const spec = Object.hasOwn(RULES, name) ? RULES[name]! : undefined;
  if (!spec) {
    const hint = name === 'custom' ? 'custom rules are code only: use anon.custom in a pipe package, or a formula with "expr"' : `rules: ${ANON_RULE_NAMES.join(', ')}`;
    throw new SpecError(typeof v === 'string' ? path : join(path, 'rule'), `unknown rule "${name}"${didYouMean(name, ANON_RULE_NAMES)}`, hint);
  }
  checkKeys(o, ['rule', ...Object.keys(spec.options)], path);
  for (const req of spec.required) {
    if (!has(o, req)) {
      throw new SpecError(path, `the rule "${name}" needs "${req}"`, `write it as { "rule": "${name}", "${req}": ... }`);
    }
  }
  for (const [key, kind] of Object.entries(spec.options)) {
    if (!has(o, key)) continue;
    if (kind === 'string') optString(o, key, path);
    else if (kind === 'boolean') optBool(o, key, path);
    else if (kind === 'number') {
      optNumber(o, key, path);
    } else if (kind === 'whole') optNumber(o, key, path, { whole: true, min: key === 'days' ? 1 : 0 });
  }
  let rule: AnonRule;
  try {
    rule = spec.build(o, options, path);
  } catch (e) {
    if (e instanceof SpecError) throw e;
    throw new SpecError(path, errorText(e));
  }
  if (name === 'expr') return { rule, text: `expr ${str(o, 'expr')}` };
  const given = Object.entries(o)
    .filter(([k]) => k !== 'rule')
    .map(([k, val]) => `${k} ${typeof val === 'string' ? val : JSON.stringify(val)}`);
  return { rule, text: given.length ? `${name} (${given.join(', ')})` : name };
}

/** Build an anonymization policy from a parsed mxspec document. Everything is checked here; the policy then fails closed as usual. */
export function anonymizationFromJson(doc: unknown, options: SpecOptions = {}): AnonymizationSpec {
  const d = checkHeader(doc, 'anonymization', ['key', 'tables']);
  const key = needString(d, 'key', '');
  const tablesIn = d.tables;
  if (!isObject(tablesIn) || Object.keys(tablesIn).length === 0) throw new SpecError('tables', 'must be an object of table name to its column rules, or "skip"');
  const tables: Record<string, TablePolicy> = {};
  const outline: Array<readonly [string, string]> = [];
  for (const [table, cols] of Object.entries(tablesIn)) {
    const tpath = join('tables', table);
    if (table === '__proto__') throw new SpecError(tpath, '"__proto__" cannot be a table name');
    if (cols === 'skip') {
      tables[table] = anon.skip();
      outline.push([table, 'skipped']);
      continue;
    }
    if (!isObject(cols) || Object.keys(cols).length === 0) throw new SpecError(tpath, 'must be an object of column to rule (every column needs one), or "skip"');
    const rules: Record<string, AnonRule> = {};
    for (const [column, v] of Object.entries(cols)) {
      if (column === '__proto__') throw new SpecError(join(tpath, column), '"__proto__" cannot be a column name');
      const built = buildRule(v, join(tpath, column), options);
      rules[column] = built.rule;
      outline.push([`${table}.${column}`, built.text]);
    }
    tables[table] = rules;
  }
  let policy: AnonPolicy;
  try {
    policy = anonymization({ key, tables });
  } catch (e) {
    throw new SpecError('', errorText(e), e instanceof Error && 'hint' in e ? String((e as { hint?: unknown }).hint ?? '') || undefined : undefined);
  }
  return Object.freeze({
    kind: 'anonymization' as const,
    ...(typeof d.description === 'string' ? { description: d.description } : {}),
    policy,
    outline,
  });
}
