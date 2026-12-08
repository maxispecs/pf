import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Row } from '@pulpfixer/kit/io';
import { convert, ConvertError } from '../src/convert.js';
import { compileFormula, expr, FormulaError, FORMULA_FUNCTIONS, MAX_DEPTH, MAX_FORMULA_LENGTH } from '../src/formula/index.js';

process.env.NO_COLOR = '1';

const ev = (text: string, row: Row = {}): unknown => expr(text)(row);
const fails = (text: string, row: Row = {}): Error => {
  try {
    expr(text)(row);
  } catch (e) {
    return e as Error;
  }
  throw new assert.AssertionError({ message: `expected "${text}" to fail` });
};
const bad = (text: string): Error => {
  try {
    compileFormula(text);
  } catch (e) {
    return e as Error;
  }
  throw new assert.AssertionError({ message: `expected "${text}" not to compile` });
};

test('literals, names and dotted paths', () => {
  assert.equal(ev('42'), 42);
  assert.equal(ev('1.5'), 1.5);
  assert.equal(ev("'it''s'"), "it's");
  assert.equal(ev('"say ""hi"""'), 'say "hi"');
  assert.equal(ev('true'), true);
  assert.equal(ev('null'), null);
  assert.equal(ev('name', { name: 'Ada' }), 'Ada');
  assert.equal(ev('customer.email', { customer: { email: 'a@b.c' } }), 'a@b.c');
  assert.equal(ev("col('First Name')", { 'First Name': 'Ada' }), 'Ada');
  assert.equal(ev('missing'), null);
});

test('names read only own data: prototype names give null', () => {
  assert.equal(ev('constructor'), null);
  assert.equal(ev('__proto__'), null);
  assert.equal(ev('toString'), null);
  assert.equal(ev('a.constructor', { a: {} }), null);
  assert.equal(ev("col('__proto__')"), null);
});

test('operators and precedence', () => {
  assert.equal(ev('1 + 2 * 3'), 7);
  assert.equal(ev('(1 + 2) * 3'), 9);
  assert.equal(ev('10 - 4 - 3'), 3);
  assert.equal(ev('-2 * 3'), -6);
  assert.equal(ev('7 % 4'), 3);
  assert.equal(ev('9 / 2'), 4.5);
  assert.equal(ev("'a' & 1 + 2"), 'a3');
  assert.equal(ev("first & ' ' & last", { first: 'Ada', last: 'Lovelace' }), 'Ada Lovelace');
  assert.equal(ev('price * qty', { price: '2.5', qty: '4' }), 10, 'numeric text is read as a number');
  assert.equal(ev('1 < 2 and 2 < 3'), true);
  assert.equal(ev('not 1 = 2'), true);
  assert.equal(ev('true or false and false'), true);
});

test('null: arithmetic gives null, & reads it as empty, ?? and coalesce skip missing values', () => {
  assert.equal(ev('a + 1', { a: null }), null);
  assert.equal(ev('-a', { a: null }), null);
  assert.equal(ev("a & 'x'", { a: null }), 'x');
  assert.equal(ev('upper(a)', { a: null }), null);
  assert.equal(ev("nick ?? first", { nick: '', first: 'Ada' }), 'Ada', 'blank text is missing, like in field.*');
  assert.equal(ev("nick ?? first", { nick: 'Ad', first: 'Ada' }), 'Ad');
  assert.equal(ev('coalesce(a, b, 3)', { a: null, b: '  ' }), 3);
  assert.equal(ev('is_null(a)', { a: null }), true);
  assert.equal(ev('is_null(a)', { a: '' }), false);
  assert.equal(ev('is_empty(a)', { a: ' ' }), true);
  assert.equal(ev('null = null'), true);
  assert.equal(ev('a = 1', { a: null }), false);
  assert.equal(ev('a < 1', { a: null }), null);
});

test('comparison: numbers against numeric text compare as numbers, text against text as text', () => {
  assert.equal(ev('qty = 3', { qty: '3' }), true);
  assert.equal(ev('qty > 10', { qty: '9' }), false);
  assert.equal(ev("a = b", { a: '007', b: '7' }), false, 'two texts are texts');
  assert.equal(ev("a < b", { a: 'apple', b: 'banana' }), true);
  assert.equal(ev('a < b', { a: new Date('2026-01-01'), b: new Date('2026-02-01') }), true);
  assert.equal(ev("status != 'open'", { status: 'paid' }), true);
  assert.match(fails('a < b', { a: 'x', b: 1 }).message, /cannot compare a number/);
  assert.match(fails("a < b", { a: true, b: 'x' }).message, /compares numbers, dates or texts/);
});

test('and, or, not, if: null is false, yes/no text is read like field.bool', () => {
  assert.equal(ev('a and b', { a: 'yes', b: 1 }), true);
  assert.equal(ev('a and b', { a: null, b: true }), false);
  assert.equal(ev('not a', { a: null }), true);
  assert.equal(ev("if(a, 'on', 'off')", { a: 'no' }), 'off');
  assert.equal(ev("if(a, 'on')", { a: false }), null);
  assert.match(fails("if(a, 1, 2)", { a: 'banana' }).message, /needs true or false/);
});

test('and, or, if and ?? short-circuit', () => {
  assert.equal(ev('false and 1 / 0 > 1'), false);
  assert.equal(ev('true or 1 / 0 > 1'), true);
  assert.equal(ev('if(true, 1, 1 / 0)'), 1);
  assert.equal(ev('1 ?? 1 / 0'), 1);
  assert.equal(ev('coalesce(1, 1 / 0)'), 1);
});

test('text functions', () => {
  assert.equal(ev('upper(a)', { a: 'ada' }), 'ADA');
  assert.equal(ev('lower(a)', { a: 'ADA' }), 'ada');
  assert.equal(ev('trim(a)', { a: '  x ' }), 'x');
  assert.equal(ev('left(a, 3)', { a: 'Lovelace' }), 'Lov');
  assert.equal(ev('right(a, 4)', { a: 'Lovelace' }), 'lace');
  assert.equal(ev('right(a, 0)', { a: 'x' }), '');
  assert.equal(ev('substr(a, 2, 3)', { a: 'Lovelace' }), 'ove');
  assert.equal(ev('substr(a, 5)', { a: 'Lovelace' }), 'lace');
  assert.equal(ev("replace(a, '-', '')", { a: '12-34-56' }), '123456');
  assert.equal(ev('length(a)', { a: 'héllo' }), 5);
  assert.equal(ev("split(a, ',', 2)", { a: 'x,y,z' }), 'y');
  assert.equal(ev("split(a, ',', 9)", { a: 'x,y' }), null);
  assert.equal(ev("pad_start(a, 5, '0')", { a: '42' }), '00042');
  assert.equal(ev('pad_start(a, 1)', { a: '42' }), '42');
  assert.equal(ev("contains(a, 'ov')", { a: 'Lovelace' }), true);
  assert.equal(ev("starts_with(a, 'Lo')", { a: 'Lovelace' }), true);
  assert.equal(ev("ends_with(a, 'x')", { a: 'Lovelace' }), false);
  assert.equal(ev('text(a)', { a: 12 }), '12');
  assert.equal(ev('left(a, 1)', { a: '🙂x' }), '🙂', 'characters, not UTF-16 units');
  assert.match(fails("replace(a, '', 'x')", { a: 'q' }).message, /text to find is empty/);
  assert.match(fails('pad_start(a, 5000)', { a: 'q' }).message, /more than 1000/);
  assert.match(fails('left(a, -1)', { a: 'q' }).message, /whole number of at least 0/);
  assert.match(fails('upper(a)', { a: { x: 1 } }).message, /first value is not text/);
});

test('number functions', () => {
  assert.equal(ev('number(a)', { a: '12.5' }), 12.5);
  assert.equal(ev('int(a)', { a: '12' }), 12);
  assert.match(fails('int(a)', { a: '12.5' }).message, /not a whole number/);
  assert.equal(ev('round(a)', { a: 2.5 }), 3);
  assert.equal(ev('round(a)', { a: -2.5 }), -3);
  assert.equal(ev('round(a, 2)', { a: 1.005 }), 1.01);
  assert.equal(ev('floor(a)', { a: -1.5 }), -2);
  assert.equal(ev('ceil(a)', { a: 1.2 }), 2);
  assert.equal(ev('abs(a)', { a: -3 }), 3);
  assert.equal(ev('min(a, 2, b)', { a: 5, b: null }), 2, 'nulls are skipped');
  assert.equal(ev('max(a, b)', { a: '5', b: 7 }), 7);
  assert.equal(ev('max(a, b)', { a: null, b: null }), null);
  assert.equal(ev('decimal(a, 2)', { a: '12.345' }), '12.35');
  assert.equal(ev('decimal(a)', { a: '0012.50' }), '12.50');
  assert.equal(ev('decimal(price * qty, 2)', { price: '0.1', qty: '3' }), '0.30', 'floating point noise is cut');
  assert.match(fails('number(a)', { a: 'abc' }).message, /first value is not a number/);
});

test('arithmetic refuses text and division by zero, and says how to join text', () => {
  const e = fails("a + b", { a: 'x', b: 'y' });
  assert.match(e.message, /\+ needs numbers/);
  assert.equal((e as FormulaError).hint, 'use & to join text');
  assert.match(fails('1 / 0').message, /division by zero/);
  assert.match(fails('1 % 0').message, /division by zero/);
  assert.match(fails('a * b', { a: 1e308, b: 10 }).message, /not a finite number/);
});

test('date functions', () => {
  assert.equal((ev('date(a)', { a: '2026-03-04' }) as Date).toISOString(), '2026-03-04T00:00:00.000Z');
  assert.equal((ev("date(a, 'epoch-s')", { a: 1_700_000_000 }) as Date).toISOString(), '2023-11-14T22:13:20.000Z');
  assert.equal(ev('year(a)', { a: '2026-03-04' }), 2026);
  assert.equal(ev('month(a)', { a: '2026-03-04' }), 3);
  assert.equal(ev('day(a)', { a: '2026-03-04' }), 4);
  assert.equal(ev('iso(add_days(a, 30))', { a: '2026-03-04' }), '2026-04-03T00:00:00.000Z');
  assert.equal(ev('days_between(a, b)', { a: '2026-03-04', b: '2026-03-10' }), 6);
  assert.equal(ev("format_date(a, 'dd/mm/yyyy HH:MM:SS')", { a: '2026-03-04T05:06:07Z' }), '04/03/2026 05:06:07');
  assert.equal(ev("format_date(a, 'yyyy-mm')", { a: new Date('2026-03-04') }), '2026-03');
  assert.match(fails("date(a, 'weird')", { a: 'x' }).message, /format must be/);
  assert.match(fails('date(a)', { a: 'nope' }).message, /the value is not an ISO date/);
  assert.match(fails('date(a)', { a: 5 }).message, /not an ISO date/);
});

test('logic and json functions', () => {
  assert.equal(ev("in(a, 'x', 'y')", { a: 'y' }), true);
  assert.equal(ev("in(a, 'x', 'y')", { a: 'z' }), false);
  assert.equal(ev('in(a, 1, 2)', { a: '2' }), true);
  assert.equal(ev('in(a, 1)', { a: null }), false);
  assert.deepEqual(ev('json(a)', { a: '{"x":[1]}' }), { x: [1] });
  assert.deepEqual(ev('json(a)', { a: { already: true } }), { already: true });
  assert.match(fails('json(a)', { a: '{oops' }).message, /not valid JSON/);
});

test('errors never carry the value', () => {
  const secret = 'ssn-123-45-6789';
  for (const text of ['number(a)', 'date(a)', 'int(a)', 'a * 2', 'if(a, 1, 2)', 'a < 1', 'decimal(a)']) {
    const e = fails(text, { a: secret });
    assert.ok(!e.message.includes(secret), `${text}: ${e.message}`);
  }
});

test('a runtime error says which function and where in the formula', () => {
  const e = fails("'x' & number(a)", { a: 'abc' });
  assert.match(e.message, /number\(\): the first value is not a number \(character 7 of "'x' & number\(a\)"\)/);
});

test('syntax errors show the position and a caret', () => {
  const e = bad('1 + * 2');
  assert.match(e.message, /unexpected "\*" at character 5/);
  assert.match(e.message, /\n    1 \+ \* 2\n {8}\^/);
  assert.match(bad('(1 + 2').message, /expected "\)" but found the end of the formula/);
  assert.match(bad("'open").message, /text is not closed/);
  assert.match(bad('1 2').message, /unexpected a number/);
  assert.match(bad('a || b').message, /use "or" here/);
  assert.match(bad('3abc').message, /number cannot be followed by letters/);
  assert.match(bad('f(1,').message, /ends too soon/);
  assert.match(bad('a.b(1)').message, /not a function/);
  assert.match(bad('').message, /empty/);
  assert.match(bad('and').message, /unexpected "and"/);
  assert.match(bad('#').message, /unexpected "#"/);
});

test('unknown functions and wrong argument counts are errors at compile time, with a guess', () => {
  assert.match(bad('uper(a)').message, /unknown function "uper" \(did you mean upper\?\)/);
  assert.match((bad('uper(a)') as FormulaError).hint ?? '', /mxspec > Formulas/);
  assert.match(bad('left(a)').message, /left\(\) takes 2 values, got 1/);
  assert.match(bad('round(a, 1, 2)').message, /round\(\) takes 1 to 2 values/);
  assert.match(bad('min()').message, /min\(\) takes at least 1 value/);
  assert.match(bad('col(a)').message, /col\(\) takes the name of a column as text/);
  assert.match(bad("col('')").message, /col\(\) takes the name/);
});

test('limits: length and nesting', () => {
  assert.match(bad('1+'.repeat(MAX_FORMULA_LENGTH) + '1').message, /longer than 4096/);
  assert.match(bad('('.repeat(MAX_DEPTH + 5) + '1' + ')'.repeat(MAX_DEPTH + 5)).message, /nested more than 64/);
  assert.match(bad('not '.repeat(MAX_DEPTH + 5) + 'true').message, /nested more than 64/);
  // a long chain is not nesting
  assert.equal(ev(Array.from({ length: 500 }, () => '1').join(' + ')), 500);
});

test('names and calls are listed', () => {
  const f = compileFormula("upper(first) & ' ' & col('Last Name') & first");
  assert.deepEqual(f.names, ['first', 'Last Name']);
  assert.deepEqual(f.calls, ['upper', 'col']);
});

test('custom functions: added by name, checked, never shadowing a built-in', () => {
  const f = expr('shout(name) & rev(name)', { functions: { shout: (v) => String(v).toUpperCase() + '!', rev: (v) => [...String(v)].reverse().join('') } });
  assert.equal(f({ name: 'abc' }), 'ABC!cba');
  assert.throws(() => expr('x()', { functions: { upper: () => 1 } }), /already a built-in/);
  assert.throws(() => expr('x()', { functions: { 'bad name': () => 1 } }), /not a usable function name/);
  assert.throws(() => expr('x()', { functions: { and: () => 1 } }), /not a usable function name/);
  const boom = expr('boom(a)', { functions: { boom: () => { throw new Error('it broke'); } } });
  assert.match((() => { try { boom({ a: 1 }); } catch (e) { return (e as Error).message; } return ''; })(), /boom\(\): it broke/);
});

test('every built-in is listed once, sorted', () => {
  assert.deepEqual([...FORMULA_FUNCTIONS], [...new Set(FORMULA_FUNCTIONS)].sort());
  for (const name of ['col', 'if', 'coalesce', 'decimal', 'format_date', 'pad_start']) assert.ok(FORMULA_FUNCTIONS.includes(name), name);
});

test('expr is a convert value, and its errors name the row and field', () => {
  const c = convert({ label: expr("first & ' ' & last"), total: expr('decimal(price * qty, 2)') });
  assert.deepEqual(c({ first: 'Ada', last: 'L', price: '1.50', qty: '3' }), { label: 'Ada L', total: '4.50' });
  assert.throws(
    () => c({ first: 'Ada', last: 'L', price: 'x', qty: 1 }, 6),
    (e: unknown) => e instanceof ConvertError && /row 7, field "total": \* needs numbers/.test(e.message) && e.field === 'total' && e.row === 7,
  );
});
