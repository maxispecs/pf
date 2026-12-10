import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { ioRef, type IoAdapter, type IoContext, type IoRef, type IoSink, type IoSource, type Row, type RowBatches } from '@pulpfixer/kit/io';

/** A problem with a JSON file or its configuration. */
export class JsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonError';
  }
}

/** `array`: one JSON array of objects (`[ {...}, {...} ]`). `lines`: JSON Lines / NDJSON, one object per line. */
export const JSON_FORMATS = ['array', 'lines'] as const;
export type JsonFormat = (typeof JSON_FORMATS)[number];

export const JSON_MODES = ['create', 'overwrite', 'append'] as const;
export type JsonMode = (typeof JSON_MODES)[number];

/** The most an `array` file may be: it is parsed whole, so a bigger one belongs in JSON Lines. */
export const MAX_ARRAY_BYTES = 256 * 1024 * 1024;

interface JsonCommon {
  /** The file, or `-` for standard input (a source) / standard output (a sink). */
  path: string;
  /** Default: `lines` for `.jsonl` / `.ndjson` and for `-`; otherwise a source looks at the file and a sink writes `array`. */
  format?: JsonFormat;
}

export interface JsonSourceConfig extends JsonCommon {
  /** The array is inside the top-level object at this dotted path (`data.items`). */
  key?: string;
  /** Refuse an `array` file bigger than this many bytes (default 256 MiB). */
  maxBytes?: number;
}

export interface JsonSinkConfig extends JsonCommon {
  /** `create` (default) refuses a file that exists, `overwrite` replaces it, `append` adds lines to a JSON Lines file. */
  mode?: JsonMode;
  /** An `array` file with every object spread over several lines (default: one object per line). */
  pretty?: boolean;
}

export type JsonConfig = JsonSourceConfig | JsonSinkConfig;

const STDIO = '-';
const LINES_EXT = /\.(jsonl|ndjson)$/i;

function checkCommon(config: unknown, what: string): JsonConfig {
  const c = config as Partial<JsonSourceConfig & JsonSinkConfig> | null;
  if (!c || typeof c !== 'object') throw new JsonError(`the json ${what} needs a configuration object`);
  if (typeof c.path !== 'string' || c.path === '') throw new JsonError(`the json ${what} needs a path (or "-" for standard input/output)`);
  if (c.format !== undefined && !JSON_FORMATS.includes(c.format)) throw new JsonError(`format must be one of ${JSON_FORMATS.join(', ')} (got "${String(c.format)}")`);
  if (c.key !== undefined && (typeof c.key !== 'string' || c.key === '' || c.key.split('.').some((s) => s === ''))) throw new JsonError('key must be a dotted path such as data.items');
  if (c.maxBytes !== undefined && (!Number.isInteger(c.maxBytes) || c.maxBytes <= 0)) throw new JsonError('maxBytes must be a positive whole number');
  if (c.pretty !== undefined && typeof c.pretty !== 'boolean') throw new JsonError('pretty must be true or false');
  return c as JsonConfig;
}

const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(p);
  } catch (e) {
    if (errnoCode(e) === 'ENOENT') return null;
    throw e;
  }
}

const isRow = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `a number`, `null`, `an array`, `a string`: what a value is, for a message. */
function kindOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'object') return 'an object';
  return `a ${typeof v}`;
}

/** The first character of a file that is not blank (a byte order mark and spaces are skipped). */
async function firstChar(file: string): Promise<string> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8').replace(/^﻿/, '');
    return text.trimStart()[0] ?? '';
  } finally {
    await fh.close();
  }
}

async function readAllText(input: Readable, shown: string, max: number): Promise<string> {
  input.setEncoding('utf8');
  let size = 0;
  const parts: string[] = [];
  for await (const chunk of input) {
    size += Buffer.byteLength(chunk as string);
    if (size > max) throw new JsonError(`${shown} is bigger than ${Math.round(max / 1024 / 1024)} MiB: an array file is read whole, so put big data in JSON Lines (one object per line)`);
    parts.push(chunk as string);
  }
  return parts.join('');
}

/** `data.items` inside a parsed top-level value. */
function dig(data: unknown, key: string, shown: string): unknown {
  let at = data;
  for (const step of key.split('.')) {
    if (!isRow(at) || !Object.prototype.hasOwnProperty.call(at, step)) throw new JsonError(`${shown}: "${key}" is not in the file (nothing at "${step}")`);
    at = at[step];
  }
  return at;
}

async function openSource(config: unknown, io: IoContext): Promise<IoSource> {
  const c = checkCommon(config, 'source') as JsonSourceConfig;
  const stdin = c.path === STDIO;
  const file = path.resolve(c.path);
  let size = 0;
  if (!stdin) {
    const st = await statOrNull(file).catch((e: unknown) => {
      throw new JsonError(`cannot read ${c.path}: ${message(e)}`);
    });
    if (!st) throw new JsonError(`the JSON file ${c.path} does not exist`);
    if (!st.isFile()) throw new JsonError(`${c.path} is not a file`);
    size = st.size;
  }

  // The format: given, or from the name, or from what the file starts with.
  let format: JsonFormat;
  if (c.format) format = c.format;
  else if (stdin || LINES_EXT.test(c.path)) format = 'lines';
  else {
    const first = await firstChar(file).catch((e: unknown) => {
      throw new JsonError(`cannot read ${c.path}: ${message(e)}`);
    });
    if (first === '[') format = 'array';
    else if (first === '{') format = c.key ? 'array' : 'lines';
    else if (first === '') throw new JsonError(`${c.path} is empty`);
    else throw new JsonError(`${c.path} does not look like JSON (it starts with "${first}"): expected an array of objects or JSON Lines`);
  }
  if (c.key && format === 'lines') throw new JsonError('key only applies to an array file, not JSON Lines');

  // A .json file read as JSON Lines because it starts with "{" is often one object holding the array: say so.
  const guessedLines = format === 'lines' && !c.format && !stdin && !LINES_EXT.test(c.path);
  const held: { stream: Readable | null } = { stream: null };
  let used = false;
  const open = (): Readable => {
    const input: Readable = stdin ? process.stdin : fs.createReadStream(file);
    held.stream = input;
    return input;
  };

  const arrayBatches = (): RowBatches =>
    (async function* () {
      const max = c.maxBytes ?? MAX_ARRAY_BYTES;
      if (!stdin) {
        const st = await fs.promises.stat(file);
        if (st.size > max) throw new JsonError(`${c.path} is ${Math.round(st.size / 1024 / 1024)} MiB, more than the ${Math.round(max / 1024 / 1024)} MiB an array file may be: put big data in JSON Lines (one object per line)`);
      }
      let text: string;
      try {
        text = (await readAllText(open(), c.path, max)).replace(/^﻿/, '');
      } catch (e) {
        if (e instanceof JsonError) throw e;
        throw new JsonError(`cannot read ${c.path}: ${message(e)}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new JsonError(`${c.path} is not valid JSON (${message(e)})`);
      }
      const items = c.key ? dig(data, c.key, c.path) : data;
      if (!Array.isArray(items)) {
        throw new JsonError(c.key ? `${c.path}: "${c.key}" is ${kindOf(items)}, not an array` : `${c.path}: the top level is ${kindOf(items)}, not an array of objects (if the array is inside an object, set key)`);
      }
      for (let i = 0; i < items.length; i += io.batchSize) {
        const slice = items.slice(i, i + io.batchSize);
        slice.forEach((item, j) => {
          if (!isRow(item)) throw new JsonError(`${c.path}: item ${i + j + 1} is ${kindOf(item)}, not an object`);
        });
        yield slice as Row[];
      }
    })();

  const linesBatches = (): RowBatches =>
    (async function* () {
      const input = open();
      const decoder = new StringDecoder('utf8');
      let rest = '';
      let lineNo = 0;
      let batch: Row[] = [];
      const parse = (line: string): Row | null => {
        lineNo++;
        const text = lineNo === 1 ? line.replace(/^﻿/, '') : line;
        if (text.trim() === '') return null;
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch (e) {
          const hint = guessedLines && lineNo === 1 ? ': if the file is one object that holds the array, set key; if it is JSON Lines, each line must be a whole object' : '';
          throw new JsonError(`${c.path}: line ${lineNo} is not valid JSON (${message(e)})${hint}`);
        }
        if (!isRow(value)) throw new JsonError(`${c.path}: line ${lineNo} is ${kindOf(value)}, not an object`);
        return value;
      };
      try {
        for await (const chunk of input) {
          rest += decoder.write(chunk as Buffer);
          const lines = rest.split('\n');
          rest = lines.pop() ?? '';
          for (const line of lines) {
            const row = parse(line.endsWith('\r') ? line.slice(0, -1) : line);
            if (row) batch.push(row);
            if (batch.length >= io.batchSize) {
              yield batch;
              batch = [];
            }
          }
        }
        rest += decoder.end();
        if (rest !== '') {
          const row = parse(rest.endsWith('\r') ? rest.slice(0, -1) : rest);
          if (row) batch.push(row);
        }
      } catch (e) {
        if (e instanceof JsonError) throw e;
        throw new JsonError(`cannot read ${c.path}: ${message(e)}`);
      }
      if (batch.length) yield batch;
    })();

  return {
    batches: () => {
      if (used) throw new JsonError('a JSON source can be read once');
      used = true;
      return format === 'array' ? arrayBatches() : linesBatches();
    },
    // How far the file has been read, for the run view's progress bar.
    progress: () => (stdin || !held.stream || size <= 0 ? null : { bytes: Math.min(size, (held.stream as fs.ReadStream).bytesRead ?? 0), bytesTotal: size }),
    close: async () => {
      if (held.stream && !stdin) held.stream.destroy();
    },
  };
}

/** JSON has no bigint or bytes: a bigint becomes its digits as text and bytes become base64 text. */
function replacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const original = this[key];
  if (original instanceof Uint8Array) return Buffer.from(original).toString('base64');
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/** Turns rows into the text of a JSON array or of JSON Lines. */
class Encoder {
  private started = false;
  constructor(
    private readonly format: JsonFormat,
    private readonly pretty: boolean,
  ) {}

  private one(row: Row): string {
    const text = JSON.stringify(row, replacer, this.pretty ? 2 : undefined);
    if (text === undefined) throw new JsonError('a row cannot be written as JSON');
    return text;
  }

  encode(batch: readonly Row[]): string {
    if (this.format === 'lines') return batch.map((r) => this.one(r) + '\n').join('');
    const items = batch.map((r) => {
      const text = this.one(r);
      return this.pretty ? text.split('\n').map((l) => '  ' + l).join('\n') : '  ' + text;
    });
    const head = this.started ? ',\n' : '[\n';
    this.started = true;
    return head + items.join(',\n');
  }

  /** What closes the file: the end of the array (an empty one when no row was written). */
  finish(): string {
    if (this.format === 'lines') return '';
    return this.started ? '\n]\n' : '[]\n';
  }
}

async function endsWithNewline(file: string): Promise<boolean> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size === 0) return true;
    const b = Buffer.alloc(1);
    await fh.read(b, 0, 1, size - 1);
    return b[0] === 0x0a || b[0] === 0x0d;
  } finally {
    await fh.close();
  }
}

/** Put the finished file at `target` without ever replacing one that is there (`create`). */
async function linkNew(tmp: string, target: string, shown: string): Promise<void> {
  const exists = new JsonError(`${shown} appeared while the pipe ran; mode "create" never replaces a file`);
  try {
    await fs.promises.link(tmp, target);
  } catch (e) {
    if (errnoCode(e) === 'EEXIST') throw exists;
    // A file system without hard links: check, then move.
    if (await statOrNull(target)) throw exists;
    await fs.promises.rename(tmp, target);
  }
}

async function openSink(config: unknown, io: IoContext): Promise<IoSink> {
  const c = checkCommon(config, 'sink') as JsonSinkConfig;
  const mode = c.mode ?? 'create';
  if (!JSON_MODES.includes(mode)) throw new JsonError(`mode must be one of ${JSON_MODES.join(', ')} (got "${String(mode)}")`);
  const stdout = c.path === STDIO;
  const format: JsonFormat = c.format ?? (stdout || LINES_EXT.test(c.path) ? 'lines' : 'array');
  if (c.pretty && format === 'lines') throw new JsonError('pretty only applies to an array file (JSON Lines is one object per line)');
  if (mode === 'append' && format === 'array') throw new JsonError('mode "append" works with JSON Lines (a .jsonl file, or format "lines"): a JSON array cannot be added to, use "overwrite"');
  const encoder = new Encoder(format, c.pretty === true);

  if (stdout) {
    let rows = 0;
    return {
      async write(batch) {
        if (batch.length === 0) return;
        const text = encoder.encode(batch);
        rows += batch.length;
        if (!io.dryRun) (io.stdout ?? ((t: string) => void process.stdout.write(t)))(text);
      },
      async close(ok) {
        if (io.dryRun) return io.log(`would print ${rows} rows as JSON`);
        if (ok) {
          const rest = encoder.finish();
          if (rest) (io.stdout ?? ((t: string) => void process.stdout.write(t)))(rest);
        }
      },
    };
  }

  const target = path.resolve(c.path);
  const dir = path.dirname(target);
  const dirStat = await statOrNull(dir);
  if (!dirStat?.isDirectory()) throw new JsonError(`the folder ${dir} does not exist`);
  const existing = await statOrNull(target);
  if (existing && !existing.isFile()) throw new JsonError(`${c.path} is not a file`);
  if (existing && mode === 'create') throw new JsonError(`${c.path} already exists: mode "create" never replaces a file (use mode "overwrite"${format === 'lines' ? ' or "append"' : ''})`);
  const appending = mode === 'append' && existing !== null && existing.size > 0;

  if (io.dryRun) {
    let rows = 0;
    return {
      async write(batch) {
        if (batch.length) {
          encoder.encode(batch); // checks every row can be written, like a real run
          rows += batch.length;
        }
      },
      close: async () => {
        const n = `${rows} row${rows === 1 ? '' : 's'}`;
        io.log(appending ? `would append ${n} to ${c.path}` : existing ? `would replace ${c.path} with ${n}` : `would write ${n} to ${c.path}`);
      },
    };
  }

  const tmp = path.join(dir, `.${path.basename(target)}.pf-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const handle = await fs.promises.open(tmp, 'wx');
  if (existing && mode === 'overwrite') await handle.chmod(existing.mode & 0o777).catch(() => undefined);
  let closed = false;
  const discard = async (): Promise<void> => {
    if (!closed) {
      closed = true;
      await handle.close().catch(() => undefined);
    }
    await fs.promises.rm(tmp, { force: true });
  };

  return {
    async write(batch) {
      if (batch.length === 0) return;
      await handle.write(encoder.encode(batch));
    },
    async close(ok) {
      if (!ok) return discard();
      try {
        const rest = encoder.finish();
        if (rest) await handle.write(rest);
        await handle.close();
        closed = true;
        if (appending) {
          if (!(await endsWithNewline(target))) await fs.promises.appendFile(target, '\n');
          await pipeline(fs.createReadStream(tmp), fs.createWriteStream(target, { flags: 'a' }));
        } else if (existing) {
          // overwrite, or append to a file with nothing in it
          await fs.promises.rename(tmp, target);
        } else {
          await linkNew(tmp, target, c.path);
        }
      } finally {
        await discard();
      }
    },
  };
}

/**
 * JSON files as rows: a JSON array of objects (optionally inside an object, with `key`) or JSON Lines. A source
 * streams JSON Lines in batches; an array file is parsed whole (with a size limit). Every row must be an object.
 * A sink writes a temporary file next to the target and moves it into place when the pipe has worked, so a
 * failed pipe leaves the target as it was (`append`, JSON Lines only, copies the new lines on at the end instead).
 * A bigint is written as text and bytes as base64. `-` is standard input or output.
 */
export const jsonAdapter: IoAdapter<JsonConfig> = {
  id: 'json',
  label: 'JSON file',
  describe(config) {
    const c = config as Partial<JsonSinkConfig> | null;
    if (!c || typeof c.path !== 'string') return 'json file (?)';
    const mode = c.mode ? ` (${c.mode})` : '';
    return c.path === STDIO ? 'json on standard input/output' : `json file ${c.path}${mode}`;
  },
  source: openSource,
  sink: openSink,
};

/** An input that reads a JSON array file (or JSON Lines). */
export const jsonSource = (config: JsonSourceConfig): IoRef<JsonSourceConfig> => ioRef('json', config);

/** An output that writes a JSON array file (or JSON Lines; `mode` defaults to `create`, which refuses an existing file). */
export const jsonSink = (config: JsonSinkConfig): IoRef<JsonSinkConfig> => ioRef('json', { mode: 'create', ...config });
