import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Row } from '@pulpfixer/kit/io';
import { memorySink, memorySource } from '../src/adapters/memory.js';
import { ConvertError, convert, field as f, isConverter } from '../src/convert.js';
import { definePipes } from '../src/define.js';
import { IoError } from '../src/errors.js';
import { from } from '../src/flow.js';
import { capture, ctx, freshAdapters } from './helpers.js';

/** The message of the error `fn` throws. */
function failure(fn: () => unknown): ConvertError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ConvertError, String(e));
    return e;
  }
  throw new assert.AssertionError({ message: 'expected a ConvertError' });
}

const one = (field: { read(row: Row): unknown }, value: unknown) => field.read({ x: value });

test('a string copies a column, a dotted path reads nested data, a missing value is null', () => {
  const c = convert({ id: 'id', city: 'address.city', zip: 'address.zip', first: 'items.0.sku', 'a.b': 'a.b', gone: 'nope' });
  assert.deepEqual(c({ id: 7, address: { city: 'Oslo' }, items: [{ sku: 'S1' }], 'a.b': 'exact', a: { b: 'nested' } }), {
    id: 7,
    city: 'Oslo',
    zip: null,
    first: 'S1',
    'a.b': 'exact',
    gone: null,
  });
  assert.deepEqual(c.fields, ['id', 'city', 'zip', 'first', 'a.b', 'gone']);
  assert.ok(isConverter(c));
  assert.ok(!isConverter(() => 1));
  // an inherited name is not a column
  assert.equal(convert({ x: 'constructor' })({}).x, null);
});

test('functions compute from the whole row and objects nest', () => {
  const c = convert({
    label: (row) => `${row.first} ${row.last}`,
    nothing: () => undefined,
    customer: { name: 'cust', tags: { vip: f.bool('vip') } },
  });
  assert.deepEqual(c({ first: 'Ada', last: 'L', cust: 'Ada L', vip: 'yes' }), {
    label: 'Ada L',
    nothing: null,
    customer: { name: 'Ada L', tags: { vip: true } },
  });
});

test('keep starts from the input row; extend adds and replaces', () => {
  const c = convert({ id: f.int('id'), extra: f.const('x') }, { keep: true });
  assert.deepEqual(c({ id: '5', name: 'n' }), { id: 5, name: 'n', extra: 'x' });
  assert.equal(c.keep, true);
  const d = convert({ a: 'a', b: 'b' }).extend({ b: f.number('b'), c: 'c' });
  assert.deepEqual(d({ a: 1, b: '2', c: 3 }), { a: 1, b: 2, c: 3 });
  assert.deepEqual(d.fields, ['a', 'b', 'c']);
  assert.equal(d.extend({}).keep, false);
});

test('the output always has every key, and "__proto__" is refused', () => {
  const c = convert({ a: 'a', b: f.text('b').optional() });
  assert.deepEqual(Object.keys(c({})), ['a', 'b']);
  assert.throws(() => convert(JSON.parse('{"__proto__": "x"}')), /__proto__/);
  assert.throws(() => convert({ a: 5 as never }), /must be a column name/);
  assert.throws(() => convert({ a: '' }), /name of a column/);
  assert.throws(() => convert(null as never), /needs an object/);
  assert.throws(() => convert({})(5 as never), /needs a row/);
});

test('text takes text and the plain things that have a text', () => {
  assert.equal(one(f.text('x'), 'a b'), 'a b');
  assert.equal(one(f.text('x'), 12), '12');
  assert.equal(one(f.text('x'), true), 'true');
  assert.equal(one(f.text('x'), 5n), '5');
  assert.equal(one(f.text('x'), new Date(Date.UTC(2026, 9, 31))), '2026-10-31T00:00:00.000Z');
  assert.equal(one(f.text('x').trim().lower(), '  AbC '), 'abc');
  assert.equal(one(f.text('x').upper(), 'abc'), 'ABC');
  assert.throws(() => one(f.text('x'), { a: 1 }), /is not text/);
  assert.throws(() => one(f.text('x'), NaN), /is not text/);
});

test('number is strict: an empty string is never 0, no hex, no exponent, no precision loss', () => {
  assert.equal(one(f.number('x'), ' 12.50 '), 12.5);
  assert.equal(one(f.number('x'), '-3'), -3);
  assert.equal(one(f.number('x'), '.5'), 0.5);
  assert.equal(one(f.number('x'), 7), 7);
  assert.equal(one(f.number('x'), 7n), 7);
  for (const bad of ['abc', '0x10', '1e3', '1e', 'NaN', 'Infinity', '1,5', '--1', true, {}]) {
    assert.throws(() => one(f.number('x'), bad), /is not a number/, String(bad));
  }
  assert.throws(() => one(f.number('x'), ''), /is empty/);
  assert.throws(() => one(f.number('x'), '   '), /is empty/);
  assert.throws(() => one(f.number('x'), null), /is empty/);
  assert.throws(() => one(f.number('x'), undefined), /is empty/);
  assert.throws(() => one(f.number('x'), 2n ** 60n), /too large for a number/);
  assert.throws(() => one(f.number('x'), '9007199254740993'), /too large for a number/);
  assert.equal(one(f.number('x'), '9007199254740991'), Number.MAX_SAFE_INTEGER);
});

test('int, div, times and round', () => {
  assert.equal(one(f.int('x'), '42'), 42);
  assert.equal(one(f.int('x'), '42.0'), 42);
  assert.throws(() => one(f.int('x'), '4.5'), /is not a whole number/);
  assert.equal(one(f.number('x').div(4), '10'), 2.5);
  assert.equal(one(f.number('x').times(3), 2), 6);
  assert.equal(one(f.number('x').round(), '2.5'), 3);
  assert.equal(one(f.number('x').round(), '-2.5'), -3);
  assert.equal(one(f.number('x').round(2), '1.005'), 1.01);
  assert.equal(one(f.number('x').div(3).round(2), 10), 3.33);
  assert.throws(() => f.number('x').div(0), /finite number other than 0/);
  assert.throws(() => f.number('x').round(-1), /places/);
});

test('decimal keeps every digit as text', () => {
  assert.equal(one(f.decimal('x'), '12.50'), '12.50');
  assert.equal(one(f.decimal('x'), '007'), '7');
  assert.equal(one(f.decimal('x'), '-0.0'), '0.0');
  assert.equal(one(f.decimal('x'), '+.5'), '0.5');
  assert.equal(one(f.decimal('x'), 5), '5');
  assert.equal(one(f.decimal('x'), 0.1), '0.1');
  assert.equal(one(f.decimal('x'), 123456789012345678901234567890n), '123456789012345678901234567890');
  assert.equal(one(f.decimal('x'), '123456789012345678901234567890.123456789'), '123456789012345678901234567890.123456789');
  for (const bad of ['abc', '1e5', '.', '1.2.3', '1,5']) assert.throws(() => one(f.decimal('x'), bad), /is not a decimal number/, bad);
  assert.throws(() => one(f.decimal('x'), 1e21), /too large/);
  assert.throws(() => one(f.decimal('x'), 2 ** 60), /too large/);
});

test('decimal shift moves the point without floating point', () => {
  const cents = f.decimal('x').shift(-2);
  assert.equal(one(cents, 1234), '12.34');
  assert.equal(one(cents, '1234'), '12.34');
  assert.equal(one(cents, '5'), '0.05');
  assert.equal(one(cents, '-5'), '-0.05');
  assert.equal(one(cents, '1200'), '12.00');
  assert.equal(one(cents, '123456789012345678901234567890'), '1234567890123456789012345678.90');
  assert.equal(one(f.decimal('x').shift(3), '1.5'), '1500');
  assert.equal(one(f.decimal('x').shift(1), '12.34'), '123.4');
  assert.equal(one(f.decimal('x').shift(-5), '12'), '0.00012');
  assert.equal(one(f.decimal('x').shift(2).shift(-2), '1.5'), '1.50');
  assert.equal(one(f.decimal('x').shift(-2), '0'), '0.00');
  assert.throws(() => f.decimal('x').shift(1.5), /whole number/);
  assert.throws(() => f.decimal('x').shift(1000), /whole number/);
});

test('decimal places pads or rounds half away from zero', () => {
  assert.equal(one(f.decimal('x').places(2), '5'), '5.00');
  assert.equal(one(f.decimal('x').places(2), '5.1'), '5.10');
  assert.equal(one(f.decimal('x').places(2), '1.005'), '1.01');
  assert.equal(one(f.decimal('x').places(2), '1.004'), '1.00');
  assert.equal(one(f.decimal('x').places(2), '-1.005'), '-1.01');
  assert.equal(one(f.decimal('x').places(0), '2.5'), '3');
  assert.equal(one(f.decimal('x').places(0), '0.4'), '0');
  assert.equal(one(f.decimal('x').places(2), '9.999'), '10.00');
  assert.equal(one(f.decimal('x').places(2), '-0.001'), '0.00');
  assert.equal(one(f.decimal('x').places(1), '0.05'), '0.1');
  assert.equal(one(f.decimal('x').shift(-4).places(2), '12345'), '1.23');
  assert.throws(() => f.decimal('x').places(-1), /whole number/);
});

test('bool understands the usual words and nothing else', () => {
  for (const yes of [true, 1, 1n, 'true', 'T', ' Yes ', 'y', '1', 'on']) assert.equal(one(f.bool('x'), yes), true, String(yes));
  for (const no of [false, 0, 0n, 'false', 'F', 'No', 'n', '0', 'off']) assert.equal(one(f.bool('x'), no), false, String(no));
  for (const bad of ['maybe', 2, 'truthy', {}]) assert.throws(() => one(f.bool('x'), bad), /is not true or false/, String(bad));
});

test('date reads ISO text, dates and epochs, in UTC', () => {
  const d = (s: string) => new Date(s);
  assert.deepEqual(one(f.date('x'), '2026-10-31'), d('2026-10-31T00:00:00.000Z'));
  assert.deepEqual(one(f.date('x'), '2026-10-31T12:30:15Z'), d('2026-10-31T12:30:15.000Z'));
  assert.deepEqual(one(f.date('x'), '2026-10-31 12:30'), d('2026-10-31T12:30:00.000Z'));
  assert.deepEqual(one(f.date('x'), '2026-10-31T12:30:15.5'), d('2026-10-31T12:30:15.500Z'));
  assert.deepEqual(one(f.date('x'), '2026-10-31T12:30:00+02:00'), d('2026-10-31T10:30:00.000Z'));
  assert.deepEqual(one(f.date('x'), '2026-10-31T12:30:00-0530'), d('2026-10-31T18:00:00.000Z'));
  assert.deepEqual(one(f.date('x'), d('2026-01-02')), d('2026-01-02'));
  assert.deepEqual(one(f.date('x', 'epoch-s'), 1_700_000_000), d('2023-11-14T22:13:20.000Z'));
  assert.deepEqual(one(f.date('x', 'epoch-s'), '1700000000'), d('2023-11-14T22:13:20.000Z'));
  assert.deepEqual(one(f.date('x', 'epoch-ms'), 1_700_000_000_000), d('2023-11-14T22:13:20.000Z'));
  assert.equal(one(f.date('x').iso(), '2026-10-31'), '2026-10-31T00:00:00.000Z');
  for (const bad of ['31/10/2026', 'yesterday', '2026-13-01', '2026-02-30', '2026-10-31T25:00', '2026-10-31T12:30+99:00', 1_700_000_000]) {
    assert.throws(() => one(f.date('x'), bad), /is not (an ISO|a real) date|invalid time zone/, String(bad));
  }
  assert.throws(() => one(f.date('x', 'epoch-s'), 'soon'), /is not an epoch in seconds/);
  assert.throws(() => one(f.date('x', 'epoch-ms'), 1e300), /is not a number|out of range|epoch in milliseconds/);
  assert.throws(() => f.date('x', 'epoch' as never), /format must be/);
  assert.throws(() => one(f.date('x'), new Date(NaN)), /not a valid date/);
});

test('json, oneOf and const', () => {
  assert.deepEqual(one(f.json('x'), '{"a":[1,2]}'), { a: [1, 2] });
  assert.deepEqual(one(f.json('x'), { a: 1 }), { a: 1 });
  assert.throws(() => one(f.json('x'), '{oops'), /is not valid JSON/);
  const status = f.oneOf('x', ['open', 'paid']);
  assert.equal(one(status, ' paid '), 'paid');
  assert.throws(() => one(status, 'void'), /is not one of open, paid/);
  assert.equal(one(f.oneOf('x', [1, 2, 3]), '2'), 2);
  assert.throws(() => f.oneOf('x', [] as never), /list of values/);
  assert.equal(f.const('billing').read({}), 'billing');
  assert.equal(f.const(null).read({}), null);
});

test('optional, default, catch and map', () => {
  for (const none of [undefined, null, '', '  ']) {
    assert.equal(one(f.text('x').optional(), none), null, String(none));
    assert.equal(one(f.number('x').default(0), none), 0);
  }
  assert.equal(one(f.number('x').optional(), '5'), 5);
  assert.throws(() => one(f.number('x').optional(), 'abc'), /is not a number/);
  assert.equal(one(f.number('x').catch(-1), 'abc'), -1);
  assert.equal(one(f.number('x').catch(null), ''), null);
  assert.equal(one(f.number('x').catch(-1), '3'), 3);
  assert.equal(one(f.text('x').map((s) => s.length), 'four'), 4);
  assert.equal(one(f.text('x').trim().map((s) => s + '!').map((s) => s.toUpperCase()), ' a '), 'A!');
  assert.throws(() => one(f.text('x').map(() => { throw new Error('boom'); }), 'a'), /cannot be converted \(boom\)/);
  // a field is immutable: steps never change the field they started from
  const base = f.text('x');
  base.trim();
  assert.equal(one(base, ' a '), ' a ');
});

test('errors name the row, the field and the column', () => {
  const c = convert({ id: 'id', customer: { age: f.int('age') }, amount: f.decimal('amount_cents').shift(-2), mail: f.text('mail') });

  const bad = failure(() => c({ age: 5, amount_cents: 'abc', mail: 'a@b' }, 11));
  assert.equal(bad.message, 'row 12, field "amount": "abc" in amount_cents is not a decimal number');
  assert.equal(bad.field, 'amount');
  assert.equal(bad.row, 12);
  assert.ok(bad instanceof IoError);

  const nested = failure(() => c({ age: 'x', amount_cents: 1, mail: 'a' }, 0));
  assert.equal(nested.message, 'row 1, field "customer.age": "x" in age is not a number');

  const empty = failure(() => c({ age: 5, amount_cents: 1, mail: '' }, 2));
  assert.equal(empty.message, 'row 3, field "mail": mail is empty');
  assert.match(empty.hint ?? '', /optional|default/);

  assert.equal(failure(() => c({ age: 'x', amount_cents: 1, mail: 'a' })).message, 'field "customer.age": "x" in age is not a number');

  const long = failure(() => convert({ n: f.number('n') })({ n: 'x'.repeat(100) }));
  assert.match(long.message, /"x{38}… in n is not a number/);

  const computed = failure(() => convert({ v: () => { throw new Error('no way'); } })({}, 4));
  assert.equal(computed.message, 'row 5, field "v": no way');
});

test('Flow.convert and map run a converter row by row and report the row number', async () => {
  const c = convert({ id: f.int('id'), total: f.decimal('cents').shift(-2) });
  const rows = [{ id: '1', cents: '250' }, { id: '2', cents: '1999' }];
  assert.deepEqual(await from(rows).convert(c).collect(), [{ id: 1, total: '2.50' }, { id: 2, total: '19.99' }]);
  assert.deepEqual(await from(rows).convert({ id: f.int('id') }).collect(), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(await from(rows).map(c).collect(), [{ id: 1, total: '2.50' }, { id: 2, total: '19.99' }]);
  await assert.rejects(() => from([...rows, { id: 'z', cents: '1' }], 2).convert(c).collect(), /row 3, field "id": "z" in id is not a number|row 3, field "id": "z" in id is not a whole number/);
});

test('a converter is a pipe transform and a failed conversion writes nothing', async () => {
  freshAdapters();
  const out: Row[] = [];
  const input: Row[] = [{ id: '1', cents: '250' }, { id: '2', cents: '1999' }];
  const conv = convert({ id: f.int('id'), total: f.decimal('cents').shift(-2) });
  const plugin = definePipes({
    name: 'etl',
    summary: 'Test pipes',
    pipes: { copy: { summary: 'Copy', inputs: () => ({ src: memorySource(input) }), outputs: { dst: memorySink(out) }, transform: conv } },
  });
  const run = (...args: string[]) => capture(() => plugin.commands[0]!.run(ctx(), args));
  assert.equal((await run('copy', '--yes')).code, 0);
  assert.deepEqual(out, [{ id: 1, total: '2.50' }, { id: 2, total: '19.99' }]);

  input.push({ id: '3', cents: 'oops' });
  out.length = 0;
  const r = await run('copy', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /row 3, field "total": "oops" in cents is not a decimal number/);
  assert.deepEqual(out, []);
});

// ---- types (checked by `pnpm typecheck`) ----

test('the output type is inferred from the definition', () => {
  const c = convert({
    id: 'id',
    amount: f.decimal('a').shift(-2),
    qty: f.int('q'),
    note: f.text('n').optional(),
    paid: f.bool('p'),
    at: f.date('at'),
    status: f.oneOf('s', ['open', 'paid']),
    source: f.const('billing'),
    label: (row: Row) => String(row.id),
    maybe: () => (Math.random() > 2 ? 'x' : undefined),
    customer: { name: 'name', age: f.number('age').catch(null) },
  });
  const out = c({ id: 1, a: '100', q: '2', n: '', p: 'y', at: '2026-01-01', s: 'open', age: 'x', name: 'N' });

  const amount: string = out.amount;
  const qty: number = out.qty;
  const note: string | null = out.note;
  const paid: boolean = out.paid;
  const at: Date = out.at;
  const status: 'open' | 'paid' = out.status;
  const source: string = out.source;
  const label: string = out.label;
  const maybe: string | null = out.maybe;
  const age: number | null = out.customer.age;
  const id: unknown = out.id;
  assert.deepEqual([amount, qty, note, paid, at, status, source, label, maybe, age, id], ['1.00', 2, null, true, new Date('2026-01-01'), 'open', 'billing', '1', null, null, 1]);

  // @ts-expect-error amount is text, not a number
  const wrong: number = out.amount;
  // @ts-expect-error a key that is not in the definition
  void out.nope;
  // @ts-expect-error the status is one of the listed values
  const bad: 'void' = out.status;
  const neverRuns = () => {
    // @ts-expect-error optional ends a field: nothing is chained after it
    f.text('x').optional().trim();
  };
  void [wrong, bad, neverRuns];

  const kept = convert({ id: f.int('id') }, { keep: true });
  const k = kept({ id: '1', other: 'x' });
  const kid: number = k.id;
  const other: unknown = k.other;
  assert.deepEqual([kid, other], [1, 'x']);

  const ext = c.extend({ extra: f.bool('e') });
  const extra: boolean = ext({ id: 1, a: '1', q: '1', n: 'x', p: 'y', at: '2026-01-01', s: 'open', age: 1, name: 'N', e: 'no' }).extra;
  assert.equal(extra, false);
});
