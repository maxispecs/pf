import { oneLine } from '../items.ts';
import { LIMITS, type PageInfo, type Price } from '../types.ts';
import { chooseUrl, safeHttpUrl, siteOf } from '../urls.ts';
import { imageOf, jsonLdNodes, nodesOfType, priceOf, textOf, type Node } from './jsonld.ts';
import type { PageView } from './view.ts';

/** What the generic extractor finds on any page, from the page's own metadata. */
export type Generic = {
  /** The item's own address (see `chooseUrl`). */
  url: string;
  sourceUrl: string;
  title: string;
  favicon?: string;
  page: PageInfo;
};

/** Node types that describe the thing the page is about. */
const SUBJECT_TYPES = ['Product', 'Article', 'NewsArticle', 'BlogPosting', 'TechArticle', 'Service', 'Recipe', 'Event', 'Course', 'WebPage'];

function subjectNode(nodes: Node[]): Node | undefined {
  for (const type of SUBJECT_TYPES) {
    const found = nodesOfType(nodes, type)[0];
    if (found) return found;
  }
  return undefined;
}

function metaPrice(view: PageView): Price | undefined {
  const amount = oneLine(view.meta('product:price:amount', 'og:price:amount', 'product:sale_price:amount'), 40);
  if (!amount) return undefined;
  const currency = oneLine(view.meta('product:price:currency', 'og:price:currency', 'product:sale_price:currency'), 10);
  return currency ? { amount, currency } : { amount };
}

/** An author given as a profile address is not a name. */
const authorName = (s: string | undefined): string | undefined => (s && !/^https?:\/\//i.test(s) ? s : undefined);

export function extractGeneric(view: PageView): Generic {
  const nodes = jsonLdNodes(view.jsonLd());
  const subject = subjectNode(nodes);
  const product = nodesOfType(nodes, 'Product')[0];

  const sourceUrl = view.url.href;
  const url = chooseUrl(sourceUrl, view.link('canonical') ?? view.meta('og:url'));
  const title = oneLine(view.meta('og:title', 'twitter:title'), LIMITS.title) ?? oneLine(view.title(), LIMITS.title) ?? oneLine(textOf(subject?.name), LIMITS.title) ?? oneLine(view.text('h1'), LIMITS.title) ?? (siteOf(url) || url);

  const page: PageInfo = {};
  const description = oneLine(view.meta('og:description', 'description', 'twitter:description') ?? textOf(subject?.description), LIMITS.description);
  if (description) page.description = description;
  const image = safeHttpUrl(view.meta('og:image', 'og:image:url', 'twitter:image', 'twitter:image:src') ?? imageOf(subject?.image), sourceUrl);
  if (image) page.image = image;
  const author = oneLine(authorName(view.meta('author', 'article:author')) ?? textOf(subject?.author), LIMITS.short);
  if (author) page.author = author;
  const published = oneLine(view.meta('article:published_time', 'datepublished') ?? textOf(subject?.datePublished), 40);
  if (published) page.published = published;
  const price = metaPrice(view) ?? (product ? priceOf(product) : undefined) ?? (subject ? priceOf(subject) : undefined);
  if (price) page.price = price;

  const favicon = safeHttpUrl(view.link('icon') ?? view.link('apple-touch-icon'), sourceUrl);
  return favicon ? { url, sourceUrl, title, favicon, page } : { url, sourceUrl, title, page };
}
