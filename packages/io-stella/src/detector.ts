import type { PreparedDetector, TextDetector, TextSpan } from '@pulpfixer/kit/text-detector';
import { mapLabel } from './labels.js';

/** The language codes `@stll/anonymize` accepts, plus `all`. */
export const STELLA_LANGUAGES = ['cs', 'de', 'en', 'es', 'fr', 'hu', 'it', 'lv', 'pl', 'pt-br', 'ro', 'sk', 'sv'] as const;

export interface StellaConfig {
  /** One language code, a list of them, or `all` (the default). */
  language?: string | readonly string[];
}

/** What of stella's native pipeline this detector uses. Nothing else is ever called: no sessions, no maps, no archives. */
export interface StellaPipeline {
  redactText(text: string): { resolvedEntities?: ReadonlyArray<{ start: number; end: number; label: string }> };
}

export interface StellaModule {
  createPipeline(options: { language: string | string[] }): Promise<StellaPipeline>;
}

/** A failure with the command that fixes it. */
export class StellaError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'StellaError';
  }
}

export interface Platform {
  platform: string;
  arch: string;
  node: string;
  /** True on Linux with glibc; false on musl (Alpine). */
  glibc: boolean;
}

/** stella ships native binaries for macOS (arm64, x64), glibc Linux (arm64, x64) and Windows x64, and needs Node 20. */
export function checkPlatform(p: Platform): string | null {
  const major = Number(p.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 20) return `stella anonymize needs Node.js 20 or newer (this is ${p.node})`;
  const supported: Record<string, readonly string[]> = { darwin: ['arm64', 'x64'], linux: ['arm64', 'x64'], win32: ['x64'] };
  if (!supported[p.platform]?.includes(p.arch)) return `stella anonymize has no native build for ${p.platform} ${p.arch}`;
  if (p.platform === 'linux' && !p.glibc) return 'stella anonymize does not run on musl Linux (Alpine): use a glibc based system';
  return null;
}

function currentPlatform(): Platform {
  const report = process.platform === 'linux' ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined) : undefined;
  return { platform: process.platform, arch: process.arch, node: process.versions.node, glibc: process.platform !== 'linux' || Boolean(report?.header?.glibcVersionRuntime) };
}

/** The language option as stella wants it: a code, or a list. Throws for a code stella does not know. */
export function languageOf(config: StellaConfig | undefined): string | string[] {
  const raw = config?.language;
  if (raw === undefined) return 'all';
  const list = typeof raw === 'string' ? [raw] : [...raw];
  if (list.length === 0) throw new StellaError('stella: "language" must not be empty');
  for (const l of list) {
    if (l !== 'all' && !(STELLA_LANGUAGES as readonly string[]).includes(l)) throw new StellaError(`stella: unknown language "${String(l)}"`, `languages: ${STELLA_LANGUAGES.join(', ')}, all`);
  }
  if (list.includes('all')) {
    if (list.length > 1) throw new StellaError('stella: "all" cannot be combined with other languages');
    return 'all';
  }
  return typeof raw === 'string' ? raw : list;
}

export interface StellaOptions {
  /** Loads `@stll/anonymize` (replaced in tests). */
  load?: () => Promise<StellaModule>;
  /** The platform to check (replaced in tests). */
  platform?: () => Platform;
}

const SPECIFIER = '@stll/anonymize/native-node';

async function loadStella(): Promise<StellaModule> {
  try {
    // a variable specifier: the package is only needed when a policy uses this detector
    const specifier: string = SPECIFIER;
    return (await import(specifier)) as StellaModule;
  } catch (e) {
    throw new StellaError(`@stll/anonymize could not be loaded (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`, 'pf plugin install io-stella (this installs @stll/anonymize with it)');
  }
}

/**
 * stella/anonymize as a pf text detector. It only **finds** spans: `redactText` runs the deterministic pipeline
 * (regex, trigger phrases, deny lists, name corpus, coreference), and the `resolvedEntities` it reports are turned
 * into spans. Its placeholders and its redaction maps are thrown away, and sessions (which keep the original
 * values for restoring) are never created: the replacing is done by pf's keyed rules, so nothing is reversible.
 * Offsets are JavaScript string indexes in both.
 */
export function createStellaDetector(options: StellaOptions = {}): TextDetector<StellaConfig> {
  const load = options.load ?? loadStella;
  const platform = options.platform ?? currentPlatform;
  return {
    id: 'stella',
    label: 'stella anonymize',
    describe(config) {
      const language = languageOf(config);
      return `stella anonymize (${Array.isArray(language) ? language.join(', ') : language})`;
    },
    async prepare(config): Promise<PreparedDetector> {
      const language = languageOf(config);
      const unsupported = checkPlatform(platform());
      if (unsupported) throw new StellaError(unsupported);
      const stella = await load();
      let pipeline: StellaPipeline;
      try {
        pipeline = await stella.createPipeline({ language: Array.isArray(language) ? [...language] : language });
      } catch (e) {
        throw new StellaError(`stella could not prepare its pipeline: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
      }
      return {
        detect(text: string): TextSpan[] {
          const entities = pipeline.redactText(text).resolvedEntities ?? [];
          return entities.map((e) => ({ start: e.start, end: e.end, label: mapLabel(e.label) }));
        },
        close: () => undefined,
      };
    },
  };
}

export const stellaDetector = createStellaDetector();
