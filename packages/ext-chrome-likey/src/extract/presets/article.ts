import { oneLine } from '../../items.ts';
import type { ExtraValue } from '../../types.ts';
import { jsonLdNodes, nodesOfType, textOf, type Node } from '../jsonld.ts';
import type { PageView } from '../view.ts';
import type { Preset } from './types.ts';

const ARTICLE_TYPES = ['Article', 'NewsArticle', 'BlogPosting', 'TechArticle', 'ScholarlyArticle', 'Report'];
const WORDS_PER_MINUTE = 220;
/** Paragraphs inside an `<article>` that make a page read as an article even without metadata. */
const MIN_PARAGRAPHS = 3;

const articleNode = (view: PageView): Node | undefined => nodesOfType(jsonLdNodes(view.jsonLd()), ...ARTICLE_TYPES)[0];

/** Minutes to read `paragraphs`, at least 1; undefined for no words. */
export function readingMinutes(paragraphs: string[]): number | undefined {
  const words = paragraphs.reduce((n, p) => n + p.split(/\s+/).filter(Boolean).length, 0);
  return words ? Math.max(1, Math.ceil(words / WORDS_PER_MINUTE)) : undefined;
}

/** An article or blog post, recognized by Open Graph, schema.org or its structure: section, publisher, keywords, reading time. */
export const articlePreset: Preset = {
  id: 'article',
  label: 'Article',
  matches: (view) => Boolean(articleNode(view)) || /^article$/i.test(view.meta('og:type') ?? '') || view.texts('article p', MIN_PARAGRAPHS).length >= MIN_PARAGRAPHS,
  extract: (view) => {
    const node = articleNode(view);
    const extra: Record<string, ExtraValue> = {};
    const section = oneLine(view.meta('article:section') ?? textOf(node?.articleSection), 100);
    if (section) extra.section = section;
    const publisher = oneLine(view.meta('og:site_name') ?? textOf(node?.publisher), 100);
    if (publisher) extra.publisher = publisher;

    const rawKeywords = node?.keywords ?? view.meta('keywords', 'article:tag');
    const keywords = (Array.isArray(rawKeywords) ? rawKeywords.map(String) : String(rawKeywords ?? '').split(','))
      .map((k) => k.trim())
      .filter(Boolean)
      .slice(0, 5)
      .join(', ');
    if (keywords) extra.keywords = oneLine(keywords, 200) ?? keywords;

    const minutes = readingMinutes(view.texts('article p', 400));
    if (minutes) extra.readingMinutes = minutes;
    return { extra };
  },
};
