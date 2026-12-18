/**
 * The little XML S3 speaks. Only what the adapter reads is parsed (a listing, an error, an upload id), by
 * matching the few elements it knows; nothing here evaluates or fetches anything.
 */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Replace the five named entities and numeric references. */
export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e]!;
  });
}

export const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The text of the first `<name>` in `xml`, decoded, or undefined. */
export function tagText(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decodeXml(m[1]!) : undefined;
}

export interface ListedObject {
  key: string;
  size: number;
}

export interface Listing {
  objects: ListedObject[];
  truncated: boolean;
  next?: string;
}

/** A key from a listing requested with `encoding-type=url`: percent-encoded, a space is `+`. */
export function decodeUrlKey(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** A `ListObjectsV2` answer (requested with `encoding-type=url`). */
export function parseListing(xml: string): Listing {
  const objects: ListedObject[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = tagText(m[1]!, 'Key');
    const size = Number(tagText(m[1]!, 'Size') ?? '0');
    if (key !== undefined && Number.isFinite(size)) objects.push({ key: decodeUrlKey(key), size });
  }
  const next = tagText(xml, 'NextContinuationToken');
  return { objects, truncated: tagText(xml, 'IsTruncated') === 'true', ...(next !== undefined ? { next } : {}) };
}

/** `{ code, message }` of an S3 error body, when it is one. */
export function parseError(xml: string): { code: string; message: string } | undefined {
  if (!xml.includes('<Error>')) return undefined;
  const code = tagText(xml, 'Code');
  if (!code) return undefined;
  return { code, message: tagText(xml, 'Message') ?? code };
}
