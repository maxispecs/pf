import { oneLine } from '../../items.ts';
import type { ExtraValue } from '../../types.ts';
import { jsonLdNodes, nodesOfType, textOf, type Node } from '../jsonld.ts';
import type { PageView } from '../view.ts';
import type { Preset } from './types.ts';

const productNode = (view: PageView): Node | undefined => nodesOfType(jsonLdNodes(view.jsonLd()), 'Product')[0];

/** `https://schema.org/InStock` -> `In stock`. */
export function availabilityLabel(value: string): string {
  const last = value.split(/[/#]/).pop() ?? value;
  const words = last.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const asObject = (v: unknown): Node | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Node) : undefined);

/** A product page (schema.org Product or Open Graph `product`): brand, sku, availability and rating. */
export const productPreset: Preset = {
  id: 'product',
  label: 'Product page',
  matches: (view) => Boolean(productNode(view)) || /^(og:)?product/i.test(view.meta('og:type') ?? '') || Boolean(view.meta('product:price:amount')),
  extract: (view) => {
    const node = productNode(view);
    const extra: Record<string, ExtraValue> = {};
    const brand = oneLine(textOf(node?.brand) ?? view.meta('product:brand'), 100);
    if (brand) extra.brand = brand;
    const sku = oneLine(textOf(node?.sku) ?? textOf(node?.mpn), 60);
    if (sku) extra.sku = sku;

    const offers = node ? (Array.isArray(node.offers) ? node.offers : [node.offers]).map(asObject).filter((o): o is Node => Boolean(o)) : [];
    const availability = textOf(offers[0]?.availability) ?? view.meta('product:availability', 'og:availability');
    if (availability) extra.availability = availabilityLabel(availability);

    const rating = asObject(node?.aggregateRating);
    const value = Number(textOf(rating?.ratingValue));
    if (rating && Number.isFinite(value) && value > 0) extra.rating = value;
    const reviews = Number(textOf(rating?.ratingCount) ?? textOf(rating?.reviewCount));
    if (Number.isFinite(reviews) && reviews > 0) extra.reviews = reviews;
    return { extra };
  },
};
