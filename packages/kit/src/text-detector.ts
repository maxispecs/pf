/**
 * The text detector contract. A detector finds personal data inside free text and says **where** (spans with
 * a label); it never rewrites anything. `@pulpfixer/plugin-io`'s `anon.scrub` rule takes the spans and
 * replaces each one through pf's own keyed rules, so a name found in a `notes` column becomes the same fake
 * as the same name in a `users.name` column, and nothing is reversible.
 *
 * A detector is built in (`builtin`, in plugin-io) or comes from a registry plugin (`@pulpfixer/io-stella`).
 * Every registry plugin is installed with its own copy of this package, so the registry lives on `globalThis`
 * under a symbol that every copy agrees on, like the IO adapter and database driver registries.
 */

/** Revision of this contract. A detector written for a newer one is refused by `validateTextDetector`. */
export const TEXT_DETECTOR_API = 1;

/**
 * What a span can be. A closed set, so a policy can say what happens to each kind and an unknown kind can
 * never slip through unnamed: a detector maps its own labels onto these (`other` when it has no better one).
 */
export const DETECTOR_LABELS = ['person', 'organization', 'email', 'phone', 'address', 'place', 'date', 'iban', 'account', 'card', 'id', 'ip', 'url', 'other'] as const;
export type DetectorLabel = (typeof DETECTOR_LABELS)[number];

export const isDetectorLabel = (v: unknown): v is DetectorLabel => typeof v === 'string' && (DETECTOR_LABELS as readonly string[]).includes(v);

/** One finding: `text.slice(start, end)`, in UTF-16 code units (JavaScript string indexes). */
export interface TextSpan {
  start: number;
  end: number;
  label: DetectorLabel;
}

/** A detector that is ready to read text. */
export interface PreparedDetector {
  /** Spans of personal data in `text`. They may overlap and come in any order; the caller checks them (`checkSpans`) and resolves overlaps. */
  detect(text: string): TextSpan[];
  close(): Promise<void> | void;
}

/** `config` is whatever the detector documents; it checks it. */
export interface TextDetector<C = unknown> {
  /** Short name used in policies, e.g. `builtin` or `stella`. */
  id: string;
  label: string;
  /** One safe line for lists and errors, e.g. `stella anonymize (en, cs)`. Never include secrets. */
  describe(config: C): string;
  /** Load what the detector needs (a model, a native library, dictionaries). Called once per run, before any row. Throw an error with a `hint` property when it cannot start. */
  prepare(config: C): Promise<PreparedDetector>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTextDetector = TextDetector<any>;

/**
 * Check what a detector returned for `text`, at the one boundary where a bad offset could leak or corrupt text:
 * every span must be whole numbers inside the text, start before end, with a known label, and must not cut a
 * surrogate pair in half. Returns the spans sorted, or throws a message that never contains the text.
 */
export function checkSpans(text: string, spans: unknown, detector = 'detector'): TextSpan[] {
  if (!Array.isArray(spans)) throw new Error(`${detector}: detect() must return an array of spans`);
  const out: TextSpan[] = [];
  for (const [i, s] of spans.entries()) {
    const span = s as Partial<TextSpan> | null;
    if (!span || typeof span !== 'object') throw new Error(`${detector}: span ${i + 1} is not an object`);
    const { start, end, label } = span;
    if (!Number.isInteger(start) || !Number.isInteger(end)) throw new Error(`${detector}: span ${i + 1} needs whole number offsets`);
    if (start! < 0 || end! > text.length || start! >= end!) throw new Error(`${detector}: span ${i + 1} (${String(start)}-${String(end)}) is outside the text or empty (the text has ${text.length} characters)`);
    if (!isDetectorLabel(label)) throw new Error(`${detector}: span ${i + 1} has the label "${String(label)}", which is not one of ${DETECTOR_LABELS.join(', ')}`);
    if (cutsPair(text, start!) || cutsPair(text, end!)) throw new Error(`${detector}: span ${i + 1} starts or ends inside a surrogate pair (offsets must be UTF-16 string indexes)`);
    out.push({ start: start!, end: end!, label });
  }
  return out.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** True when `at` falls between the two halves of a surrogate pair. */
function cutsPair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

const KEY = Symbol.for('pulpfixer.textdetector.v1');
interface Entry {
  detector: AnyTextDetector;
  origin: string;
}
type Registry = Map<string, Entry>;

function registry(): Registry {
  const g = globalThis as unknown as Record<symbol, Registry | undefined>;
  return (g[KEY] ??= new Map());
}

/** Make detectors known to every copy of the kit. A detector with the same id replaces the earlier one. `origin` is `built in` or `plugin io-foo`. */
export function registerTextDetectors(detectors: readonly AnyTextDetector[], origin = 'unknown'): void {
  for (const detector of detectors) registry().set(detector.id, { detector, origin });
}

export function textDetectors(): AnyTextDetector[] {
  return [...registry().values()].map((e) => e.detector).sort((a, b) => a.id.localeCompare(b.id));
}

export function textDetector(id: string): AnyTextDetector | undefined {
  return registry().get(id)?.detector;
}

export function textDetectorOrigin(id: string): string | undefined {
  return registry().get(id)?.origin;
}

/** Forget every detector (tests). */
export function clearTextDetectors(): void {
  registry().clear();
}

/** Check what a plugin exports as a text detector. Returns why it is unusable, or null. */
export function validateTextDetector(value: unknown): string | null {
  const d = value as Partial<AnyTextDetector> | null;
  if (!d || typeof d !== 'object') return 'a text detector must be an object';
  if (typeof d.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(d.id)) return 'a text detector needs a lowercase id';
  const at = `text detector "${d.id}"`;
  if (typeof d.label !== 'string' || !d.label) return `${at} needs a label`;
  if (typeof d.describe !== 'function') return `${at} needs describe()`;
  if (typeof d.prepare !== 'function') return `${at} needs prepare()`;
  return null;
}
