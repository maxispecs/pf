import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { IoAdapter, Row } from '@pulpfixer/kit/io';
import { ANON_RULE_NAMES, anonymizationFromJson } from '../src/spec/anonymization.js';
import { CONVERSION_FIELD_KEYS, CONVERSION_TYPES, conversionFromJson } from '../src/spec/conversion.js';
import { anon, anonymization, builtinDetector, convert, field, expr, FORMULA_FUNCTIONS, loadAnonymization, loadConversion, loadSpec, parseSpec, SpecError } from '../src/api.js';
import { ANON_RULE_INFO } from '../src/spec/anonymization.js';
import { keyEnvName } from '../src/anon/keys.js';
import { clearTextDetectors, DETECTOR_LABELS, registerTextDetectors } from '@pulpfixer/kit/text-detector';
import { ConvertError } from '../src/convert.js';
import { IoError } from '../src/errors.js';
import { capture, ctx, freshAdapters } from './helpers.js';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-spec-test-'));
process.env.PF_HOME = path.join(work, 'home');
process.env.NO_COLOR = '1';
process.env[keyEnvName('t')] = 'a'.repeat(64);

const write = (name: string, text: string): string => {
  const file = path.join(work, name);
  fs.writeFileSync(file, text);
  return file;
};
const conv = (fields: unknown, extra: Record<string, unknown> = {}) => conversionFromJson({ kind: 'conversion', version: 1, fields, ...extra });
const problem = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new assert.AssertionError({ message: 'expected an error' });
};

// ---- conversions ----

test('a JSON conversion gives the same rows as the code that says the same', () => {
  const json = conv({
    id: 'invoice_id',
    label: "=first & ' ' & last",
    amount: { type: 'decimal', from: 'amount_cents', shift: -2 },
    email: { type: 'text', trim: true, lower: true, optional: true },
    status: { type: 'oneOf', values: ['open', 'paid'], map: { o: 'open', p: 'paid' } },
    total: { type: 'decimal', expr: 'price * qty', places: 2 },
    created: { type: 'date', from: 'created_at', format: 'epoch-s', iso: true },
    customer: { type: 'object', fields: { name: 'cust_name' } },
  }).converter;
  const code = convert({
    id: 'invoice_id',
    label: expr("first & ' ' & last"),
    amount: field.decimal('amount_cents').shift(-2),
    email: field.text('email').trim().lower().optional(),
    status: field.oneOf('status', ['open', 'paid']),
    total: field.decimal('total').places(2).readWith('price * qty', (r) => Number(r.price) * Number(r.qty)),
    created: field.date('created_at', 'epoch-s').iso(),
    customer: { name: 'cust_name' },
  });
  const row = { invoice_id: 7, first: 'Ada', last: 'L', amount_cents: '1234', email: ' ADA@X.IO ', status: 'p', price: '2.5', qty: '4', created_at: 1_700_000_000, cust_name: 'Ada' };
  const expected = {
    id: 7,
    label: 'Ada L',
    amount: '12.34',
    email: 'ada@x.io',
    status: 'paid',
    total: '10.00',
    created: '2023-11-14T22:13:20.000Z',
    customer: { name: 'Ada' },
  };
  assert.deepEqual(json(row), expected);
  assert.deepEqual(code({ ...row, status: 'open' }), { ...expected, status: 'open' });
  assert.deepEqual(json.fields, ['id', 'label', 'amount', 'email', 'status', 'total', 'created', 'customer']);
  assert.equal(json.keep, false);
});

test('every type of field, with its modifiers', () => {
  const c = conv({
    t: { type: 'text', from: 'a', trim: true, upper: true },
    n: { type: 'number', from: 'b', div: 10, round: 1 },
    nn: { type: 'number', from: 'b', times: 2, round: true },
    i: { type: 'int', from: 'c' },
    d: { type: 'decimal', from: 'e', places: 3 },
    b: { type: 'bool', from: 'f' },
    dt: { type: 'date', from: 'g' },
    j: { type: 'json', from: 'h' },
    k: { type: 'const', value: { fixed: [1, 2] } },
    s: { type: 'oneOf', from: 'o', values: [1, 2, 3] },
  }).converter;
  const r = c({ a: '  x ', b: '27', c: '5', e: '1.5', f: 'yes', g: '2026-03-04', h: '{"x":1}', o: '2' });
  assert.deepEqual(r, { t: 'X', n: 2.7, nn: 54, i: 5, d: '1.500', b: true, dt: new Date('2026-03-04T00:00:00Z'), j: { x: 1 }, k: { fixed: [1, 2] }, s: 2 });
});

test('a field with no from reads the column of its own name', () => {
  const c = conv({ qty: { type: 'int' }, name: { type: 'text', trim: true } }).converter;
  assert.deepEqual(c({ qty: '3', name: ' Ada ' }), { qty: 3, name: 'Ada' });
});

test('optional, default and catch', () => {
  const c = conv({
    a: { type: 'int', optional: true },
    b: { type: 'int', default: 7 },
    c: { type: 'int', catch: -1 },
    d: { type: 'text', optional: true, catch: 'bad' },
    e: { type: 'date', default: '2026-01-31', iso: true },
    f: { type: 'decimal', default: 0 },
    g: { type: 'oneOf', values: ['a', 'b'], default: 'a' },
  }).converter;
  assert.deepEqual(c({ c: 'zzz' }), { a: null, b: 7, c: -1, d: null, e: '2026-01-31T00:00:00.000Z', f: '0', g: 'a' });
  assert.deepEqual(c({ a: '4', b: '5', c: '6', d: 'x', e: '2026-02-01', f: '2.50', g: 'b' }), { a: 4, b: 5, c: 6, d: 'x', e: '2026-02-01T00:00:00.000Z', f: '2.50', g: 'b' });
  const strict = conv({ a: { type: 'int' } }).converter;
  assert.throws(() => strict({}, 2), (e: unknown) => e instanceof ConvertError && /row 3, field "a": a is empty/.test(e.message));
});

test('map replaces values before the conversion, trimmed text too, and leaves the rest', () => {
  const c = conv({ s: { type: 'text', from: 'code', map: { A: 'alpha', '1': 'one' } } }).converter;
  assert.equal(c({ code: 'A' }).s, 'alpha');
  assert.equal(c({ code: ' A ' }).s, 'alpha');
  assert.equal(c({ code: 1 }).s, 'one');
  assert.equal(c({ code: 'Z' }).s, 'Z');
  assert.throws(() => c({ code: null }), /is empty/);
});

test('keep starts from the input row, and a formula can read nested data', () => {
  const c = conv({ total: '=a + b', city: '=customer.address.city' }, { keep: true }).converter;
  assert.deepEqual(c({ a: 1, b: '2', x: 'kept', customer: { address: { city: 'Oslo' } } }), { a: 1, b: '2', x: 'kept', customer: { address: { city: 'Oslo' } }, total: 3, city: 'Oslo' });
  assert.equal(c.keep, true);
});

test('a JSON conversion works as a pipe transform', async () => {
  const converter = conv({ id: 'id', who: '=upper(name)' }).converter;
  const { from } = await import('../src/flow.js');
  const out = await from([{ id: 1, name: 'ada' }, { id: 2, name: 'bo' }]).convert(converter).collect();
  assert.deepEqual(out, [{ id: 1, who: 'ADA' }, { id: 2, who: 'BO' }]);
});

test('errors name the JSON path of the problem', () => {
  assert.match(problem(() => conv({ amount: { type: 'decimal', shfit: -2 } })).message, /^fields\.amount\.shfit: unknown key \(did you mean shift\?\)/);
  assert.match(problem(() => conv({ a: { type: 'decmal' } })).message, /^fields\.a\.type: unknown type "decmal" \(did you mean decimal\?\)/);
  assert.match(problem(() => conv({ a: { from: 'x' } })).message, /^fields\.a\.type: is required/);
  assert.match(problem(() => conv({ a: { type: 'text', from: 'x', expr: 'y' } })).message, /^fields\.a: "from" and "expr" exclude each other/);
  assert.match(problem(() => conv({ a: { type: 'text', optional: true, default: 'x' } })).message, /^fields\.a: "optional" and "default" exclude each other/);
  assert.match(problem(() => conv({ a: { type: 'int', default: 'x' } })).message, /^fields\.a\.default: the default must be a whole number/);
  assert.match(problem(() => conv({ a: { type: 'date', default: 'x' } })).message, /^fields\.a\.default: the default must be ISO date text/);
  assert.match(problem(() => conv({ a: { type: 'oneOf', values: ['x'], default: 'y' } })).message, /^fields\.a\.default: the default must be one of x/);
  assert.match(problem(() => conv({ a: { type: 'oneOf' } })).message, /^fields\.a\.values: must be a non-empty list/);
  assert.match(problem(() => conv({ a: { type: 'date', format: 'weird' } })).message, /^fields\.a\.format: must be one of iso, epoch-s, epoch-ms/);
  assert.match(problem(() => conv({ a: { type: 'decimal', shift: 1.5 } })).message, /^fields\.a\.shift: must be a whole number/);
  assert.match(problem(() => conv({ a: { type: 'number', div: 0 } })).message, /^fields\.a\.div: div needs a finite number other than 0/);
  assert.match(problem(() => conv({ a: { type: 'text', trim: 'yes' } })).message, /^fields\.a\.trim: must be true or false/);
  assert.match(problem(() => conv({ a: { type: 'const' } })).message, /^fields\.a: "value" is required/);
  assert.match(problem(() => conv({ a: { type: 'const', value: 1, from: 'x' } })).message, /^fields\.a\.from: unknown key/);
  assert.match(problem(() => conv({ a: { type: 'text', map: [] } })).message, /^fields\.a\.map: must be an object/);
  assert.match(problem(() => conv({ a: 5 })).message, /^fields\.a: must be a column name, a formula/);
  assert.match(problem(() => conv({ a: '' })).message, /^fields\.a: a column name cannot be empty/);
  assert.match(problem(() => conv({})).message, /^fields: must be an object with at least one field/);
  assert.match(problem(() => conv({ o: { type: 'object', fields: {} } })).message, /^fields\.o\.fields: must be an object with at least one field/);
  assert.match(problem(() => conv({ o: { type: 'object', fields: { a: 'x' }, trim: true } })).message, /^fields\.o\.trim: unknown key/);
});

test('formula errors are reported at load, at the field, with the caret', () => {
  const e = problem(() => conv({ label: '=first & ' }));
  assert.ok(e instanceof SpecError);
  assert.match(e.message, /^fields\.label: the formula ends too soon at character 9/);
  assert.match(problem(() => conv({ a: '=uper(x)' })).message, /^fields\.a: unknown function "uper" \(did you mean upper\?\)/);
  assert.match(problem(() => conv({ a: { type: 'text', expr: 'nope(1)' } })).message, /^fields\.a\.expr: unknown function "nope"/);
  assert.match(problem(() => conv({ a: '=' })).message, /^fields\.a: the formula is empty/);
});

test('the header: kind, version, unknown keys, __proto__', () => {
  const doc = (more: Record<string, unknown>) => () => conversionFromJson({ kind: 'conversion', version: 1, fields: { a: 'x' }, ...more });
  assert.match(problem(() => conversionFromJson([])).message, /a conversion spec is a JSON object/);
  assert.match(problem(() => conversionFromJson({ version: 1, fields: { a: 'x' } })).message, /^kind: must be "conversion"/);
  assert.match(problem(() => conversionFromJson({ kind: 'anonymization', version: 1, fields: {} })).message, /^kind: must be "conversion" \(this spec says "anonymization"\)/);
  assert.match(problem(() => conversionFromJson({ kind: 'conversion', fields: { a: 'x' } })).message, /^version: must be 1/);
  assert.match(problem(() => conversionFromJson({ kind: 'conversion', version: 2, fields: { a: 'x' } })).message, /^version: 2 is newer than this pf reads \(1\): update pf/);
  assert.match(problem(doc({ feilds: 1 })).message, /^feilds: unknown key/);
  assert.match(problem(doc({ keep: 'yes' })).message, /^keep: must be true or false/);
  assert.match(problem(() => conversionFromJson({ kind: 'conversion', version: 1 })).message, /"fields" is required/);
  const proto = JSON.parse('{"kind":"conversion","version":1,"fields":{"__proto__":"x"}}');
  assert.match(problem(() => conversionFromJson(proto)).message, /"__proto__" cannot be a field name/);
  assert.doesNotThrow(doc({ $schema: 'x', description: 'ok' }));
});

test('custom functions given to the loader are available to every formula', () => {
  const c = conversionFromJson(
    { kind: 'conversion', version: 1, fields: { a: '=shout(name)', b: { type: 'text', expr: 'shout(name)' } } },
    { functions: { shout: (v) => String(v).toUpperCase() } },
  ).converter;
  assert.deepEqual(c({ name: 'ada' }), { a: 'ADA', b: 'ADA' });
});

test('the outline says how each field is made', () => {
  const s = conv({ id: 'invoice_id', label: '=upper(a)', n: { type: 'int', from: 'q', optional: true }, o: { type: 'object', fields: { x: 'y' } } });
  assert.deepEqual(s.outline, [
    ['id', '<- invoice_id'],
    ['label', '= upper(a)'],
    ['n', 'int from q, optional'],
    ['o.x', '<- y'],
  ]);
});

// ---- anonymization ----

const policyDoc = {
  kind: 'anonymization',
  version: 1,
  key: 't',
  tables: {
    users: {
      id: 'keep',
      email: 'email',
      name: { rule: 'name', as: 'person' },
      born: 'date.year',
      zip: { rule: 'truncate', length: 3 },
      iban: { rule: 'mask', keepEnd: 4 },
      joined: { rule: 'date.shift', days: 30, by: 'id' },
      initials: { rule: 'expr', expr: "left(value, 1) & '.'" },
      notes: 'null',
      level: { rule: 'number.round', step: 10 },
    },
    sessions: 'skip',
  },
};

test('a JSON policy gives the same rows as the code policy', () => {
  const json = anonymizationFromJson(policyDoc).policy;
  const code = anonymization({
    key: 't',
    tables: {
      users: {
        id: anon.keep(),
        email: anon.email(),
        name: anon.name({ as: 'person' }),
        born: anon.date.year(),
        zip: anon.truncate(3),
        iban: anon.mask({ keepEnd: 4 }),
        joined: anon.date.shift({ days: 30, by: 'id' }),
        initials: anon.expr("left(value, 1) & '.'"),
        notes: anon.null(),
        level: anon.number.round(10),
      },
      sessions: anon.skip(),
    },
  });
  const row = { id: 5, email: 'ada@x.io', name: 'Ada L', born: '1987-06-14', zip: '10115', iban: 'DE89370400440532013000', joined: '2024-05-01', initials: 'Ada', notes: 'hi', level: 47 };
  const a = json.table('users')(row);
  assert.deepEqual(a, code.table('users')(row));
  assert.equal(a.born, '1987-01-01');
  assert.equal(a.zip, '101');
  assert.equal(a.iban, '******************3000');
  assert.equal(a.initials, 'A.');
  assert.equal(a.notes, null);
  assert.equal(a.level, 50);
  assert.notEqual(a.email, 'ada@x.io');
  assert.deepEqual([...json.tables], ['users']);
  assert.deepEqual([...json.skipped], ['sessions']);
});

test('every rule name a policy accepts builds', () => {
  const sample: Record<string, unknown> = {
    const: { value: 'x' },
    truncate: { length: 2 },
    'date.shift': { days: 3 },
    'number.round': { step: 5 },
    expr: { expr: 'value' },
  };
  for (const name of ANON_RULE_NAMES) {
    const rule = Object.keys(sample).includes(name) ? { rule: name, ...(sample[name] as object) } : name;
    assert.doesNotThrow(() => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { c: rule } } }), name);
  }
  assert.ok(!ANON_RULE_NAMES.includes('custom'));
});

test('policy errors name the JSON path and the fix', () => {
  const pol = (c: unknown, extra: Record<string, unknown> = {}) => () => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { c } }, ...extra });
  assert.match(problem(pol('emial')).message, /^tables\.u\.c: unknown rule "emial" \(did you mean email\?\)/);
  assert.match(problem(pol('custom')).message, /unknown rule "custom"/);
  assert.match(String((problem(pol('custom')) as IoError).hint), /code only/);
  assert.match(problem(pol('truncate')).message, /^tables\.u\.c: the rule "truncate" needs "length"/);
  assert.match(String((problem(pol('truncate')) as IoError).hint), /\{ "rule": "truncate", "length": \.\.\. \}/);
  assert.match(problem(pol({ rule: 'mask', keepEnd: -1 })).message, /^tables\.u\.c\.keepEnd: must be at least 0/);
  assert.match(problem(pol({ rule: 'mask', keepend: 2 })).message, /^tables\.u\.c\.keepend: unknown key \(did you mean keepEnd\?\)/);
  assert.match(problem(pol({ rule: 'email', as: '' })).message, /^tables\.u\.c\.as: must be a non-empty text/);
  assert.match(problem(pol({ rule: 'date.shift', days: 0 })).message, /^tables\.u\.c\.days: must be at least 1/);
  assert.match(problem(pol({ rule: 'expr', expr: 'nope(1)' })).message, /^tables\.u\.c: anon\.expr: .*unknown function "nope"/s);
  assert.match(problem(pol({ rule: 'hash', length: 100 })).message, /hash length/);
  assert.match(problem(pol(5)).message, /^tables\.u\.c: must be a rule name or an object/);
  assert.match(problem(pol({})).message, /^tables\.u\.c: "rule" is required/);
  assert.match(problem(pol('keep', { key: 'Bad Key' })).message, /key/);
  assert.match(problem(() => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: {} })).message, /^tables: must be an object/);
  assert.match(problem(() => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: {} } })).message, /^tables\.u: must be an object of column to rule/);
  assert.match(problem(() => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: 'skip' } })).message, /copies no table/);
  assert.match(problem(() => anonymizationFromJson({ kind: 'anonymization', version: 1, tables: { u: { c: 'keep' } } })).message, /"key" is required/);
  const proto = JSON.parse('{"kind":"anonymization","version":1,"key":"t","tables":{"__proto__":{"c":"keep"}}}');
  assert.match(problem(() => anonymizationFromJson(proto)).message, /"__proto__" cannot be a table name/);
});

test('a policy from JSON fails closed like one from code', () => {
  const p = anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { id: 'keep', email: 'email' } } }).policy;
  const e = problem(() => p.table('u')({ id: 1, email: 'a@b.c', ssn: '123' }, 4));
  assert.match(e.message, /table u: row 5: column ssn has no anonymization rule/);
  assert.ok(!e.message.includes('123'));
});

test('expr rules: the columns a formula reads must have a rule, and an error never carries a value', () => {
  assert.match(
    problem(() => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { a: { rule: 'expr', expr: 'value & other' } } } })).message,
    /the rule reads column "other", which has no rule in this table/,
  );
  const p = anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { a: { rule: 'expr', expr: 'number(value) * 2' } } } }).policy;
  assert.equal(p.table('u')({ a: '4' }).a, 8);
  const e = problem(() => p.table('u')({ a: 'secret-value' }, 0));
  assert.ok(!e.message.includes('secret-value'), e.message);
  assert.equal(p.table('u')({ a: null }).a, null, 'null stays null');
  const r = anon.expr("col('value') & value");
  assert.ok(r.needs === undefined || r.needs.includes('value') === false);
});

test('scrub rules: options are checked with their JSON path, and a spec scrubs like the code does', async () => {
  const pol = (c: unknown) => () => anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { c } } });
  assert.match(problem(pol({ rule: 'scrub', language: [] })).message, /^tables\.u\.c\.language: must be a language code or a non-empty list/);
  assert.match(problem(pol({ rule: 'scrub', language: 5 })).message, /^tables\.u\.c\.language:/);
  assert.match(problem(pol({ rule: 'scrub', known: 'yes' })).message, /^tables\.u\.c\.known: must be true or false/);
  assert.match(problem(pol({ rule: 'scrub', labels: [] })).message, /^tables\.u\.c\.labels: must be an object of label to rule/);
  assert.match(problem(pol({ rule: 'scrub', labels: { persn: 'name' } })).message, /^tables\.u\.c\.labels\.persn: unknown label "persn" \(did you mean person\?\)/);
  assert.match(problem(pol({ rule: 'scrub', labels: { person: 'nme' } })).message, /^tables\.u\.c\.labels\.person: unknown rule "nme" \(did you mean name\?\)/);
  assert.match(problem(pol({ rule: 'scrub', labels: { person: 'scrub' } })).message, /cannot replace a finding/);
  assert.match(problem(pol({ rule: 'scrub', detecter: 'x' })).message, /^tables\.u\.c\.detecter: unknown key \(did you mean detector\?\)/);

  clearTextDetectors();
  registerTextDetectors([builtinDetector], 'built in');
  const spec = anonymizationFromJson({
    kind: 'anonymization',
    version: 1,
    key: 't',
    tables: { u: { id: 'keep', notes: { rule: 'scrub', language: ['en'], labels: { email: 'keep', phone: { rule: 'redact', text: '[tel]' } } } } },
  });
  assert.match(spec.outline.find(([w]) => w === 'u.notes')![1], /^scrub \(language/);
  await spec.policy.prepare();
  const out = spec.policy.table('u')({ id: 1, notes: 'mail ada@x.io or call +1 415 555 0132 from 203.0.113.9' });
  assert.match(String(out.notes), /^mail ada@x\.io or call \[tel\] from 192\.0\.2\.|^mail ada@x\.io or call \[tel\] from (198\.51\.100|203\.0\.113)\./);
  await spec.policy.close();
  const plain = anonymizationFromJson({ kind: 'anonymization', version: 1, key: 't', tables: { u: { c: 'scrub' } } });
  await plain.policy.prepare();
  assert.equal(plain.policy.table('u')({ c: 'nothing here' }).c, 'nothing here');
  await plain.policy.close();
});

// ---- loading ----

test('loadSpec reads a file, dispatches on kind, and names the file in errors', () => {
  const c = write('c.json', JSON.stringify({ kind: 'conversion', version: 1, fields: { a: '=1 + 1' } }));
  const a = write('a.json', JSON.stringify(policyDoc));
  const sc = loadSpec(c);
  assert.equal(sc.kind, 'conversion');
  assert.equal(sc.kind === 'conversion' && sc.converter({}).a, 2);
  assert.equal(loadSpec(a).kind, 'anonymization');
  assert.equal(loadConversion(new URL(`file://${c}`)).kind, 'conversion');
  assert.equal(loadAnonymization(a).kind, 'anonymization');
  assert.match(problem(() => loadConversion(a)).message, /is an anonymization spec, not a conversion/);
  assert.match(problem(() => loadAnonymization(c)).message, /is a conversion spec, not an anonymization policy/);

  const badFile = write('bad.json', JSON.stringify({ kind: 'conversion', version: 1, fields: { a: { type: 'nope' } } }));
  assert.match(problem(() => loadSpec(badFile)).message, /^bad\.json: fields\.a\.type: unknown type "nope"/);
  assert.match(problem(() => loadSpec(write('junk.json', '{oops'))).message, /^junk\.json: is not valid JSON/);
  assert.match(problem(() => loadSpec(write('k.json', '{"kind":"other"}'))).message, /^k\.json: kind: must be "conversion" or "anonymization" \(an mxspec document is one of the two\)/);
  assert.match(problem(() => loadSpec(path.join(work, 'missing.json'))).message, /does not exist/);
  assert.match(problem(() => loadSpec(work)).message, /is not a file/);
  assert.match(problem(() => loadSpec(write('big.json', ' '.repeat(1024 * 1024 + 1)))).message, /larger than 1024 KiB/);
  assert.equal(parseSpec('{"kind":"conversion","version":1,"fields":{"a":"x"}}').kind, 'conversion');
});

// ---- the JSON Schema files ----

const readSchema = (name: string): any => JSON.parse(fs.readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), 'utf8'));

test('conversion.schema.json lists the same types, keys and functions as the code', () => {
  const s = readSchema('conversion');
  assert.equal(s.title, 'mxspec conversion');
  for (const t of CONVERSION_TYPES) {
    const def = s.$defs[`type-${t}`];
    assert.ok(def, `type ${t}`);
    assert.equal(def.properties.type.const, t);
    assert.deepEqual(Object.keys(def.properties).sort(), [...CONVERSION_FIELD_KEYS[t]].sort(), t);
    assert.equal(def.additionalProperties, false);
  }
  assert.deepEqual(s.$defs.field.oneOf.slice(1).map((r: { $ref: string }) => r.$ref.replace('#/$defs/type-', '')), [...CONVERSION_TYPES]);
  assert.deepEqual(s.$defs.formula['x-functions'], [...FORMULA_FUNCTIONS]);
  assert.deepEqual(Object.keys(s.properties).sort(), ['$schema', 'description', 'fields', 'keep', 'kind', 'version']);
});

test('anonymization.schema.json lists the same rules, options and functions as the code', () => {
  const s = readSchema('anonymization');
  assert.equal(s.title, 'mxspec anonymization policy');
  const rules: Array<{ properties: Record<string, any>; required: string[] }> = s.$defs.rule.oneOf.slice(1);
  const simple: string[] = s.$defs.rule.oneOf[0].enum;
  const objectNames = rules.map((r) => r.properties.rule.const as string);
  assert.deepEqual([...objectNames].sort(), [...ANON_RULE_NAMES]);
  for (const r of rules) {
    const name = r.properties.rule.const as string;
    const info = ANON_RULE_INFO[name]!;
    assert.deepEqual(Object.keys(r.properties).filter((k) => k !== 'rule').sort(), Object.keys(info.options).sort(), name);
    assert.deepEqual(r.required.filter((k) => k !== 'rule').sort(), [...info.required].sort(), name);
  }
  assert.deepEqual([...simple].sort(), Object.entries(ANON_RULE_INFO).filter(([, i]) => i.required.length === 0).map(([n]) => n).sort());
  assert.deepEqual(s.$defs.formula['x-functions'], [...FORMULA_FUNCTIONS]);
  assert.deepEqual(s.$defs.label.enum, [...DETECTOR_LABELS]);
});

test('the example spec documents in the schema folder are accepted by the code', () => {
  assert.ok(conversionFromJson({ $schema: '../schemas/conversion.schema.json', kind: 'conversion', version: 1, fields: { a: 'x' } }));
});

// ---- pf io check / convert ----

/** A reader for `.csv`-named files that holds JSON Lines, so the command is tested without plugin-csv. */
const fakeCsv: IoAdapter<{ path: string }> = {
  id: 'csv',
  label: 'test reader',
  harmless: true,
  describe: (c) => `csv ${c.path}`,
  async source(config) {
    const rows = fs.readFileSync(config.path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
    return { batches: () => (async function* () { yield rows; })(), close: async () => undefined };
  },
};

test('pf io check validates a spec and shows what it does without reading anything', async () => {
  const { ioCommand } = await import('../src/index.js');
  const run = (...args: string[]) => capture(() => ioCommand.run(ctx(), args));
  const c = write('check-c.json', JSON.stringify({ kind: 'conversion', version: 1, description: 'invoices', fields: { id: 'invoice_id', label: '=upper(a)' } }));
  const r = await run('check', c);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /check-c\.json is an mxspec conversion of 2 fields/);
  assert.match(r.stdout, /invoice_id/);
  assert.match(r.stdout, /= upper\(a\)/);
  assert.match(r.stderr, /Valid\. Nothing was read or run/);
  const j = JSON.parse((await run('check', c, '--json')).stdout);
  assert.deepEqual(j, { schema: 1, kind: 'conversion', description: 'invoices', fields: ['id', 'label'], keep: false, outline: [{ where: 'id', how: '<- invoice_id' }, { where: 'label', how: '= upper(a)' }] });

  const a = write('check-a.json', JSON.stringify(policyDoc));
  const ra = await run('check', a);
  assert.match(ra.stdout, /an mxspec anonymization policy: key "t", 1 table, 1 skipped/);
  assert.match(ra.stdout, /users\.zip +│ truncate \(length 3\)/);
  assert.match(ra.stdout, /sessions +│ skipped/);
  const ja = JSON.parse((await run('check', a, '--json')).stdout);
  assert.deepEqual([ja.kind, ja.key, ja.tables, ja.skipped], ['anonymization', 't', ['users'], ['sessions']]);

  const bad = await run('check', write('check-bad.json', '{"kind":"conversion","version":1,"fields":{"a":{"type":"x"}}}'));
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /check-bad\.json: fields\.a\.type: unknown type "x"/);
  assert.equal((await run('check')).code, 2);
  assert.equal((await run('check', c, 'extra')).code, 2);
  assert.equal((await run('check', path.join(work, 'nope.json'))).code, 1);
});

test('pf io convert runs a conversion over a file and prints the rows', async () => {
  freshAdapters(fakeCsv as unknown as IoAdapter<any>);
  const { ioCommand } = await import('../src/index.js');
  const run = (...args: string[]) => capture(() => ioCommand.run(ctx(), ['convert', ...args]));
  const spec = write('conv.json', JSON.stringify({ kind: 'conversion', version: 1, fields: { id: { type: 'int', from: 'n' }, label: '=upper(name)' } }));
  const input = write('in.csv', ['{"n":"1","name":"ada"}', '{"n":"2","name":"bo"}', '{"n":"3","name":"cy"}'].join('\n'));
  const r = await run(spec, input);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l)), [{ id: 1, label: 'ADA' }, { id: 2, label: 'BO' }, { id: 3, label: 'CY' }]);
  const limited = await run(spec, input, '--limit', '2', '--format', 'csv');
  assert.equal(limited.code, 0, limited.stderr);
  assert.equal(limited.stdout.trim().split('\n').length, 3, 'a header and two rows');
  const failing = await run(spec, write('in2.csv', '{"n":"x","name":"a"}'));
  assert.equal(failing.code, 1);
  assert.match(failing.stderr, /row 1, field "id"/);
  assert.equal((await run(spec)).code, 2);
  assert.equal((await run(spec, input, '--table', 't')).code, 2);
  assert.equal((await run(spec, input, '--limit', '0')).code, 2);
  assert.equal((await run(spec, input, '--format', 'xml')).code, 2);
  assert.equal((await run(spec, write('in.txt', 'x'))).code, 2);
  assert.match((await run(spec, write('in.txt', 'x'))).stderr, /cannot tell how to read/);
});

test('pf io convert anonymizes one table of a policy and needs --table', async () => {
  freshAdapters(fakeCsv as unknown as IoAdapter<any>);
  const { ioCommand } = await import('../src/index.js');
  const run = (...args: string[]) => capture(() => ioCommand.run(ctx(), ['convert', ...args]));
  const spec = write('pol.json', JSON.stringify({ kind: 'anonymization', version: 1, key: 't', tables: { users: { id: 'keep', email: 'email' }, sessions: 'skip' } }));
  const input = write('users.csv', '{"id":1,"email":"ada@x.io"}');
  const r = await run(spec, input, '--table', 'users');
  assert.equal(r.code, 0, r.stderr);
  const row = JSON.parse(r.stdout.trim());
  assert.equal(row.id, 1);
  assert.match(row.email, /@example\.invalid$/);
  assert.ok(!r.stdout.includes('ada@x.io'));
  const none = await run(spec, input);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /say which table.*users/);
  const unknown = await run(spec, input, '--table', 'sessions');
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /it is skipped/);
  assert.equal((await run(spec, input, '--table', 'nope')).code, 2);
  const open = await run(spec, write('open.csv', '{"id":1,"email":"a@b.c","ssn":"1"}'), '--table', 'users');
  assert.equal(open.code, 1);
  assert.match(open.stderr, /column ssn has no anonymization rule/);
  assert.equal(open.stdout, '', 'nothing is printed when the policy refuses');
});
