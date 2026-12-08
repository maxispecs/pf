import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IoError } from '../errors.js';
import { anonymizationFromJson, type AnonymizationSpec } from './anonymization.js';
import { isObject, MXSPEC_NAME, SpecError, type SpecOptions } from './common.js';
import { conversionFromJson, type ConversionSpec } from './conversion.js';

/** The largest mxspec file pf reads. */
export const MAX_SPEC_BYTES = 1024 * 1024;

export type LoadedSpec = ConversionSpec | AnonymizationSpec;

/** Parse the text of a spec and build what its `kind` says. `name` (a file name) starts the error messages. */
export function parseSpec(text: string, options: SpecOptions = {}, name = 'spec'): LoadedSpec {
  try {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (e) {
      throw new SpecError('', `is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    const kind = isObject(doc) ? doc.kind : undefined;
    if (kind === 'conversion') return conversionFromJson(doc, options);
    if (kind === 'anonymization') return anonymizationFromJson(doc, options);
    throw new SpecError('kind', `must be "conversion" or "anonymization" (an ${MXSPEC_NAME} document is one of the two)`);
  } catch (e) {
    if (e instanceof IoError) throw new IoError(`${name}: ${e.message}`, e.hint);
    throw e;
  }
}

/** Read an mxspec file (at most 1 MiB, a regular file) and build it. */
export function loadSpec(source: string | URL, options: SpecOptions = {}): LoadedSpec {
  const file = source instanceof URL ? fileURLToPath(source) : path.resolve(source);
  const name = path.basename(file);
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new IoError(`${name} is not a file`);
    if (st.size > MAX_SPEC_BYTES) throw new IoError(`${name} is larger than ${MAX_SPEC_BYTES / 1024} KiB: a spec is a small file`);
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e instanceof IoError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new IoError(code === 'ENOENT' ? `the spec file ${file} does not exist` : `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseSpec(text, options, name);
}

/** Like `loadSpec`, for a file that must be a conversion. */
export function loadConversion(source: string | URL, options: SpecOptions = {}): ConversionSpec {
  const s = loadSpec(source, options);
  if (s.kind !== 'conversion') throw new IoError(`${source instanceof URL ? source.pathname : source} is an ${s.kind} spec, not a conversion`);
  return s;
}

/** Like `loadSpec`, for a file that must be an anonymization policy. */
export function loadAnonymization(source: string | URL, options: SpecOptions = {}): AnonymizationSpec {
  const s = loadSpec(source, options);
  if (s.kind !== 'anonymization') throw new IoError(`${source instanceof URL ? source.pathname : source} is a ${s.kind} spec, not an anonymization policy`);
  return s;
}
