import { oneLine } from '../items.ts';
import { LIMITS, type ExtraValue, type PageInfo } from '../types.ts';
import { extractGeneric, type Generic } from './generic.ts';
import { PRESETS, type Preset } from './presets/index.ts';
import type { PageView } from './view.ts';

/** The result of reading a page: JSON-safe, so the injected script can hand it to the service worker. */
export type PageExtraction = Generic & {
  /** Id of the preset that recognized the page. */
  preset?: string;
  extra?: Record<string, ExtraValue>;
};

/**
 * Read a page: the generic metadata first, then the first matching preset's output merged over it. A preset that
 * throws never stops a save: the page is then saved with the generic result.
 */
export function extractPage(view: PageView, presets: readonly Preset[] = PRESETS): PageExtraction {
  const result: PageExtraction = extractGeneric(view);
  for (const preset of presets) {
    let hit = false;
    try {
      hit = preset.matches(view);
    } catch {
      hit = false;
    }
    if (!hit) continue;
    try {
      const out = preset.extract(view);
      const title = oneLine(out.title, LIMITS.title);
      if (title) result.title = title;
      if (out.page) result.page = mergePage(result.page, out.page);
      result.preset = preset.id;
      if (out.extra && Object.keys(out.extra).length) result.extra = out.extra;
      break;
    } catch {
      continue; // a broken preset: try the next one, the generic result stands
    }
  }
  return result;
}

function mergePage(base: PageInfo, over: Partial<PageInfo>): PageInfo {
  const merged: PageInfo = { ...base };
  for (const [key, value] of Object.entries(over)) if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  return merged;
}

export { PRESETS } from './presets/index.ts';
