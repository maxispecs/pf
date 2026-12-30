/**
 * What an extractor may ask of a page. The generic extractor and every preset read only through this, so they are
 * plain functions of a `PageView`: the browser builds one over the live document (`domView`), tests build one from
 * a few fields. Nothing here returns HTML, form values or a full page text.
 */
export interface PageView {
  readonly url: URL;
  /** The document title. */
  title(): string | undefined;
  /** Content of the first `<meta>` whose name, property or itemprop is any of `names` (case-insensitive). */
  meta(...names: string[]): string | undefined;
  /** Absolute href of the first `<link>` whose rel includes `rel`. */
  link(rel: string): string | undefined;
  /** Parsed `application/ld+json` blocks (invalid ones are skipped). */
  jsonLd(): unknown[];
  /** Text of the first element matching `selector`. Never a form field. */
  text(selector: string): string | undefined;
  /** Text of up to `limit` elements matching `selector`. */
  texts(selector: string, limit?: number): string[];
  /** Attribute of the first element matching `selector`. */
  attr(selector: string, attribute: string): string | undefined;
  has(selector: string): boolean;
}

const MAX_JSON_LD_BLOCKS = 20;
const MAX_JSON_LD_CHARS = 500_000;
const FORM_FIELD = /^(input|textarea|select|option)$/i;

const clean = (s: string | null | undefined): string | undefined => {
  const t = s?.replace(/\s+/g, ' ').trim();
  return t ? t : undefined;
};

/** A `PageView` over a live document. */
export function domView(doc: Document, href: string): PageView {
  const url = new URL(href);
  let metas: Map<string, string> | undefined;
  let blocks: unknown[] | undefined;

  const metaMap = (): Map<string, string> => {
    if (metas) return metas;
    metas = new Map();
    for (const m of Array.from(doc.querySelectorAll('meta'))) {
      const key = (m.getAttribute('property') ?? m.getAttribute('name') ?? m.getAttribute('itemprop') ?? '').trim().toLowerCase();
      const value = clean(m.getAttribute('content'));
      if (key && value && !metas.has(key)) metas.set(key, value);
    }
    return metas;
  };
  const first = (selector: string): Element | null => {
    try {
      const el = doc.querySelector(selector);
      return el && !FORM_FIELD.test(el.tagName) ? el : null;
    } catch {
      return null; // a selector the browser rejects
    }
  };

  return {
    url,
    title: () => clean(doc.title),
    meta: (...names) => {
      const map = metaMap();
      for (const name of names) {
        const v = map.get(name.toLowerCase());
        if (v) return v;
      }
      return undefined;
    },
    link: (rel) => {
      for (const l of Array.from(doc.querySelectorAll('link[href]'))) {
        const rels = (l.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
        if (!rels.includes(rel.toLowerCase())) continue;
        try {
          return new URL(l.getAttribute('href') ?? '', url).href;
        } catch {
          continue;
        }
      }
      return undefined;
    },
    jsonLd: () => {
      if (blocks) return blocks;
      blocks = [];
      for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).slice(0, MAX_JSON_LD_BLOCKS)) {
        const text = s.textContent ?? '';
        if (!text || text.length > MAX_JSON_LD_CHARS) continue;
        try {
          blocks.push(JSON.parse(text));
        } catch {
          // invalid JSON-LD is common; skip it
        }
      }
      return blocks;
    },
    text: (selector) => clean(first(selector)?.textContent),
    texts: (selector, limit = 50) => {
      try {
        return Array.from(doc.querySelectorAll(selector))
          .filter((el) => !FORM_FIELD.test(el.tagName))
          .slice(0, limit)
          .map((el) => clean(el.textContent))
          .filter((t): t is string => Boolean(t));
      } catch {
        return [];
      }
    },
    attr: (selector, attribute) => clean(first(selector)?.getAttribute(attribute)),
    has: (selector) => first(selector) !== null,
  };
}
