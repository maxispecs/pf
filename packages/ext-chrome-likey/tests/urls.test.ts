import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseUrl, normalizeUrl, safeHttpUrl, siteOf } from '../src/urls.ts';

test('safeHttpUrl keeps only http(s) addresses and resolves relative ones', () => {
  assert.equal(safeHttpUrl('https://a.example/x'), 'https://a.example/x');
  assert.equal(safeHttpUrl('/img/a.png', 'https://a.example/p/q'), 'https://a.example/img/a.png');
  assert.equal(safeHttpUrl('javascript:alert(1)'), undefined);
  assert.equal(safeHttpUrl('data:text/html,<b>x</b>'), undefined);
  assert.equal(safeHttpUrl('chrome://settings'), undefined);
  assert.equal(safeHttpUrl('/relative-only'), undefined);
  assert.equal(safeHttpUrl(42), undefined);
  assert.equal(safeHttpUrl(`https://a.example/${'x'.repeat(3000)}`), undefined);
});

test('siteOf drops a leading www', () => {
  assert.equal(siteOf('https://www.shop.example/a'), 'shop.example');
  assert.equal(siteOf('https://m.shop.example/a'), 'm.shop.example');
  assert.equal(siteOf('nope'), '');
});

test('normalizeUrl drops the fragment and tracking parameters only', () => {
  assert.equal(normalizeUrl('https://a.example/p?id=7&utm_source=x&fbclid=1#top'), 'https://a.example/p?id=7');
  assert.equal(normalizeUrl('https://a.example/p?q=a'), 'https://a.example/p?q=a');
});

test('chooseUrl trusts a same-site canonical but not one that collapses onto the front page', () => {
  const here = 'https://shop.example/item/42?utm_medium=x#r';
  assert.equal(chooseUrl(here), 'https://shop.example/item/42');
  assert.equal(chooseUrl(here, 'https://shop.example/p/42-nice-chair'), 'https://shop.example/p/42-nice-chair');
  assert.equal(chooseUrl(here, '/p/42-nice-chair'), 'https://shop.example/p/42-nice-chair');
  assert.equal(chooseUrl(here, 'https://shop.example/'), 'https://shop.example/item/42');
  assert.equal(chooseUrl(here, 'https://other.example/item/42'), 'https://shop.example/item/42');
  assert.equal(chooseUrl(here, 'javascript:void(0)'), 'https://shop.example/item/42');
  assert.equal(chooseUrl('https://shop.example/', 'https://shop.example/'), 'https://shop.example/');
});
