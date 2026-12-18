# @pulpfixer/pipe-{{name}}

A **multi-level pipe package** for pf (pipes grouped in a saga of stages): a plugin that turns scripted IO into the command `pf {{name}}`. A pipe declares where rows come from (inputs) and where they go (outputs) and you code the coupling in between. It holds only that code; connections, drivers and credentials belong to pf (`pf db`), never to this repo.

- Command: `pf {{name}} <pipe> [--param value ...] [--dry-run] [--yes] [--batch-size n]`
- Connection it uses by default: `{{connection}}` (users create it with `pf db add {{connection}}`), when an end is a database
- Sample: the saga `deliver` (`pf {{name}} deliver --source <source> --target <target>`): three stages **import** ({{input}} input to the work folder), **process** (the `shape` conversion) and **output** (to a {{output}} output), one pipe per stage
- API: `@pulpfixer/plugin-io/api` (`definePipes`, `from`, the chain helpers, `memorySource` / `memorySink`), `@pulpfixer/plugin-db/api` (`dbSource`, `dbSink`, `sql`), `@pulpfixer/plugin-csv/api` (`csvSource`, `csvSink`). The guide is the "Writing a pipe package" page of the pf docs (`pf docs`).
- The `pipe-package` skill (bundled with pf) walks through the work: `pf skill pipe-package`, or `pf_skill` from the agent.

## Layout

| Path | What |
|------|------|
| `src/index.ts` | `export default definePipes({ ... })`: every pipe lives here (split into `src/pipes/*.ts` when it grows, and import them) |
| `tests/*.test.ts` | tests without a database: memory adapter for the logic, the fake driver for the SQL, temp files for CSV |
| `pulpfixer.json` | pf's view of the repo (keep its `id`; `pf rp` owns it) |
| `.npmrc` | cellars registry; the token comes from `${NPM_TOKEN}`. Never write a token into any file |

## Sagas: stages of steps

A **saga** is a named run of **stages**; each stage has **steps** (a pipe of this package, a `pf` command or a shell command). It is the way to structure a bigger job: what must finish before the next part starts is a stage, what can happen at the same time is two steps of one stage (`limit` says how many at once).

```ts
sagas: {
  deliver: {
    summary: 'Import, process and deliver the rows',
    params: { source: { required: true }, target: { required: true }, work: { default: '.pf/work' } },
    stages: [
      { id: 'import', label: 'Import', steps: [{ pipe: 'import' }] },
      { id: 'process', label: 'Process', steps: [{ pipe: 'process' }] },
      { id: 'output', label: 'Output', steps: [{ pipe: 'output' }, { pf: ['other-package', 'notify'] }, { run: 'tar czf out.tgz out/', writes: true }] },
    ],
  },
},
```

- `pf {{name}} deliver --source <s> --target <t>` asks **once** (it lists every write), then runs the stages in order under the progress screen (stage, per-step bars, logs). `--from <stage>` resumes at a stage (a failure prints the exact command), `--only <stage>` runs one, `--dry-run` runs the pipe steps as dry runs, `--yes` skips the question, `--plain` turns the screen off. Exit 2 usage, 1 failure, 130 cancelled.
- A pipe step hands the saga's parameters on to the pipe by name (or maps them: `{ pipe: 'import', params: (p) => ({ from: p.source }) }`). **Keep every pipe runnable alone** (`pf {{name}} process --work <dir>`): that is how a stage is repeated and tested.
- The stages here hand files to each other in the work folder (`--work`, `.pf/work`): `import` writes `staging.csv`, `process` reads it and writes `processed.csv`, `output` reads that. A stage that finds its file missing says which stage to run first. **A dry run of the whole saga stops at `process`** (the import wrote nothing); use `--dry-run --only import`, or run `--dry-run` per pipe.
- A `pf` or `run` step changes data unless it says `writes: false`, and is skipped under `--dry-run` unless a `pf` step says `dry: true`. No shell is involved in `pf` steps; a `run` step is one shell command.
- Saga names share one name space with pipe names and may not use the flags of the command itself (`from`, `only`, `yes`, `dryRun`, `plain`, `noUi`, `batchSize`, ...): that is why the parameters here are `source` and `target`.
- Add a stage when a part has its own failure mode or its own rerun (download, anonymize, pack, notify); do not add one only to rename a step.

## Writing pipes

Each entry in `pipes` is `{ summary, params?, inputs, outputs, transform? , run? }`.

```ts
export: {
  summary: 'Recognized revenue of a month to a CSV file',
  params: { month: { required: true, help: 'YYYY-MM' }, out: { required: true } },
  inputs: ({ month }) => ({ revenue: dbSource({ connection: 'revrec', query: sql`SELECT product, amount FROM revenue_schedule WHERE period = ${month}` }) }),
  outputs: ({ out }) => ({ file: csvSink({ path: String(out) }) }),
  transform: convert({ product: 'product', euros: field.decimal('amount').shift(-2) }),
},
```

Without `run` the pipe copies its one input to every output, through `transform` when there is one: a `convert({ ... })` conversion (below), or a function (return a row, an array of rows, or `null` to drop it). When the coupling is more than that (several inputs, joins, splitting rows across outputs), write `run`:

```ts
async run({ inputs, outputs, from, log }) {
  const result = await from(inputs.orders!).filter((r) => r.paid === 1).convert(shape).to(outputs.paid!, outputs.audit!);
  log(`${result.rows} orders`);
},
```

### Conversions

Define how a row changes as a **conversion**, an object shaped like the row it produces (`convert` and `field` come from `@pulpfixer/plugin-io/api`). It is a function, so it is a `transform`, a `.map(...)` callback or a `.convert(...)` step, and its output type is inferred.

```ts
export const shape = convert({
  id: 'order_id',                                      // a string copies a column (exact name, then a dotted path)
  customer: { name: 'cust_name', email: field.text('cust_email').trim().lower() },
  amount: field.decimal('amount_cents').shift(-2),     // "12.34", digit for digit (never floating point)
  paid: field.bool('paid'),                            // true/false, yes/no, 1/0
  placedAt: field.date('placed_at'),                   // a Date; .iso() for text; 'epoch-s' / 'epoch-ms' for numbers
  status: field.oneOf('status', ['open', 'paid']),
  note: field.text('note').optional(),                 // no value gives null instead of an error
  label: (row) => `${row.first} ${row.last}`,          // a function computes from the whole input row
});
```

- Fields: `text`, `number`, `int`, `decimal`, `bool`, `date`, `json`, `oneOf`, `const`. Steps before the ending: `trim` / `lower` / `upper`, `div` / `times` / `round`, `shift` / `places`, `iso`, `map`. The ending is `optional()`, `default(v)` or `catch(v)`.
- It is strict: an empty value is an error (never `0` or `''`), `abc` is not a number, a number too large to be exact is refused. The error names the row, the field and the column. Do not catch it; a failed pipe writes nothing.
- `{ keep: true }` starts from the input row, so unlisted columns pass through. Without it the row has only the listed fields (a missing value is `null`, so every row has the same keys).
- `shape.extend({ ... })` makes a variant. Drop rows, or split one row into several, with `filter` / `flatMap` or a `transform` function, not with a conversion.

Rules:

1. **Declare every input and output** in `inputs` / `outputs` with an adapter builder. pf shows them, asks before writing (`--yes` skips it, a dry run never asks) and closes them. Never open a file or a connection yourself in `transform` or `run`.
2. **Rows are streamed in batches.** Do not collect a whole input in memory unless it is small (`collect` / `count` exist for that). `from(source).map(...).filter(...).to(sink)` keeps memory flat.
3. **Writes are all or nothing as far as the adapter can make them**: a database sink is one transaction (rolled back when the pipe fails), a CSV sink writes a temp file and moves it into place at the end. Do not catch an error just to continue; let it fail so nothing half-written is kept.
4. **SQL only through the `sql` tagged template.** Every `${value}` is a bound parameter. `sql.id(name)` for a table or column chosen at run time, only from a fixed list (a param with `choices`). `sql.raw` is only for fixed text written here. A db source may only read.
5. **No connection details or secrets in the code**: no hosts, users, passwords or DSNs. The connection name (`{{connection}}`) is the only link to the database.
6. **The schema and the files come from the user.** You have no database tools and must not try to connect: ask for the table definitions and for a sample of each CSV, and for what each pipe should do. Do not guess column names.
7. **Params**: a camelCase name is a kebab flag (`minCents` is `--min-cents`); `type` is `string` (default), `number` or `boolean`; `required`, `default`, `help` and `choices` as needed. Params reach `inputs`, `outputs`, `transform` and `run`. In a terminal, pf asks for a required flag that was left off (a pick when it has `choices`).
8. **CSV values are text.** A CSV source gives every cell as a string (empty cell: empty string); convert them on purpose with a `convert({ ... })` conversion (`field.int`, `field.number`, `field.date`, `field.bool`). Money and big numbers go through `field.decimal` (exact text, e.g. `.shift(-2)` for cents) or stay strings, never through floating point.
9. **No third-party runtime dependencies.** The `@pulpfixer/*` packages are the only ones.

### Anonymization

To copy tables with personal data taken out, define a **policy**: every column of every table gets a rule, and the policy makes the pipe (`anonymization`, `anon` and `policy.pipe` from `@pulpfixer/plugin-io/api`).

```ts
const policy = anonymization({
  key: 'acme', // pf io key create acme (the key is never in the code or the output)
  tables: {    // copied in this order, parents first
    users: { id: anon.keep(), email: anon.email(), name: anon.name(), born: anon.date.year(), notes: anon.null() },
    orders: { id: anon.keep(), user_id: anon.keep(), customer_email: anon.email(), total: anon.keep() },
    sessions: anon.skip(),
  },
});
// pipes: { staging: policy.pipe({ summary, from: (table) => dbSource(...), to: (table) => dbSink({ connection, table }) }) }
```

- **Every column needs a rule**, and a column without one stops the pipe. Rules: `keep`, `null`, `const`, `redact`, `hash`, `email`, `name`, `firstName`, `lastName`, `username`, `phone`, `street`, `city`, `ip`, `uuid`, `text`, `mask`, `truncate`, `date.year` / `month` / `shift`, `number.round`, `custom`.
- **Never `keep()` a column that could identify a person or leak a secret** (names, emails, phones, addresses, birth dates, free text, notes, tokens, IP addresses, anything the user did not clearly call harmless). Ask for the table definitions (you have no database tools) and propose a rule for each column; when unsure, use `anon.null()` or a keyed fake, and say so.
- Keyed rules (the fakes, `hash`, `date.shift`) give the same output for the same input under one key, in every table, so joins and foreign keys still match. Give the key a name, tell the user to run `pf io key create <name>`, never write or print a key. Use `date.shift({ days, by: 'user_id' })` so the dates of one person move together.
- A pipe made by `policy.pipe` refuses an output that is its own input (the same connection or file). Do not set `allowSameConnection` unless the user asks for an in-place change.
- For a custom pipe use `from(inputs.users!).convert(policy.table('users')).to(outputs.users!)`. Test with `memorySource` / `memorySink` and a key in the environment (`PF_ANON_KEY_<NAME>`), and check that no real value reaches the output.

### mxspec (JSON specs and formulas)

A conversion or an anonymization policy can also be an **mxspec** file, pf's JSON language for them, named `specs/<name>.mxspec.json` and loaded with `loadConversion(new URL('../specs/orders.mxspec.json', import.meta.url)).converter` or `loadAnonymization(...).policy` (both from `@pulpfixer/plugin-io/api`). The result is the same object the code makes, so it is a `transform` or a `policy.pipe(...)`. Add `specs` to `files` in `package.json` so the specs are published. The bundled `mxspec` skill (`pf skill mxspec`, or `pf_skill` from the agent) is the workflow and has a reference of every type, rule and function; the pf docs (`pf docs`) have the mxspec section with the grammar and the principles.

```json
{
  "kind": "conversion",
  "version": 1,
  "fields": {
    "id": "order_id",
    "label": "=first & ' ' & last",
    "total": { "type": "decimal", "from": "cents", "shift": -2 },
    "status": { "type": "oneOf", "values": ["open", "paid"], "optional": true }
  }
}
```

- A field is a column name, a formula (a string starting with `=`) or a typed field (`type`: `text`, `number`, `int`, `decimal`, `bool`, `date`, `json`, `oneOf`, `const`, `object`, with `from` or `expr`, the modifiers of that type, `map`, `optional`, `default`, `catch`). An anonymization policy has `kind: "anonymization"`, a `key` and `tables`, each column a rule name or `{ "rule": ..., options }`, a table `"skip"`; `anon.custom` is code only, `"expr"` takes a formula over `value` and the row.
- Formulas are a small safe language, not JavaScript: operators `& + - * / % = != < and or not ??`, functions such as `upper`, `trim`, `left`, `replace`, `decimal`, `round`, `date`, `add_days`, `format_date`, `if`, `coalesce`, `is_empty`, `in`, and `col('odd name')` for a column with spaces. Money goes through `decimal(...)`, text is joined with `&`, an empty CSV value is an error until it is `optional`, `default` or `coalesce`d. The full list is in the pf docs (mxspec, Formulas), the `mxspec` skill's `reference.md` and `node_modules/@pulpfixer/plugin-io/schemas/*.schema.json`; set `"$schema"` to the file for editor help.
- `pf io check specs/orders.mxspec.json` validates a spec and shows what it does (it reads no data and no key); `pf io convert specs/orders.mxspec.json sample.csv --limit 5` runs it over a file (add `--table users` for a policy). Use them before wiring the spec into a pipe. A spec error names the JSON path of the problem; fix it there, never work around it in code.
- Do the same review for a JSON policy as for a code one: a rule for every column, and no `keep` on a column that could identify a person.

## Running pf in this repo

The global pf, run here, treats this checkout as `@pulpfixer/pipe-{{name}}`. The menu and `pf actions --all` list one action per pipe (`{{name}}:<pipe>`, icon `play`) and a dry-run twin (`{{name}}:<pipe>:dry-run`, icon `beaker`). None is a button until `pf actions feature {{name}}:<pipe>`. The first run asks before loading this build; `pf repo` remembers the yes. Update `@pulpfixer/plugin-io` when the command works but the actions do not appear.

## Testing

- Logic: run the pipe body on `memorySource([...])` and `memorySink(out)` with `runPipe` (see `tests/pipes.test.ts`), or test `transform` as a plain function.
- SQL: register the fake driver, run `pf {{name}} <pipe> --yes` through `plugin.commands[0].run(...)` and check the statements sent (`log[i]`).
- Files: write a CSV into a temp folder, run the pipe, read the result back.
- Check `--dry-run` writes nothing.

Run `pnpm test` and `pnpm typecheck` (or `pf test`, `pf_run test`).

## Versions and publishing

- After a change, bump the version with `pf ver` (it lists the ready-to-run bump commands; `pf_bump` from the agent): `minor`, or `major` when a pipe is renamed or removed or its flags change incompatibly. Never edit the version by hand.
- Publishing goes to cellars as `@pulpfixer/pipe-{{name}}`: `pf ps` (runs `publish:cellars`: typecheck, test, `pnpm publish`). It always asks first. **Publish only when the user asks.**
- Cellars treats `@pulpfixer/pipe-` as a **clearance** prefix: the package is created restricted on its first publish, so only users with the clearance role can see or install it (`pf plugin install pipe-{{name}}`); others get a 404. A cellars administrator must have marked the prefix before the first publish.
