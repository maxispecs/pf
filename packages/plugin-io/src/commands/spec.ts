import path from 'node:path';
import type { Context } from '@pulpfixer/kit/context';
import { ioRef, type IoRef } from '@pulpfixer/kit/io';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badge, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { STDOUT_FORMATS, stdoutSink, type StdoutFormat } from '../adapters/stdout.js';
import { IoError } from '../errors.js';
import { from } from '../flow.js';
import { runPipe } from '../run.js';
import { loadSpec } from '../spec/load.js';

export const CHECK_USAGE = 'pf io check <spec.mxspec.json> [--json]';
export const CONVERT_USAGE = 'pf io convert <spec.mxspec.json> <input> [--table <name>] [--format ndjson|csv|table] [--limit <n>]';

const say = (s: string): void => void process.stderr.write(s + '\n');
const usageError = (msg: string, usage: string): number => {
  say(`${badge.error(msg, err())}\n  ${err().dim('usage')} ${termLine(usage, err())}`);
  return 2;
};
const fail = (e: unknown): number => {
  const c = err();
  const hint = e instanceof IoError ? e.hint : undefined;
  say(`${badge.error(e instanceof Error ? e.message : String(e), c)}${hint ? `\n  ${c.dim('try')} ${termLine(hint, c)}` : ''}`);
  return 1;
};

/** The adapter that reads a file, from its extension. */
const READERS: Record<string, string> = { '.csv': 'csv', '.json': 'json', '.jsonl': 'json', '.ndjson': 'json', '.xlsx': 'excel' };

/** `pf io check`: validate an mxspec document and show what it does. It reads no data and no key. */
export function checkCommand(args: string[]): number {
  const rest = [...args];
  const json = takeFlag(rest, '--json');
  const file = rest.shift();
  if (!file) return usageError('check needs a spec file', CHECK_USAGE);
  if (rest.length) return usageError(`unexpected ${rest.join(' ')}`, CHECK_USAGE);
  try {
    const spec = loadSpec(file);
    const rows = spec.outline.map(([where, how]) => ({ where, how }));
    if (json) {
      process.stdout.write(
        JSON.stringify(
          {
            schema: 1,
            kind: spec.kind,
            ...(spec.description ? { description: spec.description } : {}),
            ...(spec.kind === 'anonymization' ? { key: spec.policy.key, tables: spec.policy.tables, skipped: spec.policy.skipped } : { fields: spec.converter.fields, keep: spec.converter.keep }),
            outline: rows,
          },
          null,
          2,
        ) + '\n',
      );
      return 0;
    }
    const c = out();
    const head = spec.kind === 'conversion' ? `an mxspec conversion of ${spec.converter.fields.length} field${spec.converter.fields.length === 1 ? '' : 's'}${spec.converter.keep ? ' (keeps the input columns)' : ''}` : `an mxspec anonymization policy: key "${spec.policy.key}", ${spec.policy.tables.length} table${spec.policy.tables.length === 1 ? '' : 's'}${spec.policy.skipped.length ? `, ${spec.policy.skipped.length} skipped` : ''}`;
    process.stdout.write(`${path.basename(file)} is ${head}\n`);
    if (spec.description) process.stdout.write(`${c.dim(spec.description)}\n`);
    process.stdout.write(table([spec.kind === 'conversion' ? 'field' : 'column', 'how'], rows.map((r) => [r.where, r.how]), c) + '\n');
    say(err().dim('Valid. Nothing was read or run.'));
    return 0;
  } catch (e) {
    return fail(e);
  }
}

/** `pf io convert`: run an mxspec document over a file and print the rows. */
export async function convertCommand(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const tableName = takeOption(rest, '--table');
  const format = (takeOption(rest, '--format') ?? 'ndjson') as StdoutFormat;
  const limitText = takeOption(rest, '--limit');
  const [file, input, ...extra] = rest;
  if (!file || !input) return usageError('convert needs a spec file and an input file', CONVERT_USAGE);
  if (extra.length) return usageError(`unexpected ${extra.join(' ')}`, CONVERT_USAGE);
  if (!STDOUT_FORMATS.includes(format)) return usageError(`--format must be one of ${STDOUT_FORMATS.join(', ')}`, CONVERT_USAGE);
  let limit: number | undefined;
  if (limitText !== undefined) {
    limit = Number(limitText);
    if (!Number.isInteger(limit) || limit < 1) return usageError('--limit needs a whole number of at least 1', CONVERT_USAGE);
  }
  const adapter = READERS[path.extname(input).toLowerCase()];
  if (!adapter) return usageError(`cannot tell how to read ${input} (${Object.keys(READERS).join(', ')})`, CONVERT_USAGE);

  try {
    const spec = loadSpec(file);
    let converter;
    if (spec.kind === 'anonymization') {
      if (!tableName) return usageError(`this is an anonymization policy: say which table the input is with --table (${spec.policy.tables.join(', ')})`, CONVERT_USAGE);
      if (!spec.policy.tables.includes(tableName)) {
        return usageError(`the policy has no table "${tableName}"${spec.policy.skipped.includes(tableName) ? ' (it is skipped)' : ''}: ${spec.policy.tables.join(', ')}`, CONVERT_USAGE);
      }
      converter = spec.policy.table(tableName);
    } else {
      if (tableName) return usageError('--table is only for an anonymization policy', CONVERT_USAGE);
      converter = spec.converter;
    }
    const ref: IoRef = ioRef(adapter, { path: input });
    // a missing key or text detector is reported before the file is opened
    const policy = spec.kind === 'anonymization' ? spec.policy : undefined;
    await runPipe(
      {
        label: `convert ${path.basename(input)}`,
        inputs: { in: ref },
        outputs: { out: stdoutSink(format) },
        ...(policy ? { prepare: () => policy.prepare([tableName!]), cleanup: () => policy.close() } : {}),
        async body({ inputs, outputs }) {
          let flow = from(inputs.in!).convert(converter);
          if (limit !== undefined) flow = flow.take(limit);
          await flow.to(outputs.out!);
        },
      },
      { ctx },
    );
    return 0;
  } catch (e) {
    return fail(e);
  }
}
