import type { ExtraValue, ItemKind, LikeyItem, Price } from './types.ts';

export function priceLabel(price: Price): string {
  return price.currency ? `${price.amount} ${price.currency}` : price.amount;
}

/** Keys whose value reads fine alone as a chip. */
const BARE = new Set(['brand', 'section', 'publisher', 'keywords', 'availability']);

function chip(key: string, value: ExtraValue): string {
  if (key === 'readingMinutes') return `${value} min read`;
  if (key === 'rating') return `★ ${value}`;
  if (key === 'reviews') return `${value} reviews`;
  if (BARE.has(key)) return String(value);
  return `${key}: ${String(value)}`;
}

/** The short facts shown under an item: its price, then what the preset extracted. */
export function chipsOf(item: LikeyItem): string[] {
  const chips: string[] = [];
  if (item.page?.price) chips.push(priceLabel(item.page.price));
  if (item.page?.author) chips.push(`by ${item.page.author}`);
  for (const [key, value] of Object.entries(item.extra ?? {})) chips.push(chip(key, value));
  return chips;
}

/** What the Copy button puts on the clipboard. */
export function copyText(item: LikeyItem): string {
  if (item.kind === 'selection' && item.selection) {
    return `“${item.selection.text}”\n${item.title}\n${item.selection.fragmentUrl ?? item.url}`;
  }
  return `${item.title}\n${item.url}`;
}

/** Where the main link of a row goes: a selection reopens its passage, a page its address. */
export function openUrl(item: LikeyItem): string {
  return item.selection?.fragmentUrl ?? item.url;
}

export type KindFilter = 'all' | ItemKind;

/** Words typed in the filter box: every word must appear somewhere in the item (case-insensitive). */
export function matchItem(item: LikeyItem, query: string, kind: KindFilter = 'all'): boolean {
  if (kind !== 'all' && item.kind !== kind) return false;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [
    item.title,
    item.site,
    item.url,
    item.note,
    item.selection?.text,
    item.selection?.heading,
    item.page?.description,
    item.page?.author,
    item.preset,
    ...Object.values(item.extra ?? {}).map(String),
  ]
    .filter((s): s is string => typeof s === 'string')
    .join('\n')
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}
