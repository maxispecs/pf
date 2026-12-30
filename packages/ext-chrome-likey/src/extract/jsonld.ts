import { oneLine } from '../items.ts';
import type { Price } from '../types.ts';

export type Node = Record<string, unknown>;

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every object in the JSON-LD blocks: top-level arrays and `@graph` are flattened. */
export function jsonLdNodes(blocks: unknown[]): Node[] {
  const out: Node[] = [];
  const visit = (v: unknown, depth: number) => {
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth);
      return;
    }
    if (!isNode(v) || depth > 3 || out.length > 500) return;
    out.push(v);
    if ('@graph' in v) visit(v['@graph'], depth + 1);
  };
  for (const b of blocks) visit(b, 0);
  return out;
}

/** The node's `@type` values, last path segment, as a list. */
export function typesOf(node: Node): string[] {
  const t = node['@type'];
  const list = Array.isArray(t) ? t : [t];
  return list.filter((x): x is string => typeof x === 'string').map((x) => x.split(/[/#]/).pop() ?? x);
}

export function nodesOfType(nodes: Node[], ...types: string[]): Node[] {
  return nodes.filter((n) => typesOf(n).some((t) => types.includes(t)));
}

/** A JSON-LD value as short text: a string or number as is, an object by its `name`, a list by its first usable member. */
export function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return oneLine(value, 300);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    for (const v of value) {
      const t = textOf(v);
      if (t) return t;
    }
    return undefined;
  }
  if (isNode(value)) return textOf(value.name);
  return undefined;
}

/** An image value (a URL, an ImageObject, or a list of either) as its URL text. */
export function imageOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const v of value) {
      const t = imageOf(v);
      if (t) return t;
    }
    return undefined;
  }
  if (isNode(value)) return imageOf(value.url ?? value.contentUrl);
  return undefined;
}

/** The first offer found on `node` (an Offer, an AggregateOffer or a list of them). */
export function offersOf(node: Node): Node[] {
  const raw = node.offers;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter(isNode);
}

/** Price of a product-like node from its offers: `price`, else `lowPrice`, else a price specification. */
export function priceOf(node: Node): Price | undefined {
  for (const offer of offersOf(node)) {
    const spec = isNode(offer.priceSpecification) ? offer.priceSpecification : undefined;
    const amount = textOf(offer.price) ?? textOf(offer.lowPrice) ?? textOf(spec?.price);
    if (!amount) continue;
    const currency = textOf(offer.priceCurrency) ?? textOf(spec?.priceCurrency);
    return currency ? { amount, currency } : { amount };
  }
  return undefined;
}
