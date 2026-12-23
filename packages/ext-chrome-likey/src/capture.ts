import type { PageExtraction } from './extract/index.ts';
import { newItem, parseItem, type Draft } from './items.ts';
import { buildFragmentUrl } from './fragment.ts';
import type { LikeyItem, PageInfo } from './types.ts';
import { normalizeUrl, safeHttpUrl, siteOf } from './urls.ts';

/** The facts about a tab that the service worker has without reading the page. */
export type TabInfo = { url?: string; title?: string; favIconUrl?: string };

/** What the injected script read for a selection (and the menu's own `selectionText` as a fallback). */
export type SelectionRead = { text: string; heading?: string; fragmentUrl?: string };

/** Thrown for a save that cannot happen; the message is what the badge and the popup show. */
export class CaptureError extends Error {}

function requireWebPage(tab: TabInfo): string {
  const url = safeHttpUrl(tab.url);
  if (!url) throw new CaptureError('Likey saves web pages (http and https) only');
  return url;
}

const nonEmpty = (page: PageInfo): PageInfo | undefined => (Object.keys(page).length ? page : undefined);

/** The draft of a whole-page save: the page's own metadata, then what the matching preset added. */
export function pageDraft(extraction: PageExtraction, tab: TabInfo): Draft {
  const location = requireWebPage(tab);
  const url = safeHttpUrl(extraction.url) ?? normalizeUrl(location);
  const draft: Draft = {
    kind: 'page',
    url,
    sourceUrl: location,
    title: extraction.title || tab.title || siteOf(url),
    site: siteOf(url),
  };
  const favicon = safeHttpUrl(tab.favIconUrl) ?? safeHttpUrl(extraction.favicon);
  if (favicon) draft.favicon = favicon;
  const page = nonEmpty(extraction.page);
  if (page) draft.page = page;
  if (extraction.preset) draft.preset = extraction.preset;
  if (extraction.extra) draft.extra = extraction.extra;
  return draft;
}

/** The draft of a selection save: the text, the heading it sits under and a link that highlights it again. */
export function selectionDraft(read: SelectionRead, tab: TabInfo): Draft {
  const location = requireWebPage(tab);
  const text = read.text.trim();
  if (!text) throw new CaptureError('Select some text on the page first');
  const url = normalizeUrl(location);
  const draft: Draft = {
    kind: 'selection',
    url,
    sourceUrl: location,
    title: tab.title?.trim() || siteOf(url),
    site: siteOf(url),
    selection: { text },
  };
  if (read.heading) draft.selection!.heading = read.heading;
  const fragmentUrl = safeHttpUrl(read.fragmentUrl) ?? buildFragmentUrl(location, text);
  if (fragmentUrl) draft.selection!.fragmentUrl = fragmentUrl;
  const favicon = safeHttpUrl(tab.favIconUrl);
  if (favicon) draft.favicon = favicon;
  return draft;
}

/** Complete a draft into a stored item. Everything goes through `parseItem`, so every field is checked and cut to its limit. */
export function makeItem(draft: Draft, now: number, id: string): LikeyItem {
  const item = parseItem(newItem(draft, now, id));
  if (!item) throw new CaptureError('Likey could not make an item from this page');
  return item;
}
