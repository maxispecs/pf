import type { PageView } from '../src/extract/view.ts';
import { ITEM_SCHEMA, type LikeyItem } from '../src/types.ts';

export type FakePage = {
  url?: string;
  title?: string;
  /** meta name / property -> content */
  meta?: Record<string, string>;
  /** rel -> absolute href */
  links?: Record<string, string>;
  jsonLd?: unknown[];
  /** selector -> the texts of the elements matching it, in order */
  texts?: Record<string, string[]>;
  /** `selector@attribute` -> value */
  attrs?: Record<string, string>;
};

/** A `PageView` made of plain fields, so the extractors can be tested without a DOM. */
export function fakeView(page: FakePage = {}): PageView {
  const meta = Object.fromEntries(Object.entries(page.meta ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    url: new URL(page.url ?? 'https://www.shop.example/item/42?utm_source=mail#reviews'),
    title: () => page.title,
    meta: (...names) => names.map((n) => meta[n.toLowerCase()]).find((v) => v !== undefined),
    link: (rel) => page.links?.[rel],
    jsonLd: () => page.jsonLd ?? [],
    text: (selector) => page.texts?.[selector]?.[0],
    texts: (selector, limit = 50) => (page.texts?.[selector] ?? []).slice(0, limit),
    attr: (selector, attribute) => page.attrs?.[`${selector}@${attribute}`],
    has: (selector) => (page.texts?.[selector]?.length ?? 0) > 0,
  };
}

let n = 0;
export function item(over: Partial<LikeyItem> = {}): LikeyItem {
  n++;
  return {
    schema: ITEM_SCHEMA,
    id: `id-${String(n).padStart(4, '0')}`,
    kind: 'page',
    savedAt: 1_700_000_000_000 + n * 1000,
    url: `https://example.com/page-${n}`,
    sourceUrl: `https://example.com/page-${n}`,
    title: `Page ${n}`,
    site: 'example.com',
    ...over,
  };
}
