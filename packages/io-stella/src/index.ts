import { stellaDetector } from './detector.js';

export { createStellaDetector, stellaDetector, checkPlatform, languageOf, StellaError, STELLA_LANGUAGES, type Platform, type StellaConfig, type StellaModule, type StellaOptions, type StellaPipeline } from './detector.js';
export { mapLabel, STELLA_LABELS } from './labels.js';

/**
 * pf loads this when `@pulpfixer/io-stella` is installed (`pf plugin install io-stella`) and registers the
 * `stella` text detector: the `scrub` anonymization rule can then use `"detector": "stella"`.
 * `api: 3` is what a plugin that brings text detectors declares.
 */
export default {
  name: 'io-stella',
  summary: 'stella/anonymize as a text detector for the scrub anonymization rule',
  api: 3,
  commands: [],
  textDetectors: [stellaDetector],
};
