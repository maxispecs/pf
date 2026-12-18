import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSpans, clearTextDetectors, registerTextDetectors, textDetector, textDetectorOrigin, textDetectors, validateTextDetector, type TextDetector } from '../src/text-detector.js';

const detector = (id: string): TextDetector => ({ id, label: id, describe: () => id, prepare: async () => ({ detect: () => [], close: () => undefined }) });

test('detectors registered through one copy of the kit are seen by another', async () => {
  clearTextDetectors();
  const second: string = '../src/text-detector.js?second-copy';
  const other = (await import(second)) as typeof import('../src/text-detector.js');
  assert.notEqual(other.registerTextDetectors, registerTextDetectors);
  registerTextDetectors([detector('b'), detector('a')], 'built in');
  assert.deepEqual(other.textDetectors().map((d) => d.id), ['a', 'b']);
  assert.equal(textDetectorOrigin('a'), 'built in');
  other.registerTextDetectors([detector('c')], 'plugin io-c');
  assert.equal(textDetector('c')?.id, 'c');
  assert.equal(textDetectors().length, 3);
  clearTextDetectors();
  assert.deepEqual(other.textDetectors(), []);
});

test('validateTextDetector explains what is missing', () => {
  assert.equal(validateTextDetector(detector('ok')), null);
  assert.match(validateTextDetector(null) as string, /must be an object/);
  assert.match(validateTextDetector({ ...detector('x'), id: 'Bad' }) as string, /lowercase id/);
  assert.match(validateTextDetector({ ...detector('x'), label: '' }) as string, /label/);
  assert.match(validateTextDetector({ ...detector('x'), prepare: undefined }) as string, /prepare/);
  assert.match(validateTextDetector({ ...detector('x'), describe: undefined }) as string, /describe/);
});

test('checkSpans sorts spans and accepts a valid one', () => {
  const text = 'Hi Alice and Bob';
  const spans = checkSpans(text, [
    { start: 13, end: 16, label: 'person' },
    { start: 3, end: 8, label: 'person' },
  ]);
  assert.deepEqual(spans.map((s) => s.start), [3, 13]);
});

test('checkSpans refuses bad offsets, labels and a cut surrogate pair without echoing the text', () => {
  const text = 'a😀b secret';
  assert.throws(() => checkSpans(text, 'nope'), /array/);
  assert.throws(() => checkSpans(text, [{ start: 1.5, end: 3, label: 'person' }]), /whole number/);
  assert.throws(() => checkSpans(text, [{ start: 3, end: 3, label: 'person' }]), /empty/);
  assert.throws(() => checkSpans(text, [{ start: 0, end: 99, label: 'person' }]), /outside the text/);
  assert.throws(() => checkSpans(text, [{ start: 0, end: 2, label: 'person' }]), /surrogate pair/);
  assert.throws(() => checkSpans(text, [{ start: 2, end: 4, label: 'person' }]), /surrogate pair/);
  assert.throws(() => checkSpans(text, [{ start: 0, end: 1, label: 'nope' }]), /not one of/);
  try {
    checkSpans(text, [{ start: 0, end: 99, label: 'person' }]);
  } catch (e) {
    assert.doesNotMatch((e as Error).message, /secret/);
  }
  assert.equal(checkSpans(text, [{ start: 1, end: 3, label: 'person' }]).length, 1);
});
