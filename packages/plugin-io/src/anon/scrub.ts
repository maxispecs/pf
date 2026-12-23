import type { DetectorLabel, PreparedDetector, TextDetector, TextSpan } from '@pulpfixer/kit/text-detector';

/**
 * Merge spans that overlap into one that covers all of them, so no character of a finding is left behind
 * (dropping the shorter of two overlapping spans would leave the part of it that sticks out). The merged span
 * takes the label of the longest member; on a tie the first one. Spans that only touch stay separate.
 */
export function mergeSpans(spans: readonly (TextSpan & { value?: string })[]): (TextSpan & { value?: string })[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: (TextSpan & { value?: string })[] = [];
  let group: (TextSpan & { value?: string })[] = [];
  let end = -1;
  const flush = (): void => {
    if (!group.length) return;
    const longest = group.reduce((best, s) => {
      const longer = s.end - s.start - (best.end - best.start);
      return longer > 0 || (longer === 0 && best.value === undefined && s.value !== undefined) ? s : best;
    });
    // a `value` (what a column held) only survives when its span is the whole merged span
    const whole = longest.value !== undefined && longest.start === group[0]!.start && longest.end === end;
    out.push({ start: group[0]!.start, end, label: longest.label, ...(whole ? { value: longest.value } : {}) });
    group = [];
  };
  for (const s of sorted) {
    if (group.length && s.start >= end) flush();
    group.push(s);
    end = group.length === 1 ? s.end : Math.max(end, s.end);
  }
  flush();
  return out;
}

/** Replace each span (already merged, sorted, checked) with what `replacement` returns for its text (or for the `value` a known span carries). */
export function replaceSpans(text: string, spans: readonly (TextSpan & { value?: string })[], replacement: (piece: string, label: DetectorLabel) => string): string {
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start) + replacement(s.value ?? text.slice(s.start, s.end), s.label);
    at = s.end;
  }
  return out + text.slice(at);
}

// ---- the built-in detector ----

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/giu;
const IPV4 = /(?<!\d)(?<!\d\.)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\d)(?!\.\d)/g;
const IPV6 = /(?<![\p{L}\p{N}:])(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}(?::[0-9a-f]{1,4})*(?![\p{L}\p{N}:])/giu;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
const CARD = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
const PHONE = /(?<![\p{L}\p{N}.])\+?\(?\d[\d ()./-]{5,}\d(?![\p{L}\p{N}])/gu;

const digitsOf = (s: string): string => s.replace(/\D/g, '');

/** ISO 13616 check: the rearranged IBAN as a number is 1 modulo 97. */
export function ibanValid(raw: string): boolean {
  const s = raw.replace(/ /g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= '0' && ch <= '9' ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

/** Luhn check for card numbers. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function phoneLooksReal(candidate: string): boolean {
  const digits = digitsOf(candidate).length;
  if (digits < 7 || digits > 15) return false;
  // a bare run of digits with no sign or separator is an id or an amount, not a phone number
  if (!/^\+|[ ()./-]/.test(candidate.trim())) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(candidate.trim())) return false; // an IPv4 address
  if (/^\d{4}-\d{2}-\d{2}$/.test(candidate.trim())) return false; // a date
  if (/^\d+[./-]\d+$/.test(candidate.trim()) && digits < 9) return false; // a ratio or a short range
  return true;
}

function find(text: string, re: RegExp, label: DetectorLabel, accept?: (m: string) => boolean): TextSpan[] {
  const out: TextSpan[] = [];
  for (const m of text.matchAll(re)) {
    if (accept && !accept(m[0])) continue;
    out.push({ start: m.index, end: m.index + m[0].length, label });
  }
  return out;
}

/** What the built-in detector finds, without any dictionary: the identifiers whose shape settles it. */
export function detectShapes(text: string): TextSpan[] {
  return [
    ...find(text, EMAIL, 'email'),
    ...find(text, URL_RE, 'url'),
    ...find(text, IPV4, 'ip'),
    ...find(text, IPV6, 'ip', (m) => m.includes(':') && /[0-9a-f]/i.test(m) && m.split(':').length >= 3),
    ...find(text, IBAN, 'iban', ibanValid),
    ...find(text, CARD, 'card', (m) => {
      const d = digitsOf(m);
      return d.length >= 13 && d.length <= 19 && luhnValid(d);
    }),
    ...find(text, PHONE, 'phone', phoneLooksReal),
  ];
}

/**
 * The detector that needs nothing installed: emails, URLs, IP addresses, IBANs (checksum verified), card numbers
 * (Luhn verified) and phone numbers. It does **not** find names or addresses by itself: that takes a
 * dictionary (install `@pulpfixer/io-stella`) or the `known` option of `scrub`, which looks for the names and
 * emails the earlier tables already showed.
 */
export const builtinDetector: TextDetector<Record<string, never>> = {
  id: 'builtin',
  label: 'Built-in patterns',
  describe: () => 'built-in patterns (email, url, ip, iban, card, phone)',
  async prepare(): Promise<PreparedDetector> {
    return { detect: detectShapes, close: () => undefined };
  },
};
