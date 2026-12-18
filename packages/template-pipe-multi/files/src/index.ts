import fs from 'node:fs';
import path from 'node:path';
import { csvSink, csvSource } from '@pulpfixer/plugin-csv/api';
import { dbSink, dbSource, sql } from '@pulpfixer/plugin-db/api';
import { convert, definePipes } from '@pulpfixer/plugin-io/api';

// What this repo was created with: the two ends of the saga. Change the pipes (or add stages) freely.
const INPUT = '{{input}}' as string; // 'db' or 'csv': what the import stage reads
const OUTPUT = '{{output}}' as string; // 'csv' or 'db': what the output stage writes
const CONNECTION = '{{connection}}'; // the pf db connection, when an end is a database

/**
 * What happens to each row in the process stage: a conversion. `keep: true` starts from the incoming row, so the
 * columns you do not list pass through unchanged. Say what each changed column becomes, e.g.
 *
 *   export const shape = convert(
 *     {
 *       amount: field.decimal('amount_cents').shift(-2), // 1234 -> "12.34", digit for digit
 *       paid: field.bool('paid'),                        // 'yes' / 1 / 'true' -> true
 *     },
 *     { keep: true },
 *   );
 *
 * (import `field` from '@pulpfixer/plugin-io/api' next to `convert`). A value that cannot be converted stops the
 * pipe with the row, field and column named. For a change that is not a conversion (drop rows, split one row
 * into several) write a `transform` function or a `run` instead.
 */
export const shape = convert({}, { keep: true });

/** The files the stages hand to each other, inside the work folder (`--work`, `.pf/work` by default). */
export const stagingFile = (work: unknown): string => path.join(String(work), 'staging.csv');
export const processedFile = (work: unknown): string => path.join(String(work), 'processed.csv');

/** The stage before this one has not written its file: say which command makes it. */
const needs = (file: string, stage: string): Error =>
  Object.assign(new Error(`${file} does not exist: run the ${stage} stage first (pf {{name}} deliver --from ${stage}, or the ${stage} pipe alone)`), { hint: `pf {{name}} deliver --from ${stage}` });

/** Runs before anything is opened: the work folder exists, and a stage that reads a file finds it. */
const makeWork = (work: unknown): void => void fs.mkdirSync(String(work), { recursive: true });
const requireFile = (file: string, stage: string): void => {
  if (!fs.existsSync(file)) throw needs(file, stage);
};

const WORK = { work: { default: '.pf/work', help: 'the folder the stages hand their CSV files to each other in' } } as const;

/**
 * `pf {{name}}` lists the pipes and the saga, `pf {{name}} <pipe> [--param value] [--dry-run] [--yes]` runs one pipe
 * and `pf {{name}} deliver --source <source> --target <target>` runs the saga: three stages in order, each stage one pipe that is
 * also runnable alone (so a stage can be repeated). A pipe declares its inputs and outputs (pf shows them and asks
 * before writing) and couples them in code: either `transform` (the default flow, input -> transform -> every
 * output) or `run`. AGENTS.md has the rules, including when to add a stage.
 */
export default definePipes({
  name: '{{name}}',
  summary: '{{summary}}',
  pipes: {
    import: {
      summary: 'Stage 1: copy rows from the {{input}} input into the work folder',
      params: {
        source: { required: true, help: INPUT === 'csv' ? 'the CSV file to read' : 'the table to read' },
        ...WORK,
      },
      prepare: ({ work }) => makeWork(work),
      inputs: ({ source }) => ({
        source: INPUT === 'csv' ? csvSource({ path: String(source) }) : dbSource({ connection: CONNECTION, query: sql`SELECT * FROM ${sql.id(String(source))}` }),
      }),
      outputs: ({ work }) => ({ staging: csvSink({ path: stagingFile(work), mode: 'overwrite' }) }),
    },
    process: {
      summary: 'Stage 2: change each imported row (the `shape` conversion) into the processed file',
      params: { ...WORK },
      prepare: ({ work }) => requireFile(stagingFile(work), 'import'),
      inputs: ({ work }) => ({ staging: csvSource({ path: stagingFile(work) }) }),
      outputs: ({ work }) => ({ processed: csvSink({ path: processedFile(work), mode: 'overwrite' }) }),
      transform: shape,
    },
    output: {
      summary: 'Stage 3: deliver the processed rows to the {{output}} output',
      params: {
        target: { required: true, help: OUTPUT === 'csv' ? 'the CSV file to write (it must not exist yet)' : 'the table to insert into' },
        ...WORK,
      },
      prepare: ({ work }) => requireFile(processedFile(work), 'process'),
      inputs: ({ work }) => ({ processed: csvSource({ path: processedFile(work) }) }),
      outputs: ({ target }) => ({
        target: OUTPUT === 'csv' ? csvSink({ path: String(target) }) : dbSink({ connection: CONNECTION, table: String(target) }),
      }),
    },
  },
  sagas: {
    deliver: {
      summary: 'Import, process and deliver the rows: three stages, one question before anything is written',
      params: {
        source: { required: true, help: INPUT === 'csv' ? 'the CSV file to read' : 'the table to read' },
        target: { required: true, help: OUTPUT === 'csv' ? 'the CSV file to write (it must not exist yet)' : 'the table to insert into' },
        ...WORK,
      },
      stages: [
        { id: 'import', label: 'Import', steps: [{ pipe: 'import' }] },
        { id: 'process', label: 'Process', steps: [{ pipe: 'process' }] },
        { id: 'output', label: 'Output', steps: [{ pipe: 'output' }] },
      ],
    },
  },
});
