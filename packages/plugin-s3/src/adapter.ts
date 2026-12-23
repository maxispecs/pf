import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ioAdapter, ioRef, type IoAdapter, type IoContext, type IoRef, type IoSink, type IoSource, type Row, type RowBatches } from '@pulpfixer/kit/io';
import { S3Client } from './client.js';
import { cachedCredentials, checkProfileName } from './credentials.js';
import { checkBucket, checkKey, resolveRegion, S3Error } from './target.js';

/**
 * Amazon S3 (and S3-compatible stores) as rows. An object is a file in some format, so the adapter does
 * not parse anything itself: it moves the object between S3 and a private temporary file and hands the file
 * to the adapter for its format (`csv`, `json`, `excel`, `pdf`, found by the key's extension or named in
 * `format`), which already streams, checks and writes the way it does for a local file. `options` is that
 * adapter's own configuration (`delimiter`, `header`, `sheet`, ...).
 *
 * The temporary files live in a folder only this user can open and are removed when the end closes. Nothing
 * is uploaded unless the pipe worked, and a dry run uploads nothing. No keys in the configuration: credentials
 * come from the environment, the AWS profile or the aws CLI (SSO, assume-role).
 */

export const S3_MODES = ['create', 'overwrite'] as const;
export type S3Mode = (typeof S3_MODES)[number];

/** How many objects a prefix may hold, and how large one object may be, unless the config raises them. */
export const DEFAULT_MAX_OBJECTS = 10_000;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

interface S3Common {
  bucket: string;
  /** Default: `AWS_REGION`, then the profile's region. */
  region?: string;
  /** An AWS profile name (credentials are never in the configuration). */
  profile?: string;
  /** An S3-compatible endpoint (`https://...`, or `http://localhost:9000` for MinIO). */
  endpoint?: string;
  /** The adapter that reads or writes the file: `csv`, `json`, ... Default: from the key's extension. */
  format?: string;
  /** The configuration of that adapter, besides `path`. */
  options?: Record<string, unknown>;
}

export interface S3SourceConfig extends S3Common {
  /** One object. */
  key?: string;
  /** Every object under this prefix, in key order (one of `key` and `prefix`). */
  prefix?: string;
  /** With `prefix`: only keys ending in this (`.csv`). */
  suffix?: string;
  maxObjects?: number;
  maxBytes?: number;
}

export interface S3SinkConfig extends S3Common {
  key: string;
  /** `create` (default) refuses an object that exists, `overwrite` replaces it. */
  mode?: S3Mode;
}

export type S3Config = S3SourceConfig | S3SinkConfig;

/** Format by extension; `.tsv` is CSV with a tab. */
const BY_EXTENSION: Record<string, { adapter: string; options?: Record<string, unknown> }> = {
  '.csv': { adapter: 'csv' },
  '.tsv': { adapter: 'csv', options: { delimiter: '\t' } },
  '.json': { adapter: 'json' },
  '.jsonl': { adapter: 'json' },
  '.ndjson': { adapter: 'json' },
  '.xlsx': { adapter: 'excel' },
  '.pdf': { adapter: 'pdf' },
};

/** Adapters that are not files and so cannot be the format of an object. */
const NOT_FILE_FORMATS = new Set(['s3', 'db', 'memory', 'stdout', 'eventbridge']);

const extOf = (key: string): string => path.extname(key).toLowerCase();

const STR = (c: Record<string, unknown>, name: string): void => {
  if (c[name] !== undefined && (typeof c[name] !== 'string' || c[name] === '')) throw new S3Error('InvalidConfig', `${name} must be a non-empty string`);
};

function checkCommon(config: unknown, what: string): S3Common & Record<string, unknown> {
  const c = config as Record<string, unknown> | null;
  if (!c || typeof c !== 'object') throw new S3Error('InvalidConfig', `the s3 ${what} needs a configuration object`);
  if (typeof c.bucket !== 'string') throw new S3Error('InvalidConfig', `the s3 ${what} needs a bucket`);
  checkBucket(c.bucket);
  for (const n of ['region', 'profile', 'endpoint', 'format']) STR(c, n);
  if (typeof c.profile === 'string') checkProfileName(c.profile);
  if (c.options !== undefined && (typeof c.options !== 'object' || c.options === null || Array.isArray(c.options))) throw new S3Error('InvalidConfig', 'options must be an object');
  if (c.options && 'path' in (c.options as object)) throw new S3Error('InvalidConfig', 'options may not set path: the object is the file');
  for (const secret of ['accessKeyId', 'secretAccessKey', 'sessionToken', 'keys']) {
    if (secret in c) throw new S3Error('InvalidConfig', `${secret} does not belong in the configuration: use an AWS profile or the environment`);
  }
  return c as S3Common & Record<string, unknown>;
}

/** The client for a configuration: credentials from the environment or profile, resolved on first use. */
export function clientFor(c: S3Common, env: NodeJS.ProcessEnv = process.env): S3Client {
  const region = resolveRegion({ ...(c.region !== undefined ? { region: c.region } : {}), ...(c.profile !== undefined ? { profile: c.profile } : {}), env });
  const creds = cachedCredentials({ ...(c.profile !== undefined ? { profile: c.profile } : {}), env });
  return new S3Client({ bucket: c.bucket, region, ...(c.endpoint !== undefined ? { endpoint: c.endpoint } : {}), credentials: creds.get, invalidateCredentials: creds.invalidate });
}

/** The adapter and its options for one object (or the format the config names). */
function formatFor(c: S3Common, key: string, direction: 'source' | 'sink'): { adapter: string; options: Record<string, unknown> } {
  const byExt = BY_EXTENSION[extOf(key)];
  const id = c.format ?? byExt?.adapter;
  if (!id) throw new S3Error('InvalidConfig', `cannot tell the format of "${key}" from its name: set format (csv, json, excel, pdf) on the s3 end`);
  if (NOT_FILE_FORMATS.has(id)) throw new S3Error('InvalidConfig', `"${id}" cannot be the format of an object`);
  const adapter = ioAdapter(id);
  if (!adapter) throw new S3Error('InvalidConfig', `the "${id}" adapter is not loaded, so "${key}" cannot be ${direction === 'source' ? 'read' : 'written'} as ${id}`);
  if (!adapter[direction]) throw new S3Error('InvalidConfig', `the "${id}" adapter cannot ${direction === 'source' ? 'read' : 'write'}`);
  return { adapter: id, options: { ...(c.format === undefined ? byExt?.options : undefined), ...(c.options ?? {}) } };
}

const privateTemp = (): Promise<string> => fs.promises.mkdtemp(path.join(os.tmpdir(), 'pf-s3-'));

const quiet = (io: IoContext): IoContext => ({ ...io, log: () => undefined });

function checkSource(config: unknown): S3SourceConfig {
  const c = checkCommon(config, 'source') as S3SourceConfig & Record<string, unknown>;
  if ((c.key === undefined) === (c.prefix === undefined)) throw new S3Error('InvalidConfig', 'the s3 source needs exactly one of key (one object) and prefix (every object under it)');
  if (c.key !== undefined) {
    if (typeof c.key !== 'string') throw new S3Error('InvalidConfig', 'key must be a string');
    checkKey(c.key);
    if (c.suffix !== undefined) throw new S3Error('InvalidConfig', 'suffix goes with prefix');
  }
  if (c.prefix !== undefined && typeof c.prefix !== 'string') throw new S3Error('InvalidConfig', 'prefix must be a string');
  if (typeof c.prefix === 'string' && /[\u0000-\u001f\u007f]/.test(c.prefix)) throw new S3Error('InvalidConfig', 'the prefix has a control character'); // eslint-disable-line no-control-regex
  STR(c, 'suffix');
  for (const n of ['maxObjects', 'maxBytes']) {
    if (c[n] !== undefined && (typeof c[n] !== 'number' || !Number.isInteger(c[n]) || (c[n] as number) < 1)) throw new S3Error('InvalidConfig', `${n} must be a positive whole number`);
  }
  return c;
}

async function openSource(config: unknown, io: IoContext): Promise<IoSource> {
  const c = checkSource(config);
  const client = clientFor(c);
  const objects: string[] = [];
  if (c.key !== undefined) {
    objects.push(c.key);
  } else {
    const found = await client.list(c.prefix!, c.maxObjects ?? DEFAULT_MAX_OBJECTS);
    for (const o of found) if (!c.suffix || o.key.endsWith(c.suffix)) objects.push(o.key);
    if (objects.length === 0) throw new S3Error('NoObjects', `no objects under "${c.prefix}" in ${c.bucket}${c.suffix ? ` ending in ${c.suffix}` : ''}`);
    io.log(`${objects.length} object${objects.length === 1 ? '' : 's'} under ${c.prefix} in ${c.bucket}`);
  }
  // Check every object's format now, before any byte is downloaded.
  const plans = objects.map((key) => ({ key, ...formatFor(c, key, 'source') }));

  let used = false;
  let tmp: string | null = null;
  let open: IoSource | null = null;

  const batches = (): RowBatches =>
    (async function* () {
      if (used) throw new S3Error('Used', 'an s3 source can be read once');
      used = true;
      tmp = await privateTemp();
      let n = 0;
      for (const p of plans) {
        const file = path.join(tmp, `object-${n++}${extOf(p.key)}`);
        await client.download(p.key, file, c.maxBytes ?? DEFAULT_MAX_BYTES);
        open = await ioAdapter(p.adapter)!.source!({ ...p.options, path: file }, quiet(io));
        try {
          for await (const batch of open.batches()) yield batch as Row[];
        } finally {
          await open.close().catch(() => undefined);
          open = null;
          await fs.promises.rm(file, { force: true });
        }
      }
    })();

  return {
    batches,
    close: async () => {
      if (open) await (open as IoSource).close().catch(() => undefined);
      if (tmp) await fs.promises.rm(tmp, { recursive: true, force: true });
    },
  };
}

function checkSink(config: unknown): S3SinkConfig {
  const c = checkCommon(config, 'sink') as S3SinkConfig & Record<string, unknown>;
  if (typeof c.key !== 'string') throw new S3Error('InvalidConfig', 'the s3 sink needs a key (the object to write)');
  checkKey(c.key);
  if (c.key.endsWith('/')) throw new S3Error('InvalidConfig', 'the key of a sink is an object, not a folder: it must not end in "/"');
  if (c.mode !== undefined && !S3_MODES.includes(c.mode)) throw new S3Error('InvalidConfig', `mode must be one of ${S3_MODES.join(', ')} (got "${String(c.mode)}"; an object is always written whole)`);
  return c;
}

async function openSink(config: unknown, io: IoContext): Promise<IoSink> {
  const c = checkSink(config);
  const mode = c.mode ?? 'create';
  const client = clientFor(c);
  const format = formatFor(c, c.key, 'sink');
  if (mode === 'create' && (await client.exists(c.key))) {
    throw new S3Error('Exists', `"${c.key}" already exists in ${c.bucket}: mode "create" never replaces an object (use mode "overwrite")`);
  }

  const tmp = await privateTemp();
  const file = path.join(tmp, `object${extOf(c.key)}`);
  let inner: IoSink;
  try {
    inner = await ioAdapter(format.adapter)!.sink!({ ...format.options, path: file }, quiet(io));
  } catch (e) {
    await fs.promises.rm(tmp, { recursive: true, force: true });
    throw e;
  }
  let rows = 0;
  const where = `s3://${c.bucket}/${c.key}`;

  return {
    async write(batch) {
      await inner.write(batch);
      rows += batch.length;
    },
    async close(ok) {
      try {
        await inner.close(ok);
        if (!ok) return;
        const n = `${rows} row${rows === 1 ? '' : 's'}`;
        if (io.dryRun) return io.log(mode === 'overwrite' ? `would replace ${where} with ${n}` : `would write ${n} to ${where}`);
        if (!fs.existsSync(file)) return io.log(`nothing to upload to ${where}`);
        const sent = await client.upload(c.key, file, { create: mode === 'create' });
        io.log(`wrote ${n} to ${where} (${sent.bytes} bytes${sent.parts > 1 ? `, ${sent.parts} parts` : ''})`);
      } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Objects in S3 (or S3-compatible storage) as files in a known format. A source reads one object or every
 * object under a prefix, a sink writes one object when the pipe has worked. `-` and a local path are not
 * special here: use the file adapters for local files.
 */
export const s3Adapter: IoAdapter<S3Config> = {
  id: 's3',
  label: 'Amazon S3',
  describe(config) {
    const c = config as Partial<S3SourceConfig & S3SinkConfig> | null;
    if (!c || typeof c !== 'object' || typeof c.bucket !== 'string') return 's3 (?)';
    const where = typeof c.key === 'string' ? c.key : typeof c.prefix === 'string' ? `${c.prefix}*` : '(?)';
    return `s3://${c.bucket}/${where}${c.mode ? ` (${c.mode})` : ''}`;
  },
  source: openSource,
  sink: openSink,
};

/** An input that reads one S3 object (`key`) or every object under a `prefix`. */
export const s3Source = (config: S3SourceConfig): IoRef<S3SourceConfig> => ioRef('s3', config);

/** An output that writes one S3 object (`mode` defaults to `create`, which refuses an object that exists). */
export const s3Sink = (config: S3SinkConfig): IoRef<S3SinkConfig> => ioRef('s3', { mode: 'create', ...config });
