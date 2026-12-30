import fs from 'node:fs';
import path from 'node:path';
import { checkHeader, checkKeys, isObject, needString, optString, SpecError, type Obj } from '@pulpfixer/plugin-io/api';

/**
 * The project document, `anon.project.json`: which connections the project talks to, which jobs it has (one
 * mxspec spec applied to one table or file, from one end to another) and which sets of jobs run together.
 *
 * It follows the mxspec principles: data, never code; strict keys with a guess for a typo; errors that start
 * with the JSON path and never hold a data value; a `kind` and a `version`; and no secrets. A connection
 * only *names* what pf already knows (a `pf db` connection, an AWS profile): passwords and keys never
 * live here.
 */

export const PROJECT_KIND = 'anonymization-project';
export const PROJECT_VERSION = 1;
export const PROJECT_FILE = 'anon.project.json';
const MAX_PROJECT_BYTES = 1024 * 1024;

export interface DbConnection {
  type: 'db';
  /** The `pf db` connection (`pf db add <name>`). */
  connection: string;
}
export interface S3Connection {
  type: 's3';
  bucket: string;
  /** Every key of an end on this connection starts with it (`anon/`). */
  prefix?: string;
  region?: string;
  /** An AWS profile name. */
  profile?: string;
  /** An S3-compatible endpoint (`http://localhost:9000` for MinIO). */
  endpoint?: string;
}
export interface FileConnection {
  type: 'file';
  /** A folder inside the project. */
  dir: string;
}
export type Connection = DbConnection | S3Connection | FileConnection;

export interface End {
  connection: string;
  /** db: the table (default: the job's table). */
  table?: string;
  /** s3, file: the object or file. */
  key?: string;
  /** s3 input: every object under it. */
  prefix?: string;
  suffix?: string;
  /** The file adapter for the object (`csv`, `json`, ...) when its name does not say. */
  format?: string;
  options?: Record<string, unknown>;
  /** An output: `create` (default) never replaces what exists, `overwrite` does. */
  mode?: 'create' | 'overwrite';
}

/** A job that copies data: one mxspec spec applied to one table or file, from one end to another. */
export interface DataJob {
  id: string;
  summary?: string;
  /** The mxspec file, relative to the project. */
  spec: string;
  /**
   * For an anonymization policy: which of its tables this job copies, in this order. A job that has more than
   * one table names `{table}` in its ends. A `scrub` rule with `known` learns values from the earlier tables
   * of the same process, so tables that depend on each other belong in one job.
   */
  tables?: string[];
  from: End;
  to: End;
}

/**
 * A job that runs another `pf` command in the project folder (`"pf": ["excel-pack", "build"]`): a step that is not
 * a copy, such as packing the anonymized files for delivery. pf runs it with no shell, and its progress comes up
 * into the run view. It writes (so a run asks first) unless `"writes": false`. Under `--dry-run` it is skipped
 * unless `"dry": true` says the command takes `--dry-run`; `"yes": true` adds `--yes` (the run already asked).
 */
export interface PfJob {
  id: string;
  summary?: string;
  pf: string[];
  writes: boolean;
  dry: boolean;
  yes: boolean;
}

export type Job = DataJob | PfJob;

export const isPfJob = (job: Job): job is PfJob => 'pf' in job;

/** One stage of a set: the jobs run in parallel, and a stage starts when the one before it has worked. */
export interface SetStage {
  /** Names the stage for `--from` / `--only` and in the run view. `stage-1`, `stage-2`, ... for a plain list. */
  id: string;
  /** Shown in the run view (the id when absent). */
  label?: string;
  jobs: string[];
}

export interface JobSet {
  summary?: string;
  stages: SetStage[];
}

export interface Project {
  /** The folder holding `anon.project.json`. */
  root: string;
  description?: string;
  connections: Record<string, Connection>;
  jobs: Record<string, Job>;
  sets: Record<string, JobSet>;
}

const NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const DB_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.@:+=,-]{0,127}$/;
const TABLE = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/;
const FORMAT = /^[a-z][a-z0-9-]*$/;

const at = (p: string, key: string): string => (p ? `${p}.${key}` : key);

/** A relative path inside the project: no `..`, nothing absolute, no backslash, no empty segment. */
function relPath(v: unknown, p: string, what: string): string {
  if (typeof v !== 'string' || v === '') throw new SpecError(p, `${what} must be a non-empty text`);
  if (path.isAbsolute(v) || v.startsWith('~') || v.includes('\\') || v.includes('\0')) throw new SpecError(p, `${what} must be a relative path inside the project (no absolute path, no backslash)`);
  const parts = v.split('/');
  if (parts.some((s, i) => s === '..' || s === '.' || (s === '' && i < parts.length - 1))) throw new SpecError(p, `${what} must not contain "..", "." or empty segments`);
  return v;
}

function matches(v: unknown, re: RegExp, p: string, what: string): string {
  if (typeof v !== 'string' || !re.test(v)) throw new SpecError(p, `${what} is not valid${typeof v === 'string' ? ` ("${v}")` : ''}`);
  return v;
}

function parseConnection(v: unknown, p: string): Connection {
  if (!isObject(v)) throw new SpecError(p, 'a connection is an object with a "type"');
  const type = needString(v, 'type', p);
  if (type === 'db') {
    checkKeys(v, ['type', 'connection'], p);
    return { type, connection: matches(needString(v, 'connection', p), DB_NAME, at(p, 'connection'), 'the pf db connection name') };
  }
  if (type === 's3') {
    checkKeys(v, ['type', 'bucket', 'prefix', 'region', 'profile', 'endpoint'], p);
    const out: S3Connection = { type, bucket: matches(needString(v, 'bucket', p), BUCKET, at(p, 'bucket'), 'the bucket name') };
    const prefix = optString(v, 'prefix', p);
    if (prefix !== undefined) {
      if (prefix.startsWith('/') || !prefix.endsWith('/') || prefix.includes('//') || prefix.split('/').includes('..')) throw new SpecError(at(p, 'prefix'), 'must be a folder-like prefix: no leading "/", no "..", and ending in "/" (for example "anon/")');
      out.prefix = prefix;
    }
    const region = optString(v, 'region', p);
    if (region !== undefined) out.region = matches(region, REGION, at(p, 'region'), 'the region');
    const profile = optString(v, 'profile', p);
    if (profile !== undefined) out.profile = matches(profile, PROFILE, at(p, 'profile'), 'the AWS profile name');
    const endpoint = optString(v, 'endpoint', p);
    if (endpoint !== undefined) out.endpoint = endpoint;
    return out;
  }
  if (type === 'file') {
    checkKeys(v, ['type', 'dir'], p);
    return { type, dir: relPath(v.dir, at(p, 'dir'), 'dir') };
  }
  throw new SpecError(at(p, 'type'), `must be "db", "s3" or "file" (got "${type}")`);
}

const PLACEHOLDER = /\{([^{}]*)\}/g;

/** `{table}` is the only placeholder, and only in a job that names a table. */
function checkPlaceholders(value: string, p: string, hasTable: boolean): void {
  for (const m of value.matchAll(PLACEHOLDER)) {
    if (m[1] !== 'table') throw new SpecError(p, `unknown placeholder {${m[1]}}: the only one is {table}`);
    if (!hasTable) throw new SpecError(p, '{table} needs the job to name a table');
  }
  if (value.replace(PLACEHOLDER, '').match(/[{}]/)) throw new SpecError(p, 'has a stray brace: write {table} for the table name');
}

const END_KEYS: Record<Connection['type'], readonly string[]> = {
  db: ['connection', 'table'],
  s3: ['connection', 'key', 'prefix', 'suffix', 'format', 'options', 'mode'],
  file: ['connection', 'key', 'format', 'options', 'mode'],
};

function parseEnd(v: unknown, p: string, role: 'from' | 'to', connections: Record<string, Connection>, tables: string[] | undefined): End {
  const hasTable = tables !== undefined;
  const many = (tables?.length ?? 0) > 1;
  if (!isObject(v)) throw new SpecError(p, 'is an object naming a connection and what to read or write there');
  const name = needString(v, 'connection', p);
  const conn = Object.hasOwn(connections, name) ? connections[name] : undefined;
  if (!conn) throw new SpecError(at(p, 'connection'), `"${name}" is not one of the connections (${Object.keys(connections).join(', ')})`);
  checkKeys(v, END_KEYS[conn.type], p);
  const end: End = { connection: name };
  const text = (key: keyof End): string | undefined => {
    const value = optString(v, key, p);
    if (value === undefined) return undefined;
    checkPlaceholders(value, at(p, key), hasTable);
    return value;
  };
  const table = text('table');
  if (table !== undefined) {
    if (table !== '{table}') matches(table, TABLE, at(p, 'table'), 'the table name');
    end.table = table;
  }
  for (const k of ['key', 'prefix'] as const) {
    const value = text(k);
    if (value === undefined) continue;
    relPath(value.replace(PLACEHOLDER, 'x'), at(p, k), k);
    end[k] = value;
  }
  const suffix = text('suffix');
  if (suffix !== undefined) end.suffix = suffix;
  const format = optString(v, 'format', p);
  if (format !== undefined) end.format = matches(format, FORMAT, at(p, 'format'), 'the format');
  if (v.options !== undefined) {
    if (!isObject(v.options)) throw new SpecError(at(p, 'options'), 'must be an object (the options of the file adapter, for example { "delimiter": ";" })');
    if (Object.hasOwn(v.options, 'path')) throw new SpecError(at(p, 'options.path'), 'may not be set: the key is the file');
    end.options = v.options;
  }
  const mode = optString(v, 'mode', p);
  if (mode !== undefined) {
    if (role !== 'to') throw new SpecError(at(p, 'mode'), 'belongs to an output (to), not an input');
    if (mode !== 'create' && mode !== 'overwrite') throw new SpecError(at(p, 'mode'), `must be "create" or "overwrite" (got "${mode}")`);
    end.mode = mode;
  }
  if (role === 'to' && (end.prefix !== undefined || end.suffix !== undefined)) throw new SpecError(at(p, end.prefix !== undefined ? 'prefix' : 'suffix'), 'belongs to an input: an output is one object, give "key"');

  const needsPlaceholder = (value: string | undefined, key: string): void => {
    if (many && value !== undefined && !value.includes('{table}')) throw new SpecError(at(p, key), 'must contain {table}: the job copies several tables, and each needs its own place');
  };
  if (conn.type === 'db') {
    if (end.table === undefined && !hasTable) throw new SpecError(p, 'needs "table" (the job names no tables to default to)');
    needsPlaceholder(end.table, 'table');
  } else {
    needsPlaceholder(end.key, 'key');
    needsPlaceholder(end.prefix, 'prefix');
    const hasKey = end.key !== undefined;
    const hasPrefix = end.prefix !== undefined;
    if (role === 'to' && !hasKey) throw new SpecError(p, 'needs "key": the object or file to write');
    if (role === 'from' && hasKey === hasPrefix) throw new SpecError(p, `needs exactly one of "key" and "prefix"${conn.type === 'file' ? '' : ' (a prefix reads every object under it)'}`);
    if (conn.type === 'file' && hasPrefix) throw new SpecError(at(p, 'prefix'), 'is for s3; a file connection reads one file, give "key"');
    if (end.suffix !== undefined && !hasPrefix) throw new SpecError(at(p, 'suffix'), 'goes with "prefix"');
  }
  return end;
}

const JOB_KEYS = ['summary', 'spec', 'tables', 'from', 'to'] as const;
const PF_JOB_KEYS = ['summary', 'pf', 'writes', 'dry', 'yes'] as const;
const MAX_PF_WORDS = 32;

function parsePfJob(id: string, v: Obj, p: string): PfJob {
  checkKeys(v, PF_JOB_KEYS, p);
  const words = v.pf;
  if (!Array.isArray(words) || words.length === 0 || words.length > MAX_PF_WORDS) throw new SpecError(at(p, 'pf'), `must be the words after "pf", a list of 1 to ${MAX_PF_WORDS} texts (for example ["excel-pack", "build"])`);
  const pf = words.map((w: unknown, i: number) => {
    if (typeof w !== 'string' || w === '' || /[\u0000-\u001f]/.test(w)) throw new SpecError(`${at(p, 'pf')}[${i}]`, 'must be a non-empty text without control characters');
    return w;
  });
  const flag = (key: 'writes' | 'dry' | 'yes', fallback: boolean): boolean => {
    const value = v[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new SpecError(at(p, key), 'must be true or false');
    return value;
  };
  const job: PfJob = { id, pf, writes: flag('writes', true), dry: flag('dry', false), yes: flag('yes', false) };
  const summary = optString(v, 'summary', p);
  if (summary !== undefined) job.summary = summary;
  return job;
}

function parseJob(id: string, v: unknown, p: string, connections: Record<string, Connection>): Job {
  if (!isObject(v)) throw new SpecError(p, 'a job is an object with "spec", "from" and "to" (or "pf" for a pf command)');
  if (v.pf !== undefined) return parsePfJob(id, v, p);
  checkKeys(v, JOB_KEYS, p);
  const spec = relPath(needString(v, 'spec', p), at(p, 'spec'), 'spec');
  if (!spec.endsWith('.mxspec.json')) throw new SpecError(at(p, 'spec'), 'must be an mxspec file named <name>.mxspec.json');
  let tables: string[] | undefined;
  if (v.tables !== undefined) {
    if (!Array.isArray(v.tables) || v.tables.length === 0) throw new SpecError(at(p, 'tables'), 'must be a non-empty list of table names');
    tables = v.tables.map((t: unknown, i: number) => matches(t, TABLE, `${at(p, 'tables')}[${i}]`, 'the table name'));
    if (new Set(tables.map((t) => t.toLowerCase())).size !== tables.length) throw new SpecError(at(p, 'tables'), 'names a table twice');
  }
  const job: DataJob = { id, spec, ...(tables ? { tables } : {}), from: parseEnd(v.from, at(p, 'from'), 'from', connections, tables), to: parseEnd(v.to, at(p, 'to'), 'to', connections, tables) };
  const summary = optString(v, 'summary', p);
  if (summary !== undefined) job.summary = summary;
  return job;
}

/** What an end reads or writes, as one line without secrets (`db prod: users`, `s3 exports: anon/users.csv`). */
export function describeEnd(project: Pick<Project, 'connections'>, end: End, table?: string): string {
  const conn = project.connections[end.connection]!;
  const fill = (s: string): string => s.replace(/\{table\}/g, table ?? '{table}');
  if (conn.type === 'db') return `db ${end.connection}: ${fill(end.table ?? table ?? '?')}`;
  const base = conn.type === 's3' ? (conn.prefix ?? '') : `${conn.dir}/`;
  const what = end.key !== undefined ? fill(end.key) : `${fill(end.prefix ?? '')}*${end.suffix ? fill(end.suffix) : ''}`;
  return `${conn.type} ${end.connection}: ${base}${what}`;
}

interface Place {
  kind: Connection['type'];
  connection: string;
  place: string;
  prefix: boolean;
}

/** The places an end touches, one per table of the job (a job without tables touches one). */
function places(project: Pick<Project, 'connections'>, job: DataJob, end: End): Place[] {
  const conn = project.connections[end.connection]!;
  return (job.tables ?? [undefined]).map((table) => {
    const fill = (s: string): string => s.replace(/\{table\}/g, table ?? '');
    if (conn.type === 'db') return { kind: 'db', connection: conn.connection, place: fill(end.table ?? table ?? '').toLowerCase(), prefix: false };
    const base = conn.type === 's3' ? `${conn.bucket}/${conn.prefix ?? ''}` : `${conn.dir}/`;
    return { kind: conn.type, connection: conn.type === 's3' ? `${conn.bucket}@${conn.endpoint ?? ''}` : '', place: `${base}${fill(end.key ?? end.prefix ?? '')}`, prefix: end.key === undefined };
  });
}

/** Does this job write where it reads? (a policy that overwrote its own input would replace real data with fakes) */
function sameEnds(project: Project, job: DataJob): string | undefined {
  const from = places(project, job, job.from);
  const to = places(project, job, job.to);
  for (const a of from) {
    for (const b of to) {
      if (a.kind !== b.kind || a.connection !== b.connection) continue;
      if (a.kind === 'db') return `the database connection ${a.connection}`;
      if (a.prefix ? b.place.startsWith(a.place) : a.place === b.place) return b.place;
    }
  }
  return undefined;
}

function wire(project: Project): void {
  for (const job of Object.values(project.jobs)) {
    if (isPfJob(job)) continue;
    const same = sameEnds(project, job);
    if (same) throw new SpecError(`jobs.${job.id}`, `reads from and writes to the same place (${same}): that would overwrite the real data with fakes. Write to another database, bucket or folder`);
  }
  for (const [name, set] of Object.entries(project.sets)) {
    set.stages.forEach((stage, i) => {
      const seen = new Map<string, string>();
      for (const id of stage.jobs) {
        const job = project.jobs[id]!;
        if (isPfJob(job)) continue;
        for (const t of places(project, job, job.to)) {
          const key = `${t.kind}|${t.connection}|${t.place}`;
          const other = seen.get(key);
          if (other) throw new SpecError(`sets.${name}.stages[${i}]`, `jobs "${other}" and "${id}" run in parallel and write the same place (${t.place}): put one of them in a later stage`);
          seen.set(key, id);
        }
      }
    });
  }
}

const STAGE_KEYS = ['id', 'label', 'jobs'] as const;

function parseSets(v: unknown, jobs: Record<string, Job>): Record<string, JobSet> {
  if (!isObject(v) || Object.keys(v).length === 0) throw new SpecError('sets', 'must name at least one set: an object of set name to { "stages": [[job ids]] }');
  const sets: Record<string, JobSet> = {};
  for (const [name, raw] of Object.entries(v)) {
    const p = `sets.${name}`;
    matches(name, NAME, p, 'the set name');
    if (!isObject(raw)) throw new SpecError(p, 'a set is an object with "stages"');
    checkKeys(raw, ['summary', 'stages'], p);
    if (!Array.isArray(raw.stages) || raw.stages.length === 0) throw new SpecError(at(p, 'stages'), 'must be a list of stages: each a list of job ids that may run in parallel, or { "id", "label", "jobs" }');
    const used = new Set<string>();
    const ids = new Set<string>();
    const jobList = (list: unknown, sp: string): string[] => {
      if (!Array.isArray(list) || list.length === 0) throw new SpecError(sp, 'a stage is a non-empty list of job ids');
      return list.map((id: unknown, j: number) => {
        if (typeof id !== 'string' || !Object.hasOwn(jobs, id)) throw new SpecError(`${sp}[${j}]`, `${typeof id === 'string' ? `"${id}"` : 'this'} is not one of the jobs (${Object.keys(jobs).join(', ')})`);
        if (used.has(id)) throw new SpecError(`${sp}[${j}]`, `job "${id}" is in this set twice`);
        used.add(id);
        return id;
      });
    };
    const stages = raw.stages.map((stage: unknown, i: number): SetStage => {
      const sp = `${at(p, 'stages')}[${i}]`;
      let result: SetStage;
      if (Array.isArray(stage)) {
        result = { id: `stage-${i + 1}`, jobs: jobList(stage, sp) };
      } else if (isObject(stage)) {
        checkKeys(stage, STAGE_KEYS, sp);
        const id = matches(needString(stage, 'id', sp), NAME, at(sp, 'id'), 'the stage id');
        const label = optString(stage, 'label', sp);
        if (label !== undefined && (label.trim() === '' || label.length > 80)) throw new SpecError(at(sp, 'label'), 'must be 1 to 80 characters');
        result = { id, ...(label !== undefined ? { label } : {}), jobs: jobList(stage.jobs, at(sp, 'jobs')) };
      } else {
        throw new SpecError(sp, 'a stage is a list of job ids, or { "id", "label", "jobs" }');
      }
      if (ids.has(result.id)) throw new SpecError(sp, `the stage id "${result.id}" is used twice in this set`);
      ids.add(result.id);
      return result;
    });
    const summary = optString(raw, 'summary', p);
    sets[name] = { ...(summary !== undefined ? { summary } : {}), stages };
  }
  return sets;
}

/** Parse and check the text of a project file. `root` is the folder it lives in. Errors start with `file`. */
export function parseProject(text: string, root: string, file = PROJECT_FILE): Project {
  try {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (e) {
      throw new SpecError('', `is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    const o: Obj = checkHeader(doc, PROJECT_KIND, ['connections', 'jobs', 'sets']);
    if (!isObject(o.connections) || Object.keys(o.connections).length === 0) throw new SpecError('connections', 'must name at least one connection: an object of name to { "type": "db" | "s3" | "file", ... }');
    const connections: Record<string, Connection> = {};
    for (const [name, raw] of Object.entries(o.connections)) {
      matches(name, NAME, `connections.${name}`, 'the connection name');
      connections[name] = parseConnection(raw, `connections.${name}`);
    }
    if (!isObject(o.jobs) || Object.keys(o.jobs).length === 0) throw new SpecError('jobs', 'must name at least one job: an object of job id to { "spec", "from", "to" }');
    const jobs: Record<string, Job> = {};
    for (const [id, raw] of Object.entries(o.jobs)) {
      matches(id, NAME, `jobs.${id}`, 'the job id');
      jobs[id] = parseJob(id, raw, `jobs.${id}`, connections);
    }
    const project: Project = { root, ...(typeof o.description === 'string' ? { description: o.description } : {}), connections, jobs, sets: parseSets(o.sets, jobs) };
    wire(project);
    return project;
  } catch (e) {
    if (e instanceof SpecError) {
      e.message = `${file}: ${e.message}`;
    }
    throw e;
  }
}

/** The project file in `dir` or the nearest folder above it. */
export function findProjectRoot(dir: string): string | null {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, PROJECT_FILE))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Read and check the project that `dir` is in. */
export function loadProject(dir: string): Project {
  const root = findProjectRoot(dir);
  if (!root) throw new Error(`no ${PROJECT_FILE} in ${dir} or any folder above it`);
  const file = path.join(root, PROJECT_FILE);
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`${PROJECT_FILE} is not a file`);
  if (st.size > MAX_PROJECT_BYTES) throw new Error(`${PROJECT_FILE} is larger than ${MAX_PROJECT_BYTES / 1024} KiB: it is a small file`);
  return parseProject(fs.readFileSync(file, 'utf8'), root);
}
