import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractGeneric } from '../src/extract/generic.ts';
import { extractPage } from '../src/extract/index.ts';
import { jsonLdNodes, priceOf, typesOf } from '../src/extract/jsonld.ts';
import { articlePreset, readingMinutes } from '../src/extract/presets/article.ts';
import { PRESETS } from '../src/extract/presets/index.ts';
import { availabilityLabel, productPreset } from '../src/extract/presets/product.ts';
import type { Preset } from '../src/extract/presets/types.ts';
import { fakeView } from './helpers.ts';

const productLd = {
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'WebSite', name: 'Shop' },
    {
      '@type': ['Product'],
      name: 'Oak chair',
      description: 'A solid chair.',
      image: ['https://shop.example/c1.jpg'],
      sku: 'OAK-1',
      brand: { '@type': 'Brand', name: 'Acme' },
      offers: { '@type': 'Offer', price: 129.5, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
      aggregateRating: { '@type': 'AggregateRating', ratingValue: '4.6', ratingCount: 87 },
    },
  ],
};

test('jsonld: graphs are flattened, types and prices read', () => {
  const nodes = jsonLdNodes([productLd, [{ '@type': 'Thing' }]]);
  assert.equal(nodes.length, 4);
  const product = nodes.find((n) => typesOf(n).includes('Product'))!;
  assert.deepEqual(priceOf(product), { amount: '129.5', currency: 'EUR' });
  assert.deepEqual(priceOf({ offers: [{ '@type': 'AggregateOffer', lowPrice: '10', priceCurrency: 'USD' }] }), { amount: '10', currency: 'USD' });
  assert.equal(priceOf({ name: 'no offers' }), undefined);
});

test('generic: metadata, canonical address and favicon', () => {
  const g = extractGeneric(
    fakeView({
      title: 'Chair | Shop',
      meta: { 'og:title': 'Oak chair', 'og:description': 'Solid.', 'og:image': '/c.jpg', author: 'Ann' },
      links: { canonical: 'https://www.shop.example/p/oak-chair', icon: 'https://www.shop.example/f.ico' },
    }),
  );
  assert.equal(g.url, 'https://www.shop.example/p/oak-chair');
  assert.equal(g.sourceUrl, 'https://www.shop.example/item/42?utm_source=mail#reviews');
  assert.equal(g.title, 'Oak chair');
  assert.equal(g.favicon, 'https://www.shop.example/f.ico');
  assert.deepEqual(g.page, { description: 'Solid.', image: 'https://www.shop.example/c.jpg', author: 'Ann' });
});

test('generic: falls back to the document title and the address, and ignores a profile-URL author', () => {
  const g = extractGeneric(fakeView({ title: '  Plain   page ', meta: { author: 'https://social.example/ann' } }));
  assert.equal(g.title, 'Plain page');
  assert.equal(g.url, 'https://www.shop.example/item/42');
  assert.equal(g.page.author, undefined);
  assert.equal(extractGeneric(fakeView({ url: 'https://bare.example/x' })).title, 'bare.example');
});

test('generic: price from meta tags wins, then from JSON-LD', () => {
  const meta = extractGeneric(fakeView({ meta: { 'product:price:amount': '9.99', 'product:price:currency': 'USD' }, jsonLd: [productLd] }));
  assert.deepEqual(meta.page.price, { amount: '9.99', currency: 'USD' });
  const ld = extractGeneric(fakeView({ jsonLd: [productLd] }));
  assert.deepEqual(ld.page.price, { amount: '129.5', currency: 'EUR' });
  assert.equal(ld.page.image, 'https://shop.example/c1.jpg');
});

test('product preset matches by JSON-LD or Open Graph and extracts brand, sku, availability, rating', () => {
  assert.ok(productPreset.matches(fakeView({ jsonLd: [productLd] })));
  assert.ok(productPreset.matches(fakeView({ meta: { 'og:type': 'product' } })));
  assert.ok(!productPreset.matches(fakeView({ meta: { 'og:type': 'website' } })));
  const out = productPreset.extract(fakeView({ jsonLd: [productLd] }));
  assert.deepEqual(out.extra, { brand: 'Acme', sku: 'OAK-1', availability: 'In stock', rating: 4.6, reviews: 87 });
  assert.equal(availabilityLabel('https://schema.org/OutOfStock'), 'Out of stock');
});

test('article preset matches by metadata or by structure and reads section, publisher, keywords, reading time', () => {
  assert.ok(articlePreset.matches(fakeView({ meta: { 'og:type': 'article' } })));
  assert.ok(articlePreset.matches(fakeView({ jsonLd: [{ '@type': 'NewsArticle' }] })));
  assert.ok(articlePreset.matches(fakeView({ texts: { 'article p': ['a', 'b', 'c'] } })), 'three paragraphs in an <article>');
  assert.ok(!articlePreset.matches(fakeView({ texts: { 'article p': ['a', 'b'] } })));

  const words = Array.from({ length: 500 }, (_, i) => `w${i}`).join(' ');
  const out = articlePreset.extract(
    fakeView({
      meta: { 'article:section': 'Tech', 'og:site_name': 'The Daily', keywords: 'a, b, c, d, e, f, g' },
      texts: { 'article p': [words, words] },
    }),
  );
  assert.deepEqual(out.extra, { section: 'Tech', publisher: 'The Daily', keywords: 'a, b, c, d, e', readingMinutes: 5 });
  assert.equal(readingMinutes([]), undefined);
  assert.equal(readingMinutes(['two words']), 1);
});

test('extractPage: the first matching preset merges over the generic result', () => {
  const r = extractPage(fakeView({ jsonLd: [productLd], meta: { 'og:type': 'product' } }));
  assert.equal(r.preset, 'product');
  assert.equal(r.extra?.brand, 'Acme');
  assert.equal(r.page.price?.amount, '129.5');
  assert.equal(r.title, 'Oak chair');
  assert.ok(PRESETS.length >= 2);
});

test('extractPage: no match leaves the generic result, and a broken preset never stops a save', () => {
  const plain = extractPage(fakeView({ title: 'Hello' }));
  assert.equal(plain.preset, undefined);
  assert.equal(plain.extra, undefined);

  const throwsInMatch: Preset = { id: 'm', label: 'm', matches: () => { throw new Error('boom'); }, extract: () => ({}) };
  const throwsInExtract: Preset = { id: 'e', label: 'e', matches: () => true, extract: () => { throw new Error('boom'); } };
  const good: Preset = { id: 'site', label: 'Site', matches: (v) => v.url.hostname === 'www.shop.example', extract: () => ({ title: 'From preset', page: { price: { amount: '5' } }, extra: { shelf: 'A3' } }) };
  const r = extractPage(fakeView({ title: 'Hello' }), [throwsInMatch, throwsInExtract, good]);
  assert.equal(r.preset, 'site');
  assert.equal(r.title, 'From preset');
  assert.deepEqual(r.page.price, { amount: '5' });
  assert.deepEqual(r.extra, { shelf: 'A3' });
});

test('presets are tried in order: a site preset placed first wins', () => {
  const first: Preset = { id: 'first', label: 'first', matches: () => true, extract: () => ({ extra: { n: 1 } }) };
  const r = extractPage(fakeView({ jsonLd: [productLd] }), [first, productPreset]);
  assert.equal(r.preset, 'first');
});
