import type { Row } from '@pulpfixer/kit/io';
import { convert, field, internals, parseIsoDate, type ConvertSpec, type Converter, type Field, type SpecValue } from '../convert.js';
import { compileFormula, type Formula } from '../formula/index.js';
import { didYouMean } from '../suggest.js';
import { checkHeader, checkKeys, errorText, has, isObject, join, optBool, optNumber, optString, SpecError, type Obj, type SpecOptions } from './common.js';

const { pick, decText, toDec } = internals;

/** The `type` of a typed field. */
export const CONVERSION_TYPES = ['text', 'number', 'int', 'decimal', 'bool', 'date', 'json', 'oneOf', 'const', 'object'] as const;
export type ConversionType = (typeof CONVERSION_TYPES)[number];

const COMMON = ['type', 'from', 'expr', 'map', 'optional', 'default', 'catch'];

/** The keys each type of field accepts. The JSON Schema file lists the same. */
export const CONVERSION_FIELD_KEYS: Readonly<Record<ConversionType, readonly string[]>> = {
  text: [...COMMON, 'trim', 'lower', 'upper'],
  number: [...COMMON, 'div', 'times', 'round'],
  int: [...COMMON, 'div', 'times', 'round'],
  decimal: [...COMMON, 'shift', 'places'],
  bool: COMMON,
  date: [...COMMON, 'format', 'iso'],
  json: COMMON,
  oneOf: [...COMMON, 'values'],
  const: ['type', 'value'],
  object: ['type', 'fields'],
};

const DATE_FORMATS = ['iso', 'epoch-s', 'epoch-ms'];

/** What `buildConversion` returns: the converter and one line per output field for `pf io check`. */
export interface ConversionSpec {
  readonly kind: 'conversion';
  readonly description?: string;
  readonly converter: Converter<Row>;
  /** Output path and how it is made. */
  readonly outline: ReadonlyArray<readonly [string, string]>;
}

type Outline = Array<readonly [string, string]>;

const lookupOf = (row: Row) => (name: string): unknown => pick(row, name);

function formulaOf(text: string, path: string, options: SpecOptions): Formula {
  try {
    return compileFormula(text, options);
  } catch (e) {
    throw new SpecError(path, errorText(e));
  }
}

/** Run a modifier or builder step and report its refusal at the JSON path of the key. */
function at<T>(path: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SpecError) throw e;
    throw new SpecError(path, errorText(e));
  }
}

function applyMap(read: (row: Row) => unknown, map: Obj): (row: Row) => unknown {
  return (row) => {
    const raw = read(row);
    if (raw === null || raw === undefined) return raw;
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean' && typeof raw !== 'bigint') return raw;
    const key = String(raw);
    if (Object.hasOwn(map, key)) return map[key];
    const trimmed = key.trim();
    return Object.hasOwn(map, trimmed) ? map[trimmed] : raw;
  };
}

function defaultValue(type: ConversionType, v: unknown, path: string, values: readonly (string | number)[] | undefined, iso: boolean): unknown {
  if (v === null) return null;
  const refuse = (what: string): never => {
    throw new SpecError(path, `the default must be ${what}`);
  };
  switch (type) {
    case 'text':
      return typeof v === 'string' ? v : refuse('text');
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? v : refuse('a number');
    case 'int':
      return typeof v === 'number' && Number.isInteger(v) ? v : refuse('a whole number');
    case 'decimal':
      try {
        if (typeof v !== 'string' && typeof v !== 'number') return refuse('a decimal number (text or number)');
        return decText(toDec(v));
      } catch (e) {
        if (e instanceof SpecError) throw e;
        return refuse('a decimal number');
      }
    case 'bool':
      return typeof v === 'boolean' ? v : refuse('true or false');
    case 'date': {
      const d = typeof v === 'string' ? parseIsoDate(v) : null;
      if (!d) return refuse('ISO date text such as "2026-01-31"');
      return iso ? d.toISOString() : d;
    }
    case 'oneOf':
      return values?.some((x) => x === v) ? v : refuse(`one of ${values?.join(', ')}`);
    default:
      return v;
  }
}

function typedField(key: string, v: Obj, path: string, options: SpecOptions, outline: Outline, outPath: string): Field<unknown> {
  const type = v.type;
  if (typeof type !== 'string') throw new SpecError(join(path, 'type'), `is required: one of ${CONVERSION_TYPES.join(', ')}`);
  if (!(CONVERSION_TYPES as readonly string[]).includes(type)) {
    throw new SpecError(join(path, 'type'), `unknown type "${type}"${didYouMean(type, CONVERSION_TYPES)}`, `types: ${CONVERSION_TYPES.join(', ')}`);
  }
  const t = type as Exclude<ConversionType, 'object'>;
  checkKeys(v, CONVERSION_FIELD_KEYS[t], path);

  if (t === 'const') {
    if (!has(v, 'value')) throw new SpecError(path, '"value" is required');
    outline.push([outPath, `const ${JSON.stringify(v.value)}`]);
    return field.const(v.value) as Field<unknown>;
  }

  const from = optString(v, 'from', path);
  const exprText = optString(v, 'expr', path);
  if (from !== undefined && exprText !== undefined) throw new SpecError(path, '"from" and "expr" exclude each other: a field reads a column or a formula');
  const map = has(v, 'map') ? v.map : undefined;
  if (map !== undefined && !isObject(map)) throw new SpecError(join(path, 'map'), 'must be an object of value to replacement');

  let values: Array<string | number> | undefined;
  if (t === 'oneOf') {
    const list = v.values;
    if (!Array.isArray(list) || list.length === 0 || !list.every((x) => typeof x === 'string' || typeof x === 'number')) {
      throw new SpecError(join(path, 'values'), 'must be a non-empty list of texts or numbers');
    }
    values = list as Array<string | number>;
  }

  const date = t === 'date' ? (optString(v, 'format', path) ?? 'iso') : 'iso';
  if (!DATE_FORMATS.includes(date)) throw new SpecError(join(path, 'format'), `must be one of ${DATE_FORMATS.join(', ')}`);

  const column = from ?? key;
  const builder = (source: string): any =>
    t === 'oneOf' ? field.oneOf(source, values as [string | number, ...Array<string | number>]) : t === 'date' ? field.date(source, date as 'iso') : (field as any)[t](source);

  let f: any;
  let how: string;
  if (exprText !== undefined || map !== undefined) {
    let read: (row: Row) => unknown;
    let label: string;
    if (exprText !== undefined) {
      const formula = formulaOf(exprText, join(path, 'expr'), options);
      read = (row) => formula.run(lookupOf(row));
      label = exprText;
      how = `${t} = ${exprText}`;
    } else {
      read = (row) => pick(row, column) ?? null;
      label = column;
      how = `${t} from ${column}`;
    }
    if (map !== undefined) {
      read = applyMap(read, map as Obj);
      how += ' (mapped)';
    }
    f = builder(label).readWith(label, read);
  } else {
    f = builder(column);
    how = `${t} from ${column}`;
  }

  const mods: string[] = [];
  const flag = (name: string): boolean => {
    const on = optBool(v, name, path) === true;
    if (on) mods.push(name);
    return on;
  };

  if (t === 'text') {
    if (flag('trim')) f = f.trim();
    if (flag('lower')) f = f.lower();
    if (flag('upper')) f = f.upper();
  } else if (t === 'number' || t === 'int') {
    const div = optNumber(v, 'div', path);
    if (div !== undefined) f = at(join(path, 'div'), () => f.div(div));
    const times = optNumber(v, 'times', path);
    if (times !== undefined) f = at(join(path, 'times'), () => f.times(times));
    if (has(v, 'round')) {
      const places = v.round === true ? 0 : v.round === false ? undefined : optNumber(v, 'round', path, { whole: true, min: 0 });
      if (places !== undefined) f = at(join(path, 'round'), () => f.round(places));
    }
    if (div !== undefined) mods.push(`div ${div}`);
    if (times !== undefined) mods.push(`times ${times}`);
    if (has(v, 'round') && v.round !== false) mods.push('round');
  } else if (t === 'decimal') {
    const shift = optNumber(v, 'shift', path, { whole: true });
    if (shift !== undefined) f = at(join(path, 'shift'), () => f.shift(shift));
    const places = optNumber(v, 'places', path, { whole: true, min: 0 });
    if (places !== undefined) f = at(join(path, 'places'), () => f.places(places));
    if (shift !== undefined) mods.push(`shift ${shift}`);
    if (places !== undefined) mods.push(`places ${places}`);
  }
  let iso = false;
  if (t === 'date') {
    if (date !== 'iso') mods.push(date);
    if (flag('iso')) {
      iso = true;
      f = f.iso();
    }
  }

  const optional = optBool(v, 'optional', path);
  const hasDefault = has(v, 'default');
  if (optional === true && hasDefault) throw new SpecError(path, '"optional" and "default" exclude each other (default gives the value to use)');
  const missing = hasDefault ? { value: defaultValue(t, v.default, join(path, 'default'), values, iso) } : optional === true ? { value: null } : undefined;
  const rescue = has(v, 'catch') ? { value: v.catch } : undefined;
  if (missing) mods.push(hasDefault ? 'default' : 'optional');
  if (rescue) mods.push('catch');
  if (missing || rescue) f = f.ends(missing, rescue);

  outline.push([outPath, mods.length ? `${how}, ${mods.join(', ')}` : how]);
  return f as Field<unknown>;
}

function buildFields(fields: unknown, path: string, options: SpecOptions, outline: Outline, outPrefix: string): ConvertSpec {
  if (!isObject(fields) || Object.keys(fields).length === 0) throw new SpecError(path, 'must be an object with at least one field');
  const spec: ConvertSpec = {};
  for (const [key, v] of Object.entries(fields)) {
    if (key === '') throw new SpecError(path, 'a field needs a name');
    if (key === '__proto__') throw new SpecError(join(path, key), '"__proto__" cannot be a field name');
    const fpath = join(path, key);
    const out = outPrefix ? `${outPrefix}.${key}` : key;
    let value: SpecValue;
    if (typeof v === 'string') {
      if (v.startsWith('=')) {
        const text = v.slice(1);
        const formula = formulaOf(text, fpath, options);
        value = (row: Row) => formula.run(lookupOf(row));
        outline.push([out, `= ${text.trim()}`]);
      } else {
        if (v === '') throw new SpecError(fpath, 'a column name cannot be empty (a formula starts with =)');
        value = v;
        outline.push([out, `<- ${v}`]);
      }
    } else if (isObject(v)) {
      if (v.type === 'object') {
        checkKeys(v, CONVERSION_FIELD_KEYS.object, fpath);
        value = buildFields(v.fields, join(fpath, 'fields'), options, outline, out);
      } else {
        value = typedField(key, v, fpath, options, outline, out);
      }
    } else {
      throw new SpecError(fpath, 'must be a column name, a formula (starting with =) or an object with a "type"');
    }
    spec[key] = value;
  }
  return spec;
}

/** Build a conversion from a parsed mxspec document. Everything is checked here; a bad spec never reaches a row. */
export function conversionFromJson(doc: unknown, options: SpecOptions = {}): ConversionSpec {
  const d = checkHeader(doc, 'conversion', ['keep', 'fields']);
  const keep = optBool(d, 'keep', '') === true;
  if (!has(d, 'fields')) throw new SpecError('', '"fields" is required');
  const outline: Outline = [];
  const spec = buildFields(d.fields, 'fields', options, outline, '');
  const converter = convert(spec, { keep } as { keep: true }) as unknown as Converter<Row>;
  return Object.freeze({
    kind: 'conversion' as const,
    ...(typeof d.description === 'string' ? { description: d.description } : {}),
    converter,
    outline,
  });
}
