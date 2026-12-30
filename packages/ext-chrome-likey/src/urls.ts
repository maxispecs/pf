/** Address helpers. Everything Likey stores or opens goes through `safeHttpUrl`, so a saved item can never hold a
 *  `javascript:` or `data:` address that the saved page would later make clickable. */

const MAX_URL = 2048;

/** Query parameters that only say where a visitor came from; dropped from the dedupe address. */
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|_ga|ref_src|yclid)$/i;

/** Resolve `value` (relative to `base` when given) and keep it only when it is an http(s) address. */
export function safeHttpUrl(value: unknown, base?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > MAX_URL) return undefined;
  try {
    const u = new URL(text, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    if (u.href.length > MAX_URL) return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}

/** Host name without a leading `www.`. */
export function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/** The address without its fragment and tracking parameters. */
export function normalizeUrl(url: string): string {
  const u = new URL(url);
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  return u.href;
}

/**
 * Pick the item's own address. A declared canonical is used when it names the same site and does not collapse a
 * deep page onto the site's front page (single-page apps often declare `/` for every route). Otherwise the
 * address the page was opened at, normalized.
 */
export function chooseUrl(location: string, canonical?: string): string {
  const here = normalizeUrl(location);
  const declared = safeHttpUrl(canonical, location);
  if (!declared) return here;
  const a = new URL(here);
  const c = new URL(declared);
  if (siteOf(a.href) !== siteOf(c.href)) return here;
  if (c.pathname === '/' && a.pathname !== '/') return here;
  return normalizeUrl(declared);
}
