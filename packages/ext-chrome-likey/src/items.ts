import { ITEM_SCHEMA, LIMITS, type ExtraValue, type ItemKind, type LikeyItem, type PageInfo, type Price, type SelectionInfo } from './types.ts';
import { safeHttpUrl, siteOf } from './urls.ts';
import type { LikeyStore } from './store/types.ts';

/** Trim and cut to `max` characters (whitespace inside is kept: a selection may hold line breaks). */
export function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

/** Like `clip`, with every run of whitespace turned into one space (titles, descriptions, names). */
export function oneLine(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return clip(value.replace(/\s+/g, ' '), max);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parsePrice(raw: unknown): Price | undefined {
  if (!isObject(raw)) return undefined;
  const amount = oneLine(typeof raw.amount === 'number' ? String(raw.amount) : raw.amount, 40);
  if (!amount) return undefined;
  const currency = oneLine(raw.currency, 10);
  return currency ? { amount, currency } : { amount };
}

function parsePage(raw: unknown): PageInfo | undefined {
  if (!isObject(raw)) return undefined;
  const page: PageInfo = {};
  const description = oneLine(raw.description, LIMITS.description);
  if (description) page.description = description;
  const image = safeHttpUrl(raw.image);
  if (image) page.image = image;
  const author = oneLine(raw.author, LIMITS.short);
  if (author) page.author = author;
  const published = oneLine(raw.published, 40);
  if (published) page.published = published;
  const price = parsePrice(raw.price);
  if (price) page.price = price;
  return Object.keys(page).length ? page : undefined;
}

function parseSelection(raw: unknown): SelectionInfo | undefined {
  if (!isObject(raw)) return undefined;
  const text = clip(raw.text, LIMITS.selection);
  if (!text) return undefined;
  const selection: SelectionInfo = { text };
  const heading = oneLine(raw.heading, LIMITS.heading);
  if (heading) selection.heading = heading;
  const fragmentUrl = safeHttpUrl(raw.fragmentUrl);
  if (fragmentUrl) selection.fragmentUrl = fragmentUrl;
  return selection;
}

function parseExtra(raw: unknown): Record<string, ExtraValue> | undefined {
  if (!isObject(raw)) return undefined;
  const extra: Record<string, ExtraValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Object.keys(extra).length >= LIMITS.extraKeys) break;
    if (!key || key.length > LIMITS.extraKey) continue;
    if (typeof value === 'string') {
      const text = oneLine(value, LIMITS.extraValue);
      if (text) extra[key] = text;
    } else if (typeof value === 'number' && Number.isFinite(value)) extra[key] = value;
    else if (typeof value === 'boolean') extra[key] = value;
  }
  return Object.keys(extra).length ? extra : undefined;
}

/**
 * Check a stored or imported record and rebuild it with only the fields Likey knows, cut to their limits.
 * Returns null for anything that is not a usable item (so an import skips it and never stores it).
 */
export function parseItem(raw: unknown): LikeyItem | null {
  if (!isObject(raw)) return null;
  if (raw.schema !== ITEM_SCHEMA) return null;
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(raw.id)) return null;
  const kind: ItemKind | null = raw.kind === 'page' || raw.kind === 'selection' ? raw.kind : null;
  if (!kind) return null;
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt) || raw.savedAt <= 0) return null;
  const url = safeHttpUrl(raw.url);
  if (!url) return null;
  const selection = parseSelection(raw.selection);
  if (kind === 'selection' && !selection) return null;

  const item: LikeyItem = {
    schema: ITEM_SCHEMA,
    id: raw.id,
    kind,
    savedAt: raw.savedAt,
    url,
    sourceUrl: safeHttpUrl(raw.sourceUrl) ?? url,
    title: oneLine(raw.title, LIMITS.title) ?? (siteOf(url) || url),
    site: oneLine(raw.site, LIMITS.site) ?? siteOf(url),
  };
  const favicon = safeHttpUrl(raw.favicon);
  if (favicon) item.favicon = favicon;
  const note = clip(raw.note, LIMITS.note);
  if (note) item.note = note;
  if (selection) item.selection = selection;
  const page = parsePage(raw.page);
  if (page) item.page = page;
  const preset = oneLine(raw.preset, LIMITS.preset);
  if (preset) item.preset = preset;
  const extra = parseExtra(raw.extra);
  if (extra) item.extra = extra;
  return item;
}

/** The part of an item a save supplies; the id and the time are added when it is stored. */
export type Draft = Omit<LikeyItem, 'schema' | 'id' | 'savedAt'>;

export function newItem(draft: Draft, now: number, id: string): LikeyItem {
  return { schema: ITEM_SCHEMA, id, savedAt: now, ...draft };
}

/** Saving again updates an item rather than adding another: same kind, same address, and for a selection the same text. */
export function sameThing(a: Pick<LikeyItem, 'kind' | 'url' | 'selection'>, b: Pick<LikeyItem, 'kind' | 'url' | 'selection'>): boolean {
  if (a.kind !== b.kind || a.url !== b.url) return false;
  if (a.kind === 'selection') return (a.selection?.text ?? '') === (b.selection?.text ?? '');
  return true;
}

/** A fresh save over an existing one: its newest facts and time, the old id and the note you wrote. */
export function mergeSaved(existing: LikeyItem, fresh: LikeyItem): LikeyItem {
  const merged: LikeyItem = { ...fresh, id: existing.id };
  if (existing.note) merged.note = existing.note;
  return merged;
}

/** Store `fresh`, replacing the item that is the same thing when there is one. `updated` says which happened. */
export async function saveItem(store: LikeyStore, fresh: LikeyItem): Promise<{ item: LikeyItem; updated: boolean }> {
  const existing = (await store.findByUrl(fresh.url)).find((e) => sameThing(e, fresh));
  const item = existing ? mergeSaved(existing, fresh) : fresh;
  await store.put(item);
  return { item, updated: Boolean(existing) };
}
