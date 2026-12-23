import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ioRef, type Row } from '@pulpfixer/kit/io';
import { memorySink, memorySource } from '../src/adapters/memory.js';
import { anon, anonymization } from '../src/api.js';
import { ConvertError, isConverter } from '../src/convert.js';
import { definePipes } from '../src/define.js';
import { IoError } from '../src/errors.js';
import { from } from '../src/flow.js';
import { Hasher, canonical } from '../src/anon/keyed.js';
import { KnownValues } from '../src/anon/known.js';
import { createKey, fingerprint, importKey, keyEnvName, keysDir, listKeys, readKey, removeKey } from '../src/anon/keys.js';
import type { AnonRule, RuleContext } from '../src/anon/rules.js';
import { capture, ctx, freshAdapters } from './helpers.js';

// A throwaway pf home and a key of known bytes: nothing here touches the real ~/.pf.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-anon-test-'));
process.env.PF_HOME = path.join(work, 'home');
process.env.NO_COLOR = '1';
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
process.env[keyEnvName('t')] = KEY_A;
process.env[keyEnvName('other')] = KEY_B;

/** Apply one rule to a value, with the key `t` (or `other`). */
function apply(rule: AnonRule, value: unknown, row: Row = {}, key = KEY_A): unknown {
  const h = new Hasher(Buffer.from(key, 'hex'));
  const c: RuleContext = { table: 't', column: 'c', row, known: new KnownValues(), hash: (n, v) => h.digest(n, v), stream: (n, v, b) => h.stream(n, v, b) };
  return rule.apply(value, c);
}

const problem = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new assert.AssertionError({ message: 'expected an error' });
};

test('keys: created with modes 0700 / 0600, never replaced, shown only as a fingerprint', () => {
  const fp = createKey('made');
  assert.match(fp, /^[0-9a-f]{8}$/);
  const file = path.join(keysDir(), 'made.key');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(keysDir()).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(keysDir())).mode & 0o777, 0o700);
  const bytes = readKey('made');
  assert.equal(bytes.length, 32);
  assert.equal(fingerprint(bytes), fp);
  assert.equal(fs.readdirSync(keysDir()).filter((f) => f.endsWith('.tmp')).length, 0);

  const again = problem(() => createKey('made'));
  assert.ok(again instanceof IoError);
  assert.match(again.message, /already exists/);
  assert.equal(readKey('made').toString('hex'), bytes.toString('hex'));

  assert.deepEqual(listKeys().find((k) => k.name === 'made'), { name: 'made', fingerprint: fp, source: 'file' });
  assert.equal(JSON.stringify(listKeys()).includes(bytes.toString('hex')), false);
  assert.equal(removeKey('made'), true);
  assert.equal(removeKey('made'), false);
});

test('keys: import validates, the environment overrides, a missing key says how to make it', () => {
  assert.throws(() => importKey('short', 'abcd'), /at least 32 bytes/);
  assert.throws(() => importKey('nothex', 'zz'.repeat(40)), /hexadecimal/);
  assert.throws(() => createKey('Bad Name'), /not a key name/);
  assert.throws(() => createKey('../x'), /not a key name/);
  const fp = importKey('imp', ` ${'0f'.repeat(32)}\n`);
  assert.equal(fp, fingerprint(Buffer.from('0f'.repeat(32), 'hex')));
  assert.equal(fs.statSync(path.join(keysDir(), 'imp.key')).mode & 0o777, 0o600);

  process.env[keyEnvName('imp')] = KEY_B;
  assert.equal(readKey('imp').toString('hex'), KEY_B);
  assert.equal(listKeys().find((k) => k.name === 'imp')!.source, 'env');
  delete process.env[keyEnvName('imp')];

  const e = problem(() => readKey('nokey'));
  assert.ok(e instanceof IoError);
  assert.equal((e as IoError).hint, 'pf io key create nokey');
  assert.match(e.message, /PF_ANON_KEY_NOKEY/);
  assert.equal(keyEnvName('acme-prod'), 'PF_ANON_KEY_ACME_PROD');
});

test('pf io key: create, list, import, remove, with the key never printed', async () => {
  const { ioCommand } = await import('../src/index.js');
  const run = (...args: string[]) => capture(() => ioCommand.run(ctx(), ['key', ...args]));

  const made = await run('create', 'cli');
  assert.equal(made.code, 0, made.stderr);
  assert.match(made.stderr, /created the key "cli".*fingerprint [0-9a-f]{8}/);
  const secret = readKey('cli').toString('hex');
  assert.equal((made.stdout + made.stderr).includes(secret), false);

  assert.equal((await run('create', 'cli')).code, 1);
  const list = await run('list', '--json');
  assert.equal(list.code, 0);
  assert.ok(JSON.parse(list.stdout).some((k: { name: string }) => k.name === 'cli'));
  assert.equal(list.stdout.includes(secret), false);

  assert.equal((await run('remove', 'cli')).code, 1); // no terminal: it does not ask, it declines
  assert.ok(fs.existsSync(path.join(keysDir(), 'cli.key')));
  assert.equal((await run('remove', 'cli', '--yes')).code, 0);
  assert.equal((await run('remove', 'cli', '--yes')).code, 1);

  assert.equal((await run('create')).code, 2);
  assert.equal((await run('bogus')).code, 2);
  assert.equal((await run('import')).code, 2);
});

test('the keyed hash: stable, keyed, namespaced, and values are written down canonically', () => {
  const a = new Hasher(Buffer.from(KEY_A, 'hex'));
  const b = new Hasher(Buffer.from(KEY_B, 'hex'));
  assert.deepEqual(a.digest('email', 'x'), a.digest('email', 'x'));
  assert.notDeepEqual(a.digest('email', 'x'), b.digest('email', 'x'));
  assert.notDeepEqual(a.digest('email', 'x'), a.digest('phone', 'x'));
  assert.notDeepEqual(a.digest('ab', 'c'), a.digest('a', 'bc'));
  assert.equal(a.stream('n', 'x', 100).length, 100);
  assert.deepEqual(a.stream('n', 'x', 100), a.stream('n', 'x', 100));
  assert.equal(canonical(5), '5');
  assert.equal(canonical(5n), '5');
  assert.equal(canonical(new Date(Date.UTC(2026, 0, 2))), '2026-01-02T00:00:00.000Z');
  assert.equal(canonical({ a: 1 }), '{"a":1}');
});

test('keep, null, const, redact and hash', () => {
  assert.equal(apply(anon.keep(), 'x'), 'x');
  assert.equal(apply(anon.null(), 'x'), null);
  assert.equal(apply(anon.const(0), 'x'), 0);
  assert.equal(apply(anon.redact(), 'x'), '***');
  assert.equal(apply(anon.redact('[gone]'), 'x'), '[gone]');
  const h = apply(anon.hash(), 'secret') as string;
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(h, apply(anon.hash(), 'secret'));
  assert.notEqual(h, apply(anon.hash(), 'secret', {}, KEY_B));
  assert.notEqual(h, apply(anon.hash({ as: 'other' }), 'secret'));
  assert.equal((apply(anon.hash({ length: 6 }), 'secret') as string).length, 6);
  assert.throws(() => anon.hash({ length: 0 }), /1 to 64/);
});

test('the fakes look the part, are stable, keyed and never contain the input', () => {
  const email = apply(anon.email(), 'Ada.Lovelace@Real.com') as string;
  assert.match(email, /^[a-z]+\.[a-z]+\.[0-9a-f]{8}@example\.invalid$/);
  assert.equal(email, apply(anon.email(), '  ada.lovelace@real.com '));
  assert.notEqual(email, apply(anon.email(), 'ada.lovelace@real.com', {}, KEY_B));
  assert.equal(email.includes('lovelace@real'), false);
  assert.notEqual(email, apply(anon.email({ as: 'customer' }), 'ada.lovelace@real.com'));

  assert.match(apply(anon.name(), 'Ada Lovelace') as string, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
  assert.match(apply(anon.firstName(), 'Ada') as string, /^[A-Z][a-z]+$/);
  assert.match(apply(anon.lastName(), 'Lovelace') as string, /^[A-Z][a-z]+$/);
  assert.match(apply(anon.username(), 'ada') as string, /^[a-z]+_[a-z]+_[0-9a-f]{8}$/);
  assert.match(apply(anon.phone(), '+49 30 1234567') as string, /^\+1-[2-9]\d\d-555-01\d\d$/);
  assert.match(apply(anon.street(), '1 Real Road') as string, /^\d+ [A-Z][a-z]+ [A-Z][a-z]+$/);
  assert.equal(typeof apply(anon.city(), 'Berlin'), 'string');
  assert.match(apply(anon.ip(), '8.8.8.8') as string, /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
  assert.match(apply(anon.ip(), '2a00:1450::1') as string, /^2001:db8::[0-9a-f]+:[0-9a-f]+$/);
  assert.match(apply(anon.uuid(), 'x') as string, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(apply(anon.uuid(), 'x'), apply(anon.uuid(), 'x'));
});

test('emails and usernames stay unique over many inputs', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 5000; i++) seen.add(apply(anon.email(), `user${i}@example.com`) as string);
  assert.equal(seen.size, 5000);
  const names = new Set<string>();
  for (let i = 0; i < 5000; i++) names.add(apply(anon.username(), `user${i}`) as string);
  assert.equal(names.size, 5000);
});

test('text keeps the length and shape', () => {
  const out = apply(anon.text(), 'Hello, World 42!') as string;
  assert.equal(out.length, 16);
  assert.match(out, /^[A-Z][a-z]{4}, [A-Z][a-z]{4} \d{2}!$/);
  assert.equal(out, apply(anon.text(), 'Hello, World 42!'));
  assert.notEqual(out, 'Hello, World 42!');
  const long = apply(anon.text(), 'x'.repeat(500)) as string;
  assert.equal(long.length, 500);
  assert.match(apply(anon.text(), 'Übung') as string, /^[a-z]{5}$/);
});

test('mask and truncate', () => {
  assert.equal(apply(anon.mask({ keepEnd: 4 }), 'DE89370400440532013000'), '******************3000');
  assert.equal(apply(anon.mask({ keepStart: 2, keepEnd: 2, char: '#' }), 'abcdefgh'), 'ab####gh');
  assert.equal(apply(anon.mask({ keepEnd: 4 }), '123'), '***');
  assert.equal(apply(anon.mask(), 'abc'), '***');
  assert.equal(apply(anon.mask({ keepEnd: 1 }), 12345), '****5');
  assert.equal(apply(anon.truncate(3), '10115'), '101');
  assert.equal(apply(anon.truncate(3), 'ab'), 'ab');
  assert.equal(apply(anon.truncate(0), 'ab'), '');
  assert.throws(() => anon.mask({ char: '**' }), /one character/);
  assert.throws(() => anon.mask({ keepEnd: -1 }), /whole number/);
});

test('dates keep their kind: a Date stays a Date, ISO text stays text, a plain day stays a plain day', () => {
  assert.equal(apply(anon.date.year(), '1987-06-14'), '1987-01-01');
  assert.equal(apply(anon.date.month(), '1987-06-14'), '1987-06-01');
  assert.equal(apply(anon.date.year(), '1987-06-14T10:20:30Z'), '1987-01-01T00:00:00.000Z');
  assert.deepEqual(apply(anon.date.year(), new Date(Date.UTC(1987, 5, 14, 10))), new Date(Date.UTC(1987, 0, 1)));
  assert.deepEqual(apply(anon.date.month(), new Date(Date.UTC(1987, 5, 14, 10))), new Date(Date.UTC(1987, 5, 1)));

  const shifted = apply(anon.date.shift({ days: 30 }), '2026-03-15') as string;
  assert.match(shifted, /^\d{4}-\d{2}-\d{2}$/);
  const moved = Math.abs((Date.parse(shifted) - Date.parse('2026-03-15')) / 86_400_000);
  assert.ok(moved <= 30);
  assert.equal(shifted, apply(anon.date.shift({ days: 30 }), '2026-03-15'));
  const d = apply(anon.date.shift({ days: 10 }), new Date(Date.UTC(2026, 2, 15, 13, 45))) as Date;
  assert.ok(d instanceof Date);
  assert.equal(d.getUTCHours(), 13);
  assert.equal(d.getUTCMinutes(), 45);

  const bad = problem(() => apply(anon.date.year(), 'not a date secret-123'));
  assert.match(bad.message, /not an ISO date/);
  assert.equal(bad.message.includes('secret-123'), false);
  assert.match(problem(() => apply(anon.date.year(), 5)).message, /number is not a date/);
});

test('date.shift by another column moves every date of one person the same amount', () => {
  const rule = anon.date.shift({ days: 100, by: 'user_id' });
  const a1 = apply(rule, '2026-01-10', { user_id: 7 }) as string;
  const a2 = apply(rule, '2026-02-20', { user_id: 7 }) as string;
  const b1 = apply(rule, '2026-01-10', { user_id: 8 }) as string;
  const delta = (x: string, y: string) => Date.parse(x) - Date.parse(y);
  assert.equal(delta(a2, a1), delta('2026-02-20', '2026-01-10'));
  assert.notEqual(a1, b1);
  assert.deepEqual(rule.needs, ['user_id']);
  assert.throws(() => anon.date.shift({ days: 0 }), /at least 1/);
});

test('number.round keeps the type', () => {
  assert.equal(apply(anon.number.round(10), 34), 30);
  assert.equal(apply(anon.number.round(10), 35), 40);
  assert.equal(apply(anon.number.round(0.5), 1.3), 1.5);
  assert.equal(apply(anon.number.round(100), 1249n), 1200n);
  assert.equal(apply(anon.number.round(100), -1250n), -1300n);
  assert.equal(apply(anon.number.round(10), '34.4'), '30');
  assert.match(problem(() => apply(anon.number.round(10), true)).message, /not a number/);
  assert.throws(() => anon.number.round(0), /above 0/);
});

test('custom rules get keyed helpers; every rule is checked when defined', () => {
  const rule = anon.custom((v, h) => `${String(v).length}:${h.hash('x', v).length}:${h.column}`);
  assert.equal(apply(rule, 'abc'), '3:32:c');
  assert.throws(() => anon.custom(5 as never), /needs a function/);
  assert.throws(() => anon.email({ as: '' }), /non-empty/);
});

test('a policy is validated when it is defined', () => {
  const ok = { id: anon.keep() };
  assert.throws(() => anonymization({ key: 'Bad Key', tables: { t: ok } }), /not a key name/);
  assert.throws(() => anonymization({ key: 't', tables: {} }), /copies no table/);
  assert.throws(() => anonymization({ key: 't', tables: { s: anon.skip() } }), /copies no table/);
  assert.throws(() => anonymization({ key: 't', tables: { t: {} } }), /has no columns/);
  assert.throws(() => anonymization({ key: 't', tables: { t: { id: 'keep' as never } } }), /must come from anon/);
  assert.throws(() => anonymization({ key: 't', tables: { 'a,b': ok } }), /usable table name/);
  assert.throws(() => anonymization({ key: 't', tables: { t: { d: anon.date.shift({ days: 5, by: 'nope' }) } } }), /reads column "nope"/);
  assert.throws(() => anonymization({ key: 't', tables: { t: ok } }).table('x'), /no table "x"/);
  assert.throws(() => anonymization({ key: 't', tables: { t: ok, s: anon.skip() } }).table('s'), /skipped by the policy/);
  const p = anonymization({ key: 't', tables: { t: ok, s: anon.skip() } });
  assert.deepEqual([p.tables, p.skipped, p.columns('t')], [['t'], ['s'], ['id']]);
});

const policy = () =>
  anonymization({
    key: 't',
    tables: {
      users: { id: anon.keep(), email: anon.email(), name: anon.name(), born: anon.date.year(), notes: anon.null(), zip: anon.truncate(3) },
      orders: { id: anon.keep(), user_id: anon.keep(), customer_email: anon.email(), placed_at: anon.date.shift({ days: 30, by: 'user_id' }), total: anon.keep() },
      sessions: anon.skip(),
    },
  });

const userRow = { id: 1, email: 'Ada@Real.com', name: 'Ada Lovelace', born: '1815-12-10', notes: 'call her', zip: '10115' };

test('a table converter applies every rule, keeps null, and is a converter', () => {
  const users = policy().table('users');
  assert.ok(isConverter(users));
  assert.deepEqual([...users.fields], ['id', 'email', 'name', 'born', 'notes', 'zip']);
  const out = users(userRow);
  assert.equal(out.id, 1);
  assert.match(String(out.email), /@example\.invalid$/);
  assert.notEqual(out.name, 'Ada Lovelace');
  assert.equal(out.born, '1815-01-01');
  assert.equal(out.notes, null);
  assert.equal(out.zip, '101');
  assert.deepEqual(users({ ...userRow, email: null, born: null, zip: null }), { id: 1, email: null, name: out.name, born: null, notes: null, zip: null });
  assert.equal(JSON.stringify(out).includes('Lovelace'), false);
  assert.throws(() => users.extend({}), /cannot be extended/);
});

test('the same email maps to the same fake in every table, and a different key gives different fakes', () => {
  const p = policy();
  const u = p.table('users')(userRow).email;
  const o = p.table('orders')({ id: 9, user_id: 1, customer_email: ' ada@real.COM ', placed_at: '2026-01-01', total: 5 }).customer_email;
  assert.equal(u, o);
  const other = anonymization({ key: 'other', tables: { users: { email: anon.email() } } }).table('users')({ email: 'ada@real.com' }).email;
  assert.notEqual(other, u);
});

test('dates of one user move together across orders', () => {
  const orders = policy().table('orders');
  const a = orders({ id: 1, user_id: 5, customer_email: 'x', placed_at: '2026-01-10', total: 1 }).placed_at as string;
  const b = orders({ id: 2, user_id: 5, customer_email: 'x', placed_at: '2026-03-10', total: 1 }).placed_at as string;
  assert.equal(Date.parse(b) - Date.parse(a), Date.parse('2026-03-10') - Date.parse('2026-01-10'));
});

test('a column with no rule stops the pipe, listing every one, with the row and no values', () => {
  const users = policy().table('users');
  const e = problem(() => users({ ...userRow, ssn: '123-45-6789', phone: '555' }, 4));
  assert.ok(e instanceof ConvertError);
  assert.equal(e.message, 'table users: row 5: columns ssn, phone have no anonymization rule (add anon.keep() for a column that is not personal, anon.null() to drop it)');
  assert.equal((e as ConvertError).row, 5);
  assert.equal(e.message.includes('123-45'), false);
  assert.match(problem(() => users({ ...userRow, ssn: 'x' })).message, /^table users: column ssn has no anonymization rule/);
  // a refused column set is refused every time, not only the first
  assert.throws(() => users({ ...userRow, ssn: 'x' }), /no anonymization rule/);
});

test('a rule for a column that is not in the data is an error too (a typo or a changed schema)', () => {
  const { zip: _zip, ...fewer } = userRow;
  const e = problem(() => policy().table('users')(fewer, 0));
  assert.equal(e.message, 'table users: row 1: the policy has a rule for a column that is not in the data: zip (a typo, or the schema changed)');
});

test('a rule that cannot take its value names the table, row and field but not the value', () => {
  const e = problem(() => policy().table('users')({ ...userRow, born: 'secret-birthday' }, 2));
  assert.ok(e instanceof ConvertError);
  assert.equal(e.message, 'table users: row 3, field "born": the value is not an ISO date');
  assert.equal(e.message.includes('secret'), false);
});

test('a missing key is reported with its hint, before any field is touched', () => {
  const p = anonymization({ key: 'unmade', tables: { t: { id: anon.keep() } } });
  const e = problem(() => p.table('t')({ id: 1 }));
  assert.ok(e instanceof IoError && !(e instanceof ConvertError));
  assert.equal((e as IoError).hint, 'pf io key create unmade');
});

function pipePackage(data: Record<string, Row[]>, out: Record<string, Row[]>, options: { same?: boolean } = {}) {
  const p = policy();
  const plugin = definePipes({
    name: 'acme-anon',
    summary: 'Test',
    pipes: {
      copy: p.pipe({
        summary: 'Copy anonymized',
        params: { label: { default: 'x' } },
        from: (table) => memorySource(data[table]!),
        to: (table) => memorySink((out[table] ??= [])),
      }),
      same: p.pipe({
        summary: 'Wrong on purpose',
        from: (table) => ioRef('db', { connection: 'prod', table }),
        to: (table) => ioRef('db', { connection: options.same ? 'prod' : 'staging', table }),
        allowSameConnection: false,
      }),
    },
  });
  const run = (...args: string[]) => capture(() => plugin.commands[0]!.run(ctx(), args));
  return { run, plugin };
}

const data = (): Record<string, Row[]> => ({
  users: [userRow, { ...userRow, id: 2, email: 'bob@real.com', name: 'Bob' }],
  orders: [{ id: 10, user_id: 1, customer_email: 'ada@real.com', placed_at: '2026-01-10', total: 5 }],
  sessions: [{ token: 'must never be copied' }],
});

test('policy.pipe copies every table in order, anonymized, and skips the skipped one', async () => {
  freshAdapters();
  const out: Record<string, Row[]> = {};
  const { run } = pipePackage(data(), out);
  const r = await run('copy', '--yes');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(Object.keys(out), ['users', 'orders']);
  assert.equal(out.users!.length, 2);
  assert.equal(out.orders!.length, 1);
  assert.equal(out.users![0]!.email, out.orders![0]!.customer_email);
  assert.match(r.stderr, /users: 2 rows/);
  assert.match(r.stderr, /orders: 1 rows/);
  assert.equal(JSON.stringify(out).includes('real.com'), false);
  assert.equal(JSON.stringify(out).includes('must never'), false);
  assert.match(r.stderr, /users/);
});

test('policy.pipe --tables copies only those, and refuses unknown or skipped ones', async () => {
  freshAdapters();
  const out: Record<string, Row[]> = {};
  const { run } = pipePackage(data(), out);
  assert.equal((await run('copy', '--tables', 'orders', '--yes')).code, 0);
  assert.deepEqual(Object.keys(out), ['orders']);
  const unknown = await run('copy', '--tables', 'nope', '--yes');
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown table nope. Have: users, orders/);
  const skipped = await run('copy', '--tables', 'sessions', '--yes');
  assert.equal(skipped.code, 1);
  assert.match(skipped.stderr, /sessions is skipped by the policy/);
});

test('policy.pipe: a column with no rule fails the pipe and writes nothing', async () => {
  freshAdapters();
  const bad = data();
  bad.orders = [{ ...bad.orders![0]!, coupon: 'SAVE10' }];
  const out: Record<string, Row[]> = {};
  const { run } = pipePackage(bad, out);
  const r = await run('copy', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /table orders: row 1: column coupon has no anonymization rule/);
  assert.deepEqual(out.users ?? [], []); // the memory output adds nothing for a failed pipe
  assert.deepEqual(out.orders ?? [], []);
});

test('policy.pipe --dry-run writes nothing, and a missing key stops it before anything is read', async () => {
  freshAdapters();
  const out: Record<string, Row[]> = {};
  const { run } = pipePackage(data(), out);
  const dry = await run('copy', '--dry-run');
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stderr, /would write/); // (the memory adapter is a test double and keeps its rows even so; real adapters write nothing)

  const p = anonymization({ key: 'gone', tables: { users: { id: anon.keep() } } });
  const plugin = definePipes({
    name: 'nokey',
    summary: 't',
    pipes: { copy: p.pipe({ summary: 'c', from: () => memorySource([{ id: 1 }]), to: () => memorySink([]) }) },
  });
  const r = await capture(() => plugin.commands[0]!.run(ctx(), ['copy', '--yes']));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no anonymization key "gone"/);
  assert.match(r.stderr, /pf io key create gone/);
});

test('policy.pipe refuses an output that is its own input', async () => {
  freshAdapters();
  const { run } = pipePackage(data(), {}, { same: true });
  const r = await run('same', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /read from and written to the connection "prod": that overwrites the real data with fakes/);

  const files = anonymization({ key: 't', tables: { users: { id: anon.keep() } } }).pipe({
    summary: 'f',
    from: () => ioRef('csv', { path: '/tmp/x.csv' }),
    to: () => ioRef('json', { path: '/tmp/x.csv' }),
  });
  assert.throws(() => (files.inputs as (p: object) => unknown)({}), /the file \/tmp\/x\.csv/);
  const allowed = anonymization({ key: 't', tables: { users: { id: anon.keep() } } }).pipe({
    summary: 'f',
    from: () => ioRef('db', { connection: 'c' }),
    to: () => ioRef('db', { connection: 'c' }),
    allowSameConnection: true,
  });
  assert.doesNotThrow(() => (allowed.inputs as (p: object) => unknown)({}));
});

test('a policy pipe reserves the tables flag and lists it', () => {
  const p = anonymization({ key: 't', tables: { users: { id: anon.keep() } } });
  assert.throws(() => p.pipe({ summary: 's', params: { tables: {} }, from: () => memorySource([]), to: () => memorySink([]) }), /adds the "tables" flag/);
  const def = p.pipe({ summary: 's', params: { dir: { required: true } }, from: () => memorySource([]), to: () => memorySink([]) });
  assert.deepEqual(Object.keys(def.params!), ['dir', 'tables']);
});

test('custom pipes can use a table converter in a chain', async () => {
  const out = await from([userRow]).convert(policy().table('users')).collect();
  assert.equal(out.length, 1);
  assert.equal(out[0]!.zip, '101');
});

// ---- types (checked by `pnpm typecheck`) ----

test('the rule builders are typed', () => {
  const rule: AnonRule = anon.email({ as: 'customer' });
  const neverRuns = () => {
    // @ts-expect-error a plain string is not a rule
    anonymization({ key: 't', tables: { users: { id: 'keep' } } });
    // @ts-expect-error mask takes options, not a number
    anon.mask(4);
  };
  void neverRuns;
  assert.equal(rule.kind, 'email');
});
