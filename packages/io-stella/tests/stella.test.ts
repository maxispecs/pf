import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSpans, validateTextDetector } from '@pulpfixer/kit/text-detector';
import plugin, { checkPlatform, createStellaDetector, languageOf, mapLabel, STELLA_LABELS, type StellaModule } from '../src/index.js';

// The labels of stella's capability manifest (CAPABILITY_MANIFEST.entities, v4.0.0).
const STELLA_ENTITY_LABELS = [
  'person', 'organization', 'phone number', 'address', 'country', 'email address', 'date', 'date of birth', 'bank account number', 'iban',
  'tax identification number', 'identity card number', 'birth number', 'national identification number', 'social security number',
  'registration number', 'case number', 'credit card number', 'passport number', 'crypto', 'monetary amount', 'land parcel', 'misc',
  'ip address', 'mac address', 'url',
];

const OK_PLATFORM = () => ({ platform: 'darwin', arch: 'arm64', node: '22.1.0', glibc: true });

/** A stand-in for `@stll/anonymize/native-node`: reports fixed entities and fails if anything reversible is touched. */
function mockStella(entities: Array<{ start: number; end: number; label: string }>, seen: { options?: unknown; calls: number } = { calls: 0 }): StellaModule {
  return {
    async createPipeline(options) {
      seen.options = options;
      const forbidden = (name: string) => () => {
        throw new Error(`${name} must never be called`);
      };
      return new Proxy(
        {
          redactText() {
            seen.calls++;
            return { resolvedEntities: entities, redaction: { redactedText: 'x [PERSON_1]', redactionMap: { '[PERSON_1]': 'secret' } } };
          },
        },
        {
          get(target, prop) {
            if (typeof prop === 'string' && /session|restore|archive|plaintext/i.test(prop)) return forbidden(prop);
            return (target as Record<string | symbol, unknown>)[prop];
          },
        },
      ) as never;
    },
  };
}

test('the plugin declares a valid text detector and needs api 3', () => {
  assert.equal(plugin.name, 'io-stella');
  assert.equal(plugin.api, 3);
  assert.deepEqual(plugin.commands, []);
  assert.deepEqual(plugin.textDetectors.map((d) => d.id), ['stella']);
  assert.equal(validateTextDetector(plugin.textDetectors[0]), null);
});

test('every label stella can report maps to a pf label, and an unknown one is "other"', () => {
  for (const l of STELLA_ENTITY_LABELS) assert.ok(Object.hasOwn(STELLA_LABELS, l), `${l} is not mapped`);
  assert.equal(mapLabel('person'), 'person');
  assert.equal(mapLabel('email address'), 'email');
  assert.equal(mapLabel('some new label'), 'other');
  assert.equal(mapLabel('constructor'), 'other');
  assert.equal(mapLabel(undefined), 'other');
});

test('languages: a code, a list or all; anything else is refused with the list', () => {
  assert.equal(languageOf(undefined), 'all');
  assert.equal(languageOf({ language: 'cs' }), 'cs');
  assert.deepEqual(languageOf({ language: ['cs', 'en'] }), ['cs', 'en']);
  assert.equal(languageOf({ language: ['all'] }), 'all');
  assert.throws(() => languageOf({ language: 'xx' }), /unknown language "xx"/);
  assert.throws(() => languageOf({ language: [] }), /must not be empty/);
  assert.throws(() => languageOf({ language: ['all', 'en'] }), /cannot be combined/);
});

test('the platform check names what is unsupported', () => {
  assert.equal(checkPlatform({ platform: 'darwin', arch: 'arm64', node: '20.0.0', glibc: true }), null);
  assert.equal(checkPlatform({ platform: 'linux', arch: 'x64', node: '22.0.0', glibc: true }), null);
  assert.match(checkPlatform({ platform: 'linux', arch: 'x64', node: '22.0.0', glibc: false })!, /musl/);
  assert.match(checkPlatform({ platform: 'darwin', arch: 'arm64', node: '18.19.0', glibc: true })!, /Node.js 20/);
  assert.match(checkPlatform({ platform: 'win32', arch: 'arm64', node: '22.0.0', glibc: true })!, /no native build for win32 arm64/);
  assert.match(checkPlatform({ platform: 'freebsd', arch: 'x64', node: '22.0.0', glibc: true })!, /no native build/);
});

test('detect turns stella entities into spans and never touches sessions or maps', async () => {
  const text = '😀 Alice Smith <alice@example.com>';
  const seen = { calls: 0 } as { options?: unknown; calls: number };
  const detector = createStellaDetector({
    platform: OK_PLATFORM,
    load: async () =>
      mockStella(
        [
          { start: 3, end: 14, label: 'person' },
          { start: 16, end: 33, label: 'email address' },
          { start: 0, end: 2, label: 'something new' },
        ],
        seen,
      ),
  });
  const d = await detector.prepare({ language: ['cs', 'en'] });
  assert.deepEqual(seen.options, { language: ['cs', 'en'] });
  const spans = d.detect(text);
  assert.deepEqual(spans, [
    { start: 3, end: 14, label: 'person' },
    { start: 16, end: 33, label: 'email' },
    { start: 0, end: 2, label: 'other' },
  ]);
  // the spans pass pf's own boundary check (UTF-16 offsets, no cut surrogate pair)
  assert.equal(checkSpans(text, spans, 'stella').length, 3);
  assert.equal(text.slice(3, 14), 'Alice Smith');
  assert.equal(JSON.stringify(spans).includes('secret'), false);
  assert.equal(seen.calls, 1);
  await d.close();
});

test('the default language is all, and the description says which', async () => {
  const seen = { calls: 0 } as { options?: unknown; calls: number };
  const detector = createStellaDetector({ platform: OK_PLATFORM, load: async () => mockStella([], seen) });
  assert.equal(detector.describe({}), 'stella anonymize (all)');
  assert.equal(detector.describe({ language: ['cs', 'en'] }), 'stella anonymize (cs, en)');
  await detector.prepare({});
  assert.deepEqual(seen.options, { language: 'all' });
});

test('prepare fails with a clear message: bad platform, missing package, broken pipeline', async () => {
  const musl = createStellaDetector({ platform: () => ({ platform: 'linux', arch: 'x64', node: '22.0.0', glibc: false }), load: async () => mockStella([]) });
  await assert.rejects(musl.prepare({}), /musl/);

  const missing = createStellaDetector({
    platform: OK_PLATFORM,
    load: async () => {
      throw Object.assign(new Error('x'), { hint: 'ignored' });
    },
  });
  await assert.rejects(missing.prepare({}), /x/);

  // the real loader reports a missing package with the command that installs it
  const real = createStellaDetector({ platform: OK_PLATFORM });
  const original = process.env.PF_TEST_STELLA;
  if (original !== '1') {
    // not installed in some checkouts: either it loads or it explains itself
    await real.prepare({ language: 'en' }).then(
      (d) => d.close(),
      (e: { hint?: string }) => assert.match(String(e.hint), /pf plugin install io-stella/),
    );
  }

  const broken = createStellaDetector({
    platform: OK_PLATFORM,
    load: async () => ({
      createPipeline: async () => {
        throw new Error('bad artifact\nmore');
      },
    }),
  });
  await assert.rejects(broken.prepare({ language: 'en' }), /could not prepare its pipeline: bad artifact$/);
  await assert.rejects(createStellaDetector({ platform: OK_PLATFORM, load: async () => mockStella([]) }).prepare({ language: 'xx' }), /unknown language/);
});

// A live run against the real @stll/anonymize (a native binary): PF_TEST_STELLA=1 pnpm test
test('live: stella finds a name, an email and a phone number, with offsets that survive an emoji', { skip: process.env.PF_TEST_STELLA !== '1' }, async () => {
  const detector = createStellaDetector();
  const d = await detector.prepare({ language: 'en' });
  const text = '😀 Contact Alice Smith at alice@example.com or +1 415 555 0132.';
  const spans = checkSpans(text, d.detect(text), 'stella');
  const found = spans.map((s) => `${s.label}:${text.slice(s.start, s.end)}`);
  assert.ok(found.includes('person:Alice Smith'), found.join(' | '));
  assert.ok(found.includes('email:alice@example.com'), found.join(' | '));
  assert.ok(found.includes('phone:+1 415 555 0132'), found.join(' | '));
  await d.close();
});
