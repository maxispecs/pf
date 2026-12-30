/**
 * The API for pipe packages (`@pulpfixer/pipe-<name>`) and IO adapter add-ons (`@pulpfixer/io-<name>`):
 * declare inputs and outputs with the builders of an adapter (`dbSource`, `csvSink`, `memorySource`, ...),
 * couple them with `definePipes` and the chain helpers (`from`, `.map`, `.filter`, `.to`, ...).
 */
export { definePipes, pipeSpec, pipeUsage, type PipeDef, type PipePackage, type PipeRun, type SagaDef, type SagaStageDef, type SagaStepDef, type Transformed } from './define.js';
export { Flow, from, fromRows, concat, collect, count, DEFAULT_BATCH_SIZE, type FlowSource, type ToResult } from './flow.js';
export {
  convert,
  field,
  isConverter,
  ConvertError,
  Field,
  type Converted,
  type ConvertOptions,
  type ConvertSpec,
  type Converter,
  type DateFormat,
  type SpecValue,
} from './convert.js';
export { expr, compileFormula, FormulaError, FORMULA_FUNCTIONS, type Formula, type FormulaFunction, type FormulaOptions } from './formula/index.js';
export { conversionFromJson, CONVERSION_FIELD_KEYS, CONVERSION_TYPES, type ConversionSpec } from './spec/conversion.js';
export { ANON_RULE_INFO, anonymizationFromJson, ANON_RULE_NAMES, type AnonymizationSpec } from './spec/anonymization.js';
export { loadSpec, loadConversion, loadAnonymization, parseSpec, type LoadedSpec } from './spec/load.js';
export { MXSPEC_NAME, SpecError, type SpecOptions } from './spec/common.js';
// The checks mxspec documents are read with, for other declarative documents that follow the mxspec principles (strict keys with a did-you-mean, errors with the JSON path).
export { checkHeader, checkKeys, isObject, needString, optBool, optNumber, optString, SPEC_VERSION, type Obj } from './spec/common.js';
export { anon, isRule, SCRUB_DEFAULTS, type AnonRule, type CustomHelpers, type HashOptions, type KeyedOptions, type MaskOptions, type RuleContext, type ScrubOptions, type ShiftOptions } from './anon/rules.js';
export { builtinDetector, mergeSpans, replaceSpans } from './anon/scrub.js';
export { KnownValues } from './anon/known.js';
export { anonymization, type AnonPolicy, type AnonymizationOptions, type PolicyPipe, type TablePolicy } from './anon/policy.js';
export { createKey, importKey, listKeys, readKey, removeKey, fingerprint, keyEnvName, keysDir, type KeyInfo } from './anon/keys.js';
export { runPipe, type Handles, type PipeSpec, type RunOptions, type RunReport } from './run.js';
export { memoryAdapter, memorySource, memorySink, type MemoryConfig } from './adapters/memory.js';
export { stdoutAdapter, stdoutSink, STDOUT_FORMATS, type StdoutConfig, type StdoutFormat } from './adapters/stdout.js';
export { IoError, RunCancelled } from './errors.js';
export { parseParams, type ParamDef, type Params } from '@pulpfixer/kit/params';
export { ioRef, IO_API } from '@pulpfixer/kit/io';
export type { IoAdapter, IoContext, IoProgress, IoRef, IoSink, IoSource, Row, RowBatches } from '@pulpfixer/kit/io';
export type { RunEvent, RunMonitor, RunPhase } from '@pulpfixer/kit/run-monitor';
export { checkSpans, DETECTOR_LABELS, registerTextDetectors, textDetector, textDetectors, TEXT_DETECTOR_API } from '@pulpfixer/kit/text-detector';
export type { DetectorLabel, PreparedDetector, TextDetector, TextSpan } from '@pulpfixer/kit/text-detector';
