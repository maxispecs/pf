import { IoError } from '../errors.js';
import type { FormulaOptions } from '../formula/index.js';
import { didYouMean } from '../suggest.js';

/** The name of pf's JSON language for conversions and anonymization policies (with its formulas). */
export const MXSPEC_NAME = 'mxspec';

/** An mxspec document that is not valid. The message starts with the JSON path of the problem. */
export class SpecError extends IoError {
  constructor(
    readonly path: string,
    message: string,
    hint?: string,
  ) {
    super(path ? `${path}: ${message}` : message, hint);
    this.name = 'SpecError';
  }
}

/** The mxspec version this pf reads. */
export const SPEC_VERSION = 1;

export interface SpecOptions extends FormulaOptions {}

export type Obj = Record<string, unknown>;

export const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every own key of `obj` must be in `allowed`; an unknown one is named, with a guess. */
export function checkKeys(obj: Obj, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new SpecError(path ? `${path}.${key}` : key, `unknown key${didYouMean(key, allowed)}`, `allowed here: ${allowed.join(', ')}`);
  }
}

export const has = (obj: Obj, key: string): boolean => Object.hasOwn(obj, key);

export const join = (path: string, key: string): string => (path ? `${path}.${key}` : key);

export function needString(obj: Obj, key: string, path: string): string {
  const v = obj[key];
  if (!has(obj, key)) throw new SpecError(path, `"${key}" is required`);
  if (typeof v !== 'string' || v === '') throw new SpecError(join(path, key), 'must be a non-empty text');
  return v;
}

export function optBool(obj: Obj, key: string, path: string): boolean | undefined {
  if (!has(obj, key)) return undefined;
  if (typeof obj[key] !== 'boolean') throw new SpecError(join(path, key), 'must be true or false');
  return obj[key] as boolean;
}

export function optNumber(obj: Obj, key: string, path: string, opts: { whole?: boolean; min?: number } = {}): number | undefined {
  if (!has(obj, key)) return undefined;
  const v = obj[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new SpecError(join(path, key), 'must be a number');
  if (opts.whole && !Number.isInteger(v)) throw new SpecError(join(path, key), 'must be a whole number');
  if (opts.min !== undefined && v < opts.min) throw new SpecError(join(path, key), `must be at least ${opts.min}`);
  return v;
}

export function optString(obj: Obj, key: string, path: string): string | undefined {
  if (!has(obj, key)) return undefined;
  if (typeof obj[key] !== 'string' || obj[key] === '') throw new SpecError(join(path, key), 'must be a non-empty text');
  return obj[key] as string;
}

/** The document header both kinds share: kind, version, optional `$schema` / `description`. */
export function checkHeader(doc: unknown, kind: string, extra: readonly string[]): Obj {
  if (!isObject(doc)) throw new SpecError('', `a ${kind} spec is a JSON object`);
  checkKeys(doc, ['$schema', 'kind', 'version', 'description', ...extra], '');
  if (doc.kind !== kind) throw new SpecError('kind', `must be "${kind}"${typeof doc.kind === 'string' ? ` (this spec says "${doc.kind}")` : ''}`);
  if (doc.version !== SPEC_VERSION) {
    const newer = typeof doc.version === 'number' && doc.version > SPEC_VERSION;
    throw new SpecError('version', newer ? `${doc.version} is newer than this pf reads (${SPEC_VERSION}): update pf` : `must be ${SPEC_VERSION}`);
  }
  if (has(doc, '$schema') && typeof doc.$schema !== 'string') throw new SpecError('$schema', 'must be text');
  if (has(doc, 'description') && typeof doc.description !== 'string') throw new SpecError('description', 'must be text');
  return doc;
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
