import { safeHttpUrl } from './urls.ts';

/** A passage up to this long is quoted whole in the text fragment; a longer one by its first and last words. */
const WHOLE_MAX = 100;
const EDGE_WORDS = 6;

/** Percent-encode one text-directive term (the spec also wants `-` encoded: it marks prefix and suffix terms). */
const encodeTerm = (s: string): string => encodeURIComponent(s).replace(/-/g, '%2D');

/**
 * The text directive that makes Chrome scroll to and highlight `text`: `text=<passage>` for a short one,
 * `text=<first words>,<last words>` for a long one. Null when there is nothing to match.
 */
export function textDirective(text: string): string | null {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return null;
  const whole = words.join(' ');
  if (whole.length <= WHOLE_MAX || words.length <= EDGE_WORDS * 2) return `text=${encodeTerm(whole)}`;
  return `text=${encodeTerm(words.slice(0, EDGE_WORDS).join(' '))},${encodeTerm(words.slice(-EDGE_WORDS).join(' '))}`;
}

/** The page address with a text fragment for `text`; any fragment it already had is replaced. */
export function buildFragmentUrl(pageUrl: string, text: string): string | undefined {
  const base = safeHttpUrl(pageUrl);
  const directive = textDirective(text);
  if (!base || !directive) return undefined;
  const u = new URL(base);
  u.hash = '';
  return `${u.href}#:~:${directive}`;
}
