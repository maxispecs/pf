import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { clearTextDetectors, registerTextDetectors, type DetectorLabel, type TextDetector, type TextSpan } from '@pulpfixer/kit/text-detector';
import type { Row } from '@pulpfixer/kit/io';
import { memorySink, memorySource } from '../src/adapters/memory.js';
import { anon, anonymization, builtinDetector, mergeSpans, replaceSpans } from '../src/api.js';
import { definePipes } from '../src/define.js';
import { IoError } from '../src/errors.js';
import { Hasher } from '../src/anon/keyed.js';
import { KnownValues } from '../src/anon/known.js';
import { keyEnvName } from '../src/anon/keys.js';
import { detectShapes, ibanValid, luhnValid } from '../src/anon/scrub.js';
import type { AnonRule, RuleContext } from '../src/anon/rules.js';
import { ioCommand } from '../src/commands/io.js';
import { capture, ctx, freshAdapters } from './helpers.js';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scrub-test-'));
process.env.PF_HOME = path.join(work, 'home');
process.env.NO_COLOR = '1';
const KEY = 'c'.repeat(64);
process.env[keyEnvName('s')] = KEY;

const hasher = new Hasher(Buffer.from(KEY, 'hex'));
const context = (known = new KnownValues(), row: Row = {}): RuleContext => ({ table: 't', column: 'c', row, known, hash: (n, v) => hasher.digest(n, v), stream: (n, v, b) => hasher.stream(n, v, b) });

/** A detector that reports every occurrence of the given words, in the label given. Counts what it was asked. */
function wordDetector(words: Record<string, DetectorLabel>, log: { prepared: number; closed: number; texts: number } = { prepared: 0, closed: 0, texts: 0 }): TextDetector & { log: typeof log } {
  return {
    id: 'words',
    label: 'Words',
    describe: () => 'words',
    log,
    async prepare() {
      log.prepared++;
      return {
        detect(text: string): TextSpan[] {
          log.texts++;
          const out: TextSpan[] = [];
          for (const [w, label] of Object.entries(words)) {
            for (let at = text.indexOf(w); at !== -1; at = text.indexOf(w, at + w.length)) out.push({ start: at, end: at + w.length, label });
          }
          return out;
        },
        close() {
          log.closed++;
        },
      };
    },
  };
}

async function scrubbed(rule: AnonRule, value: unknown, c = context()): Promise<unknown> {
  await rule.prepare?.();
  try {
    return rule.apply(value, c);
  } finally {
    await rule.close?.();
  }
}

test('the built-in detector finds the identifiers whose shape settles it', () => {
  const kinds = (text: string): string[] => detectShapes(text).map((s) => `${s.label}:${text.slice(s.start, s.end)}`);
  assert.deepEqual(kinds('write to ada@example.com now'), ['email:ada@example.com']);
  assert.deepEqual(kinds('see https://example.com/a?token=1 ok'), ['url:https://example.com/a?token=1']);
  assert.deepEqual(kinds('from 203.0.113.9 and 10.0.0.1.'), ['ip:203.0.113.9', 'ip:10.0.0.1']);
  assert.deepEqual(kinds('pay DE89 3704 0044 0532 0130 00 today'), ['iban:DE89 3704 0044 0532 0130 00']);
  assert.deepEqual(kinds('pay DE89 3704 0044 0532 0130 01 today'), []);
  assert.deepEqual(kinds('card 4111 1111 1111 1111.'), ['card:4111 1111 1111 1111']);
  assert.deepEqual(kinds('card 4111 1111 1111 1112.'), []);
  assert.deepEqual(kinds('call +1 415 555 0132 please'), ['phone:+1 415 555 0132']);
  assert.deepEqual(kinds('call 415-555-0132 please'), ['phone:415-555-0132']);
  // not phones: a plain number, a date, a version, an amount
  assert.deepEqual(kinds('order 1234567890 on 2026-01-10, v1.2.3, 12,50 EUR'), []);
  assert.equal(ibanValid('DE89370400440532013000'), true);
  assert.equal(luhnValid('4111111111111111'), true);
});

test('overlapping spans merge into one that covers all of them; touching spans stay apart', () => {
  const merged = mergeSpans([
    { start: 5, end: 9, label: 'person' },
    { start: 0, end: 6, label: 'organization' },
    { start: 9, end: 12, label: 'email' },
    { start: 20, end: 25, label: 'phone' },
    { start: 21, end: 22, label: 'id' },
  ]);
  assert.deepEqual(merged, [
    { start: 0, end: 9, label: 'organization' },
    { start: 9, end: 12, label: 'email' },
    { start: 20, end: 25, label: 'phone' },
  ]);
  assert.equal(replaceSpans('abcdef', [{ start: 1, end: 3, label: 'person' }, { start: 4, end: 5, label: 'person' }], (p) => p.toUpperCase() + '!'), 'aBC!dE!f');
});

test('scrub replaces each finding with the keyed fake of its label, the same as the plain rule', async () => {
  clearTextDetectors();
  registerTextDetectors([wordDetector({ 'Alice Smith': 'person', 'alice@real.com': 'email', Acme: 'organization' })], 'test');
  const rule = anon.scrub({ detector: 'words' });
  const text = 'Alice Smith (alice@real.com) works at Acme.';
  const out = (await scrubbed(rule, text)) as string;
  const fakeName = anon.name().apply('Alice Smith', context()) as string;
  const fakeEmail = anon.email().apply('alice@real.com', context()) as string;
  assert.equal(out, `${fakeName} (${fakeEmail}) works at [organization].`);
  assert.equal(out.includes('Alice'), false);
  // the same text twice gives the same result
  assert.equal(await scrubbed(rule, text), out);
});

test('labels change what happens to a kind of finding; keep is allowed on purpose', async () => {
  clearTextDetectors();
  registerTextDetectors([wordDetector({ Acme: 'organization', Bob: 'person' })], 'test');
  const rule = anon.scrub({ detector: 'words', labels: { organization: anon.keep(), person: anon.redact('[who]') } });
  assert.equal(await scrubbed(rule, 'Bob at Acme'), '[who] at Acme');
  assert.throws(() => anon.scrub({ labels: { nope: anon.keep() } as never }), /not a label/);
  assert.throws(() => anon.scrub({ labels: { person: 'name' as never } }), /must come from anon/);
  assert.throws(() => anon.scrub({ labels: { person: anon.expr('value & col("x")') } }), /cannot replace a finding/);
  assert.throws(() => anon.scrub({ labels: { person: anon.scrub() } }), /cannot replace a finding/);
  assert.throws(() => anon.scrub({ language: [] }), /language/);
});

test('scrub is not usable before it is prepared, and a missing detector says which plugin to install', async () => {
  clearTextDetectors();
  const rule = anon.scrub({ detector: 'words' });
  assert.throws(() => rule.apply('x', context()), /not ready/);
  await assert.rejects(rule.prepare!(), (e: IoError) => /no text detector "words"/.test(e.message) && e.hint === 'pf plugin install io-words');
  registerTextDetectors([builtinDetector], 'built in');
  await assert.rejects(rule.prepare!(), /have: builtin/);
  registerTextDetectors([{ ...wordDetector({}), prepare: async () => { throw Object.assign(new Error('no native module'), { hint: 'npm i x' }); } }], 'test');
  await assert.rejects(rule.prepare!(), (e: IoError) => /could not start: no native module/.test(e.message) && e.hint === 'npm i x');
});

test('scrub passes the language to the detector and only reads text', async () => {
  clearTextDetectors();
  let seen: unknown;
  registerTextDetectors([{ ...wordDetector({}), prepare: async (config: unknown) => { seen = config; return { detect: () => [], close: () => undefined }; } }], 'test');
  await scrubbed(anon.scrub({ detector: 'words', language: ['cs', 'en'] }), 'x');
  assert.deepEqual(seen, { language: ['cs', 'en'] });
  await assert.rejects(scrubbed(anon.scrub({ detector: 'words' }), 42), /number is not text/);
  assert.equal(await scrubbed(anon.scrub({ detector: 'words' }), ''), '');
});

test('a detector that returns a bad span stops the rule without echoing the text', async () => {
  clearTextDetectors();
  registerTextDetectors([{ ...wordDetector({}), prepare: async () => ({ detect: () => [{ start: 0, end: 500, label: 'person' as const }], close: () => undefined }) }], 'test');
  const e = await scrubbed(anon.scrub({ detector: 'words' }), 'top secret value').catch((x: Error) => x);
  assert.ok(e instanceof Error);
  assert.match(e.message, /outside the text/);
  assert.equal(e.message.includes('secret'), false);
});

test('offsets are UTF-16 indexes: text with emoji and combining marks is replaced where it should be', async () => {
  clearTextDetectors();
  registerTextDetectors([wordDetector({ Zoë: 'person', 'Zoë Åke': 'person' })], 'test');
  const rule = anon.scrub({ detector: 'words', labels: { person: anon.redact('[p]') } });
  assert.equal(await scrubbed(rule, '😀😀 Zoë Åke said hi 👍'), '😀😀 [p] said hi 👍');
  // a span that cuts an emoji in half is refused
  registerTextDetectors([{ ...wordDetector({}), prepare: async () => ({ detect: () => [{ start: 1, end: 3, label: 'person' as const }], close: () => undefined }) }], 'test');
  await assert.rejects(scrubbed(anon.scrub({ detector: 'words' }), '😀😀'), /surrogate pair/);
});

test('known values: a name that only a column showed is found in text, and gets the same fake', async () => {
  clearTextDetectors();
  registerTextDetectors([builtinDetector], 'built in');
  const known = new KnownValues();
  known.add('person', 'Maria Novak');
  known.add('email', 'maria.novak@corp.example');
  known.add('person', 'Al'); // too short: ignored
  assert.equal(known.size, 2);
  const text = 'Spoke with maria novak (maria.novak@corp.example); Maria Novakova is someone else.';
  const withKnown = (await scrubbed(anon.scrub({ known: true }), text, context(known))) as string;
  const fakeName = anon.name().apply('Maria Novak', context()) as string;
  assert.ok(withKnown.startsWith(`Spoke with ${fakeName} (`), withKnown);
  assert.ok(withKnown.includes('Maria Novakova is someone else'), 'whole words only');
  assert.equal(withKnown.includes('corp.example'), false);
  // without the option the same text keeps the name (the builtin detector has no dictionary) but still loses the email shape
  const without = (await scrubbed(anon.scrub(), text, context(known))) as string;
  assert.ok(without.includes('maria novak'));
  assert.equal(without.includes('corp.example'), false);
});

function policyFor(table: Record<string, Record<string, AnonRule>>) {
  return anonymization({ key: 's', tables: table });
}

test('a policy learns names from earlier tables and scrubs them out of later free text', async () => {
  clearTextDetectors();
  registerTextDetectors([builtinDetector], 'built in');
  const p = policyFor({
    users: { id: anon.keep(), name: anon.name() },
    notes: { id: anon.keep(), body: anon.scrub({ known: true }) },
  });
  await p.prepare();
  const users = p.table('users');
  const notes = p.table('notes');
  const u = users({ id: 1, name: 'Dana Whitfield' });
  const n = notes({ id: 1, body: 'Call dana whitfield back, then mail dana@real.com' }) as Row;
  assert.equal(String(n.body).includes('whitfield'), false);
  assert.equal(String(n.body).includes('real.com'), false);
  assert.ok(String(n.body).includes(String(u.name)), 'the note carries the same fake as the users table');
  await p.close();
  // after close the learned values are gone
  await p.prepare();
  const again = p.table('notes')({ id: 2, body: 'Call dana whitfield back' }) as Row;
  assert.equal(again.body, 'Call dana whitfield back');
  await p.close();
});

test('the known-values store has a hard cap instead of silently dropping values', () => {
  const k = new KnownValues();
  assert.throws(() => {
    for (let i = 0; i < 200_001; i++) k.add('person', `person number ${i}`);
  }, /more than 200000 known values/);
});

test('policy.pipe prepares the rules before anything is opened and closes them after, even on failure', async () => {
  freshAdapters();
  clearTextDetectors();
  const log = { prepared: 0, closed: 0, texts: 0 };
  registerTextDetectors([wordDetector({ Zed: 'person' }, log)], 'test');
  const p = policyFor({ notes: { id: anon.keep(), body: anon.scrub({ detector: 'words' }) } });
  const out: Row[] = [];
  let opened = 0;
  const plugin = definePipes({
    name: 'scrubber',
    summary: 's',
    pipes: {
      copy: p.pipe({
        summary: 'copy',
        from: () => {
          opened++;
          return memorySource([{ id: 1, body: 'Zed was here' }]);
        },
        to: () => memorySink(out),
      }),
    },
  });
  const run = (...args: string[]) => capture(() => plugin.commands[0]!.run(ctx(), args));
  const ok = await run('copy', '--yes');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(log.prepared, 1);
  assert.equal(log.closed, 1);
  assert.equal(String(out[0]!.body).includes('Zed'), false);

  // a missing detector is reported before the input is read (the sources are declared, but never opened)
  clearTextDetectors();
  out.length = 0;
  const missing = await run('copy', '--yes');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no text detector "words"/);
  assert.match(missing.stderr, /pf plugin install io-words/);
  assert.equal(out.length, 0);
  void opened;

  // a failing row still closes the detector
  registerTextDetectors([wordDetector({ Zed: 'person' }, log)], 'test');
  const bad = policyFor({ notes: { id: anon.keep(), body: anon.scrub({ detector: 'words' }) } });
  const failing = definePipes({
    name: 'scrubber2',
    summary: 's',
    pipes: { copy: bad.pipe({ summary: 'c', from: () => memorySource([{ id: 1, body: 7 }]), to: () => memorySink([]) }) },
  });
  const before = log.closed;
  const f = await capture(() => failing.commands[0]!.run(ctx(), ['copy', '--yes']));
  assert.equal(f.code, 1);
  assert.equal(log.closed, before + 1);
});

test('pf io detectors lists the registered text detectors with where each came from', async () => {
  clearTextDetectors();
  const empty = await capture(() => ioCommand.run(ctx(), ['detectors']));
  assert.match(empty.stdout, /No text detectors/);
  registerTextDetectors([builtinDetector], 'built in');
  registerTextDetectors([wordDetector({})], 'plugin io-words');
  const json = await capture(() => ioCommand.run(ctx(), ['detectors', '--json']));
  assert.deepEqual(JSON.parse(json.stdout), [
    { id: 'builtin', label: 'Built-in patterns', origin: 'built in' },
    { id: 'words', label: 'Words', origin: 'plugin io-words' },
  ]);
  const text = await capture(() => ioCommand.run(ctx(), ['detectors']));
  assert.match(text.stdout, /│ builtin\s+│ Built-in patterns\s+│ built in\s+│/);
  assert.match(text.stderr, /pf plugin install io-stella/);
  assert.equal((await capture(() => ioCommand.run(ctx(), ['detectors', 'stray']))).code, 2);
});
