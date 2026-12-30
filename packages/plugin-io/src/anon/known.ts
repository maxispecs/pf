import type { DetectorLabel, TextSpan } from '@pulpfixer/kit/text-detector';
import { IoError } from '../errors.js';

/** The most values one run holds. More than this stops the pipe: a silent cut would be a silent gap in the anonymization. */
export const MAX_KNOWN_VALUES = 200_000;
/** Shorter values are too common to mean anything ("Al", "NY") and would match inside ordinary text. */
export const MIN_KNOWN_LENGTH = 3;

const EDGE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const TOKEN = /[\p{L}\p{N}]+/gu;
const isWord = (ch: string | undefined): boolean => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

interface Known {
  /** The value without its edge punctuation, lower case. */
  text: string;
  label: DetectorLabel;
  /** The value as the column held it, so the fake is the one the column got (a keyed fake depends on case). */
  raw: string;
}

/** A finding in text that comes from a known value: `value` is what the column held. */
export interface KnownSpan extends TextSpan {
  value: string;
}

/**
 * The personal values the run has already seen (names, emails, phone numbers, ... that went through a keyed
 * rule in an earlier table), so a free-text column can be searched for exactly those: a name that a regex or a
 * dictionary does not know is still caught because the `users` table said it is a name. In memory only, never
 * written anywhere, and gone with the policy.
 *
 * Matching is whole words, ignoring case. The index is keyed by the first word of a value, so a search costs
 * about one lookup per word of the text however many values are held.
 */
export class KnownValues {
  private readonly byFirst = new Map<string, Known[]>();
  private readonly seen = new Set<string>();
  private count = 0;

  get size(): number {
    return this.count;
  }

  add(label: DetectorLabel, value: unknown): void {
    if (typeof value !== 'string') return;
    const text = value.trim().replace(EDGE, '').toLowerCase();
    if ([...text].length < MIN_KNOWN_LENGTH) return;
    const id = `${label}\0${text}`;
    if (this.seen.has(id)) return;
    if (this.count >= MAX_KNOWN_VALUES) {
      throw new IoError(`the run holds more than ${MAX_KNOWN_VALUES} known values for the scrub rule: scrub fewer columns with "known", or leave "known" off`);
    }
    const first = /[\p{L}\p{N}]+/u.exec(text)?.[0];
    if (!first) return;
    this.seen.add(id);
    this.count++;
    const list = this.byFirst.get(first);
    if (list) list.push({ text, label, raw: value });
    else this.byFirst.set(first, [{ text, label, raw: value }]);
  }

  /** Every place in `text` where a known value stands as whole words. Overlaps are left for the caller to merge. */
  find(text: string): KnownSpan[] {
    if (this.count === 0) return [];
    const lower = text.toLowerCase();
    // Lower-casing can change the length of an odd character; then the lower-cased copy cannot be indexed like the text.
    const same = lower.length === text.length;
    const out: KnownSpan[] = [];
    for (const m of text.matchAll(TOKEN)) {
      const start = m.index;
      if (isWord(text[start - 1])) continue;
      const candidates = this.byFirst.get((same ? lower.slice(start, start + m[0].length) : m[0].toLowerCase()));
      if (!candidates) continue;
      for (const k of candidates) {
        const end = start + k.text.length;
        if (end > text.length) continue;
        if (isWord(text[end])) continue;
        const slice = same ? lower.slice(start, end) : text.slice(start, end).toLowerCase();
        if (slice === k.text) out.push({ start, end, label: k.label, value: k.raw });
      }
    }
    return out;
  }
}
