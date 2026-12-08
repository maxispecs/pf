import type { Row } from '@pulpfixer/kit/io';
import { internals } from '../convert.js';
import { didYouMean } from '../suggest.js';
import { BUILTINS, compareValues, FORMULA_FUNCTIONS, makeCall, MAX_TEXT, sameValue, truthy } from './functions.js';
import { FormulaError, located, parseFormula, type Node } from './parse.js';

const { toText, toNumber, isMissing, pick, Failure } = internals;

export { FormulaError, MAX_FORMULA_LENGTH, MAX_DEPTH } from './parse.js';
export { FORMULA_FUNCTIONS } from './functions.js';
export { MAX_TEXT } from './functions.js';

/** A function a pipe package adds to the language. It gets plain values (null included) and returns one. */
export type FormulaFunction = (...args: unknown[]) => unknown;

export interface FormulaOptions {
  /** More functions, by name. A name must be letters, digits and underscores and not a built-in one. */
  functions?: Record<string, FormulaFunction>;
}

/** A compiled formula: parsed and checked once, then run for each row. */
export interface Formula {
  readonly text: string;
  /** The columns it reads (`col(...)` names too), in order of first use. */
  readonly names: readonly string[];
  /** The functions it calls. */
  readonly calls: readonly string[];
  /** Run it. `lookup` gives the value of a name (undefined or null for none). */
  run(lookup: (name: string) => unknown): unknown;
}

type Scope = (name: string) => unknown;
type Fn = (scope: Scope) => unknown;

const FN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(['and', 'or', 'not', 'true', 'false', 'null']);

const nullish = (v: unknown): boolean => v === null || v === undefined;

function arity(min: number, max: number): string {
  if (min === max) return `${min} value${min === 1 ? '' : 's'}`;
  return max === Number.POSITIVE_INFINITY ? `at least ${min} value${min === 1 ? '' : 's'}` : `${min} to ${max} values`;
}

function arith(op: string, a: unknown, b: unknown): unknown {
  if (nullish(a) || nullish(b)) return null;
  const num = (v: unknown, which: string): number => {
    try {
      return toNumber(v);
    } catch (e) {
      const text = typeof a === 'string' && typeof b === 'string';
      throw new FormulaError(
        `${op} needs numbers but the ${which} value ${e instanceof Failure ? e.reason : 'is not a number'}`,
        op === '+' && text ? 'use & to join text' : undefined,
      );
    }
  };
  const x = num(a, 'left');
  const y = num(b, 'right');
  let r: number;
  switch (op) {
    case '+':
      r = x + y;
      break;
    case '-':
      r = x - y;
      break;
    case '*':
      r = x * y;
      break;
    case '/':
      if (y === 0) throw new FormulaError('division by zero');
      r = x / y;
      break;
    default:
      if (y === 0) throw new FormulaError('division by zero (%)');
      r = x % y;
  }
  if (!Number.isFinite(r)) throw new FormulaError(`${op} gave a result that is not a finite number`);
  return r;
}

function joinText(a: unknown, b: unknown): string {
  const t = (v: unknown, which: string): string => {
    if (nullish(v)) return '';
    try {
      return toText(v);
    } catch {
      throw new FormulaError(`& joins text but the ${which} value is not text, a number, a boolean or a date`);
    }
  };
  const out = t(a, 'left') + t(b, 'right');
  if (out.length > MAX_TEXT) throw new FormulaError(`& gave a result longer than ${MAX_TEXT} characters`);
  return out;
}

/** The runtime error with its position: single line, so a per-row conversion error stays readable. */
function placed(e: unknown, text: string, pos: number, fn?: string): FormulaError {
  if (e instanceof FormulaError) {
    if (e.pos !== undefined) return e;
    return new FormulaError(`${e.message} (character ${pos + 1} of ${short(text)})`, e.hint, pos);
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new FormulaError(`${fn ? `${fn}(): ` : ''}${msg} (character ${pos + 1} of ${short(text)})`, undefined, pos);
}

const short = (text: string): string => JSON.stringify(text.length > 60 ? text.slice(0, 57) + '...' : text);

/** Parse, check and compile a formula. Errors are thrown here (unknown function, wrong number of values), not per row. */
export function compileFormula(text: string, options: FormulaOptions = {}): Formula {
  const custom = new Map<string, FormulaFunction>();
  for (const [name, fn] of Object.entries(options.functions ?? {})) {
    if (!FN_NAME.test(name) || RESERVED.has(name)) throw new FormulaError(`"${name}" is not a usable function name (letters, digits and underscores)`);
    if (BUILTINS.has(name) || name === 'col') throw new FormulaError(`"${name}" is already a built-in function`);
    if (typeof fn !== 'function') throw new FormulaError(`the function "${name}" must be a function`);
    custom.set(name, fn);
  }
  const known = [...FORMULA_FUNCTIONS, ...custom.keys()];

  const tree = parseFormula(text);
  const names: string[] = [];
  const calls: string[] = [];
  const addName = (n: string): void => void (names.includes(n) || names.push(n));
  const addCall = (n: string): void => void (calls.includes(n) || calls.push(n));
  const bad = (msg: string, pos: number, hint?: string): never => {
    throw new FormulaError(located(msg, text, pos), hint);
  };

  function build(node: Node): Fn {
    switch (node.t) {
      case 'lit': {
        const v = node.v;
        return () => v;
      }
      case 'name': {
        addName(node.name);
        const name = node.name;
        return (scope) => scope(name) ?? null;
      }
      case 'unary': {
        const arg = build(node.arg);
        if (node.op === '-') {
          return (scope) => {
            try {
              const v = arg(scope);
              if (nullish(v)) return null;
              return -toNumber(v);
            } catch (e) {
              throw placed(e instanceof Failure ? new FormulaError(`- needs a number but the value ${e.reason}`) : e, text, node.pos);
            }
          };
        }
        return (scope) => {
          try {
            return !truthy(arg(scope), 'not');
          } catch (e) {
            throw placed(e, text, node.pos);
          }
        };
      }
      case 'bin': {
        const l = build(node.l);
        const r = build(node.r);
        const op = node.op;
        const guard =
          (fn: Fn): Fn =>
          (scope) => {
            try {
              return fn(scope);
            } catch (e) {
              throw placed(e, text, node.pos);
            }
          };
        switch (op) {
          case 'and':
            return guard((s) => truthy(l(s), 'and') && truthy(r(s), 'and'));
          case 'or':
            return guard((s) => truthy(l(s), 'or') || truthy(r(s), 'or'));
          case '??':
            return (s) => {
              const a = l(s);
              return isMissing(a) ? r(s) : a;
            };
          case '=':
            return guard((s) => sameValue(l(s), r(s)));
          case '!=':
            return guard((s) => !sameValue(l(s), r(s)));
          case '<':
          case '<=':
          case '>':
          case '>=':
            return guard((s) => {
              const a = l(s);
              const b = r(s);
              if (nullish(a) || nullish(b)) return null;
              const c = compareValues(a, b, op);
              return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
            });
          case '&':
            return guard((s) => joinText(l(s), r(s)));
          default:
            return guard((s) => arith(op, l(s), r(s)));
        }
      }
      case 'call': {
        addCall(node.fn);
        if (node.fn === 'col') {
          const arg = node.args[0];
          if (node.args.length !== 1 || arg?.t !== 'lit' || typeof arg.v !== 'string' || arg.v === '') {
            return bad('col() takes the name of a column as text, such as col(\'First Name\')', node.pos);
          }
          const name = arg.v;
          addName(name);
          return (scope) => scope(name) ?? null;
        }
        const args = node.args.map(build);
        const builtin = BUILTINS.get(node.fn);
        const fn = custom.get(node.fn);
        if (!builtin && !fn) {
          return bad(`unknown function "${node.fn}"${didYouMean(node.fn, known)}`, node.pos, 'see the function list in the docs (plugins/json-specs)');
        }
        if (builtin) {
          if (args.length < builtin.min || args.length > builtin.max) {
            return bad(`${node.fn}() takes ${arity(builtin.min, builtin.max)}, got ${args.length}`, node.pos);
          }
          const name = node.fn;
          return (scope) => {
            try {
              if (builtin.lazy) return builtin.run(makeCall(name, args.map((a) => () => a(scope))));
              const values = args.map((a) => a(scope));
              if (builtin.nulls !== 'pass' && values.some(nullish)) return null;
              return builtin.run(makeCall(name, values));
            } catch (e) {
              throw placed(e, text, node.pos, name);
            }
          };
        }
        const name = node.fn;
        return (scope) => {
          try {
            return fn!(...args.map((a) => a(scope)));
          } catch (e) {
            throw placed(e, text, node.pos, name);
          }
        };
      }
    }
  }

  const run = build(tree);
  return Object.freeze({ text, names: Object.freeze(names), calls: Object.freeze(calls), run: (lookup: Scope) => run(lookup) });
}

/**
 * A formula as a function of the row, ready to be a value in `convert`:
 *
 *   convert({ label: expr("first & ' ' & last"), total: expr('decimal(price * qty, 2)') })
 *
 * It is checked when called (a typo in a function name throws now), and runs per row. A value that cannot be
 * used is an error that names the function and where in the formula; it never contains the value.
 */
export function expr(text: string, options?: FormulaOptions): (row: Row) => unknown {
  const f = compileFormula(text, options);
  return (row) => f.run((name) => pick(row, name));
}
