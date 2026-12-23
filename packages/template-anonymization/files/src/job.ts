import fs from 'node:fs';
import path from 'node:path';
import { dbSink, dbSource, sql } from '@pulpfixer/plugin-db/api';
import { ioRef, loadSpec, type AnonymizationSpec, type ConversionSpec, type IoRef, type PipeDef } from '@pulpfixer/plugin-io/api';
import { s3Sink, s3Source } from '@pulpfixer/plugin-s3/api';
import type { Connection, DataJob, End, Project } from './project.js';

/**
 * From the project's description of a job to the objects that run it: the spec is loaded (and checked
 * against the job), each end becomes an IO reference, and a policy's `pipe` or a conversion's `transform`
 * makes the pipe. Nothing here opens a connection or reads data.
 */

/** A problem with what a job points at (a missing spec, a table the policy does not have). */
export class JobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobError';
  }
}

/** A spec file of the project, read only when it is a regular file that stays inside the project. */
function specPath(project: Project, job: DataJob): string {
  const file = path.resolve(project.root, job.spec);
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    throw new JobError(`job ${job.id}: the spec ${job.spec} does not exist`);
  }
  const root = fs.realpathSync(project.root);
  if (real !== root && !real.startsWith(root + path.sep)) throw new JobError(`job ${job.id}: the spec ${job.spec} is outside the project`);
  return real;
}

/** Load the spec of a job and check it fits: a policy has the tables the job names, a conversion names none. */
export function loadJobSpec(project: Project, job: DataJob): AnonymizationSpec | ConversionSpec {
  const spec = loadSpec(specPath(project, job));
  if (spec.kind === 'anonymization') {
    if (!job.tables) throw new JobError(`job ${job.id}: ${job.spec} is an anonymization policy, so the job must say which of its tables it copies ("tables": [${spec.policy.tables.map((t) => `"${t}"`).join(', ')}])`);
    for (const t of job.tables) {
      if (!spec.policy.tables.includes(t)) {
        throw new JobError(`job ${job.id}: ${job.spec} has no table "${t}"${spec.policy.skipped.includes(t) ? ' that is copied (the policy skips it)' : ''}. Tables: ${spec.policy.tables.join(', ')}`);
      }
    }
  } else if (job.tables) {
    throw new JobError(`job ${job.id}: ${job.spec} is a conversion, which has no tables: remove "tables" from the job`);
  }
  return spec;
}

const fill = (text: string, table: string | undefined): string => text.replace(/\{table\}/g, table ?? '');

/** The file adapter for a local file: by `format`, else by extension. */
const FILE_FORMATS: Record<string, { adapter: string; options?: Record<string, unknown> }> = {
  '.csv': { adapter: 'csv' },
  '.tsv': { adapter: 'csv', options: { delimiter: '\t' } },
  '.json': { adapter: 'json' },
  '.jsonl': { adapter: 'json' },
  '.ndjson': { adapter: 'json' },
  '.xlsx': { adapter: 'excel' },
};

function filePath(conn: Extract<Connection, { type: 'file' }>, project: Project, key: string): string {
  const dir = path.resolve(project.root, conn.dir);
  const file = path.resolve(dir, key);
  if (file !== dir && !file.startsWith(dir + path.sep)) throw new JobError(`"${key}" is outside the folder ${conn.dir}`);
  return file;
}

/** What one end of a job is, for one table (or none, for a conversion). */
export function endRef(project: Project, role: 'from' | 'to', end: End, table?: string): IoRef {
  const conn = project.connections[end.connection]!;
  if (conn.type === 'db') {
    const name = fill(end.table ?? table ?? '', table);
    return role === 'from' ? dbSource({ connection: conn.connection, query: sql`SELECT * FROM ${sql.id(name)}` }) : dbSink({ connection: conn.connection, table: name });
  }
  if (conn.type === 's3') {
    const common = {
      bucket: conn.bucket,
      ...(conn.region !== undefined ? { region: conn.region } : {}),
      ...(conn.profile !== undefined ? { profile: conn.profile } : {}),
      ...(conn.endpoint !== undefined ? { endpoint: conn.endpoint } : {}),
      ...(end.format !== undefined ? { format: end.format } : {}),
      ...(end.options !== undefined ? { options: end.options } : {}),
    };
    const base = conn.prefix ?? '';
    if (role === 'to') return s3Sink({ ...common, key: base + fill(end.key!, table), ...(end.mode !== undefined ? { mode: end.mode } : {}) });
    return s3Source({ ...common, ...(end.key !== undefined ? { key: base + fill(end.key, table) } : { prefix: base + fill(end.prefix!, table) }), ...(end.suffix !== undefined ? { suffix: fill(end.suffix, table) } : {}) });
  }
  const key = fill(end.key!, table);
  const file = filePath(conn, project, key);
  const known = end.format !== undefined ? { adapter: end.format } : FILE_FORMATS[path.extname(key).toLowerCase()];
  if (!known) throw new JobError(`cannot tell the format of "${key}" from its name: set "format" (csv, json, excel)`);
  const options = { ...(end.format === undefined ? ((known as { options?: Record<string, unknown> }).options ?? {}) : {}), ...(end.options ?? {}) };
  return role === 'to' ? ioRef(known.adapter, { ...options, path: file, mode: end.mode ?? 'create' }) : ioRef(known.adapter, { ...options, path: file });
}

/** The pipe a job runs, and the flags that choose its tables. */
export function jobPipe(project: Project, job: DataJob): { def: PipeDef; args: string[] } {
  const spec = loadJobSpec(project, job);
  const summary = job.summary ?? `${job.id}: ${job.spec}`;
  if (spec.kind === 'anonymization') {
    const def = spec.policy.pipe({
      summary,
      from: (table) => endRef(project, 'from', job.from, table),
      to: (table) => endRef(project, 'to', job.to, table),
    });
    return { def, args: ['--tables', job.tables!.join(',')] };
  }
  return { def: { summary, inputs: { source: endRef(project, 'from', job.from) }, outputs: { target: endRef(project, 'to', job.to) }, transform: spec.converter }, args: [] };
}

/** Make the folders a job writes local files into (a file sink does not create its folder). Not run for a dry run. */
export function ensureOutputDirs(project: Project, job: DataJob): void {
  const conn = project.connections[job.to.connection]!;
  if (conn.type !== 'file') return;
  for (const table of job.tables ?? [undefined]) {
    const file = filePath(conn, project, fill(job.to.key!, table));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
}
