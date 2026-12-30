/** What Likey keeps for one saved thing. `schema` is the interchange version (export files and a later pf bridge read it):
 *  raise it when a field changes meaning, adding an optional field does not. */
export const ITEM_SCHEMA = 1;

export type ItemKind = 'page' | 'selection';

export type Price = { amount: string; currency?: string };

/** Page-level facts read from the page's own metadata. */
export type PageInfo = {
  description?: string;
  image?: string;
  author?: string;
  published?: string;
  price?: Price;
};

export type SelectionInfo = {
  /** The selected text, as the page showed it. */
  text: string;
  /** The nearest heading above the selection, when there is one. */
  heading?: string;
  /** The page URL with a `#:~:text=` fragment that highlights the passage when opened. */
  fragmentUrl?: string;
};

/** Values a preset may add: short, flat, easy to show as chips. */
export type ExtraValue = string | number | boolean;

export type LikeyItem = {
  schema: typeof ITEM_SCHEMA;
  id: string;
  kind: ItemKind;
  /** Epoch milliseconds; the list is ordered by it, newest first. */
  savedAt: number;
  /** The page's own address (canonical when it is trustworthy), without fragment or tracking parameters: the dedupe key. */
  url: string;
  /** The exact address the page was saved from. */
  sourceUrl: string;
  title: string;
  /** Host name without a leading `www.`. */
  site: string;
  favicon?: string;
  note?: string;
  selection?: SelectionInfo;
  page?: PageInfo;
  /** Id of the preset that recognized the page. */
  preset?: string;
  /** Fields the preset extracted. */
  extra?: Record<string, ExtraValue>;
};

export const LIMITS = {
  title: 300,
  site: 100,
  note: 2000,
  selection: 20000,
  heading: 300,
  description: 1000,
  short: 300,
  preset: 60,
  extraKeys: 30,
  extraKey: 40,
  extraValue: 300,
} as const;
