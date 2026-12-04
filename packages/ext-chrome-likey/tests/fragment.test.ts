import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFragmentUrl, textDirective } from '../src/fragment.ts';

test('textDirective: short text whole, long text by its edges, hyphens encoded', () => {
  assert.equal(textDirective('Hello  world'), 'text=Hello%20world');
  assert.equal(textDirective('state-of-the-art'), 'text=state%2Dof%2Dthe%2Dart');
  assert.equal(textDirective('   '), null);
  const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
  assert.equal(textDirective(long), 'text=word0%20word1%20word2%20word3%20word4%20word5,word34%20word35%20word36%20word37%20word38%20word39');
});

test('buildFragmentUrl replaces an old fragment and refuses non-web pages', () => {
  assert.equal(buildFragmentUrl('https://e.com/a?x=1#old', 'a b'), 'https://e.com/a?x=1#:~:text=a%20b');
  assert.equal(buildFragmentUrl('chrome://x', 'a'), undefined);
  assert.equal(buildFragmentUrl('https://e.com/', ''), undefined);
});
