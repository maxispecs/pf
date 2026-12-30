import { IoError } from '../errors.js';

/** A formula that cannot be read, or that failed on a value. It never carries a data value. */
export class FormulaError extends IoError {
  constructor(
    message: string,
    hint?: string,
    /** 0-based position in the formula text, when known. */
    readonly pos?: number,
  ) {
    super(message, hint);
    this.name = 'FormulaError';
  }
}

export const MAX_FORMULA_LENGTH = 4096;
export const MAX_DEPTH = 64;

export type Node =
  | { t: 'lit'; v: string | number | boolean | null }
  | { t: 'name'; name: string; pos: number }
  | { t: 'unary'; op: '-' | 'not'; arg: Node; pos: number }
  | { t: 'bin'; op: BinOp; l: Node; r: Node; pos: number }
  | { t: 'call'; fn: string; args: Node[]; pos: number };

export type BinOp = '+' | '-' | '*' | '/' | '%' | '&' | '=' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | '??';

type Tok =
  | { k: 'num'; v: number; pos: number }
  | { k: 'str'; v: string; pos: number }
  | { k: 'id'; v: string; pos: number }
  | { k: 'op'; v: string; pos: number }
  | { k: 'end'; pos: number };

/** The message with the formula and a caret under the position. */
export function located(message: string, text: string, pos: number): string {
  const line = text.length > 120 ? text.slice(0, 117) + '...' : text;
  const at = Math.min(pos, line.length);
  return `${message} at character ${pos + 1}\n    ${line}\n    ${' '.repeat(at)}^`;
}

const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isIdStart = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdPart = (c: string): boolean => isIdStart(c) || isDigit(c);

const KEYWORDS = new Set(['and', 'or', 'not', 'true', 'false', 'null']);

function lex(text: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const bad = (msg: string, at: number): never => {
    throw new FormulaError(located(msg, text, at));
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++;
      continue;
    }
    const pos = i;
    if (isDigit(c) || (c === '.' && isDigit(text[i + 1] ?? ''))) {
      let j = i;
      while (isDigit(text[j] ?? '')) j++;
      if (text[j] === '.') {
        j++;
        while (isDigit(text[j] ?? '')) j++;
      }
      if (isIdStart(text[j] ?? '')) bad('a number cannot be followed by letters', j);
      const v = Number(text.slice(i, j));
      if (!Number.isFinite(v)) bad('the number is too large', pos);
      toks.push({ k: 'num', v, pos });
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let v = '';
      for (;;) {
        if (j >= text.length) bad('the text is not closed', pos);
        const d = text[j]!;
        if (d === c) {
          if (text[j + 1] === c) {
            v += c;
            j += 2;
            continue;
          }
          j++;
          break;
        }
        v += d;
        j++;
      }
      toks.push({ k: 'str', v, pos });
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      let j = i;
      for (;;) {
        while (isIdPart(text[j] ?? '')) j++;
        // a dotted path: customer.email
        if (text[j] === '.' && isIdStart(text[j + 1] ?? '')) {
          j++;
          continue;
        }
        break;
      }
      toks.push({ k: 'id', v: text.slice(i, j), pos });
      i = j;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === '!=' || two === '<=' || two === '>=' || two === '??') {
      toks.push({ k: 'op', v: two, pos });
      i += 2;
      continue;
    }
    if ('+-*/%&=<>(),'.includes(c)) {
      toks.push({ k: 'op', v: c, pos });
      i++;
      continue;
    }
    if (c === '|' || c === '!') bad(`use ${c === '|' ? '"or"' : '"not" or "!="'} here`, pos);
    bad(`unexpected "${c}"`, pos);
  }
  toks.push({ k: 'end', pos: text.length });
  return toks;
}

// binding power: bigger binds tighter
const BIN: Record<string, { bp: number; op: BinOp }> = {
  '??': { bp: 1, op: '??' },
  or: { bp: 2, op: 'or' },
  and: { bp: 3, op: 'and' },
  '=': { bp: 5, op: '=' },
  '!=': { bp: 5, op: '!=' },
  '<': { bp: 5, op: '<' },
  '<=': { bp: 5, op: '<=' },
  '>': { bp: 5, op: '>' },
  '>=': { bp: 5, op: '>=' },
  '&': { bp: 6, op: '&' },
  '+': { bp: 7, op: '+' },
  '-': { bp: 7, op: '-' },
  '*': { bp: 8, op: '*' },
  '/': { bp: 8, op: '/' },
  '%': { bp: 8, op: '%' },
};
const NOT_BP = 4;
const NEG_BP = 9;

/** An mxspec formula to a syntax tree. Nothing is evaluated here. */
export function parseFormula(text: string): Node {
  if (typeof text !== 'string' || text.trim() === '') throw new FormulaError('the formula is empty');
  if (text.length > MAX_FORMULA_LENGTH) throw new FormulaError(`the formula is longer than ${MAX_FORMULA_LENGTH} characters`);
  const toks = lex(text);
  let at = 0;
  let depth = 0;

  const peek = (): Tok => toks[at]!;
  const bad = (msg: string, pos: number): never => {
    throw new FormulaError(located(msg, text, pos));
  };
  const isOp = (t: Tok, v: string): boolean => t.k === 'op' && t.v === v;
  const describe = (t: Tok): string => (t.k === 'end' ? 'the end of the formula' : t.k === 'str' ? 'a text' : t.k === 'num' ? 'a number' : `"${t.v}"`);

  function expr(minBp: number): Node {
    if (++depth > MAX_DEPTH) bad(`the formula is nested more than ${MAX_DEPTH} levels deep`, peek().pos);
    let left = prefix();
    for (;;) {
      const t = peek();
      const key = t.k === 'op' ? t.v : t.k === 'id' && (t.v === 'and' || t.v === 'or') ? t.v : undefined;
      const info = key === undefined ? undefined : BIN[key];
      if (!info || info.bp < minBp) break;
      at++;
      // the operators are left associative
      const right = expr(info.bp + 1);
      left = { t: 'bin', op: info.op, l: left, r: right, pos: t.pos };
    }
    depth--;
    return left;
  }

  function prefix(): Node {
    const t = peek();
    at++;
    switch (t.k) {
      case 'num':
        return { t: 'lit', v: t.v };
      case 'str':
        return { t: 'lit', v: t.v };
      case 'end':
        return bad('the formula ends too soon', t.pos);
      case 'op': {
        if (t.v === '(') {
          const inner = expr(0);
          const close = peek();
          if (!isOp(close, ')')) bad(`expected ")" but found ${describe(close)}`, close.pos);
          at++;
          return inner;
        }
        if (t.v === '-') return { t: 'unary', op: '-', arg: expr(NEG_BP), pos: t.pos };
        return bad(`unexpected ${describe(t)}`, t.pos);
      }
      case 'id': {
        if (t.v === 'true') return { t: 'lit', v: true };
        if (t.v === 'false') return { t: 'lit', v: false };
        if (t.v === 'null') return { t: 'lit', v: null };
        if (t.v === 'not') return { t: 'unary', op: 'not', arg: expr(NOT_BP), pos: t.pos };
        if (t.v === 'and' || t.v === 'or') return bad(`unexpected "${t.v}"`, t.pos);
        if (isOp(peek(), '(')) {
          if (t.v.includes('.')) bad(`"${t.v}" is not a function (a dotted name is a column path)`, t.pos);
          at++;
          const args: Node[] = [];
          if (isOp(peek(), ')')) {
            at++;
          } else {
            for (;;) {
              args.push(expr(0));
              const next = peek();
              at++;
              if (isOp(next, ',')) continue;
              if (isOp(next, ')')) break;
              bad(`expected "," or ")" but found ${describe(next)}`, next.pos);
            }
          }
          return { t: 'call', fn: t.v, args, pos: t.pos };
        }
        if (KEYWORDS.has(t.v)) return bad(`unexpected "${t.v}"`, t.pos);
        return { t: 'name', name: t.v, pos: t.pos };
      }
    }
  }

  const tree = expr(0);
  const rest = peek();
  if (rest.k !== 'end') bad(`unexpected ${describe(rest)}`, rest.pos);
  return tree;
}
