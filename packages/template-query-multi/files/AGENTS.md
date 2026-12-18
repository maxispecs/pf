# @pulpfixer/query-{{name}}

A **multi-level query package** for pf (queries grouped in a saga of stages): a plugin that turns named SQL queries on one database into the command `pf {{name}}`. It holds only the queries and what is done with their rows. Connections, drivers and credentials belong to pf (`pf db`), never to this repo.

- Command: `pf {{name}} <query> [--param value ...] [--json|--csv] [--db <connection>]`
- Connection it uses by default: `{{connection}}` (users create it with `pf db add {{connection}} --driver {{driver}}`)
- Database: {{driver}}
- Sample: the saga `refresh` (`pf {{name}} refresh [--note <text>]`): stages **prepare** (`ping`, `ensure-log`), **load** (`record`) and **report** (`report`) over the table `refresh_log`; replace them with the real work
- API: `@pulpfixer/plugin-db/api` (`defineQueries`, `sql`, the `Db` methods). The guide is the "Writing a query package" page of the pf docs (`pf docs`).
- The `query-package` skill (bundled with pf) walks through the work: `pf skill query-package`, or `pf_skill` from the agent.

## Layout

| Path | What |
|------|------|
| `src/index.ts` | `export default defineQueries({ ... })`: every query lives here (split into `src/queries/*.ts` when it grows, and import them) |
| `tests/*.test.ts` | tests with a fake driver: they check the SQL each query sends and what it does with the rows. No database needed |
| `pulpfixer.json` | pf's view of the repo (keep its `id`; `pf rp` owns it) |
| `.npmrc` | cellars registry; the token comes from `${NPM_TOKEN}`. Never write a token into any file |

## Writing queries

Each entry in `queries` is `{ summary, params?, writes?, run(db, params, { ctx, dryRun }) }`.

```ts
monthly: {
  summary: 'Recognized revenue per product for a month',
  params: { month: { required: true, help: 'YYYY-MM' }, limit: { type: 'number', default: 50 } },
  run: (db, { month, limit }) => db.all(sql`
    SELECT product, SUM(amount) AS recognized
    FROM revenue_schedule
    WHERE period = ${month}
    GROUP BY product
    ORDER BY recognized DESC
    LIMIT ${limit}`),
},
```

Rules:

1. **SQL only through the `sql` tagged template.** Every `${value}` is a bound parameter. Use `sql.id(name)` for a table or column name chosen at run time, and only from a fixed list (a param with `choices`). `sql.raw` is only for fixed text written here, never for a value from a flag.
2. **Read-only unless it says otherwise.** A query that changes data needs `writes: true`: pf then asks for confirmation and honors `--dry-run`. Without it, `db.exec`, `db.insert`, `db.update` and `db.deleteFrom` throw. `update` and `deleteFrom` need a where.
3. **No connection details or secrets in the code**: no hosts, users, passwords or DSNs. The connection name (`{{connection}}`) is the only link to the database; `--db` picks another.
4. **The schema comes from the user.** You have no database tools and must not try to connect: ask for the table definitions (DDL, a migration folder, or a description) and for what each query should answer. Do not guess column names.
5. **Params**: a camelCase name is a kebab flag (`productId` is `--product-id`); `type` is `string` (default), `number` or `boolean`; `required`, `default`, `help` and `choices` as needed. In a terminal, pf asks for a required flag that was left off (a pick when it has `choices`).
6. **Money and big numbers**: DECIMAL and BIGINT values may arrive as strings (MySQL, PostgreSQL `numeric` / `int8`). Keep them strings or convert them deliberately, never through floating point.
7. **Post-processing** is plain TypeScript in `run`: return an array of row objects (or what `db.query` gives).
8. **No third-party runtime dependencies.** `@pulpfixer/plugin-db` and `@pulpfixer/kit` are the only ones.

### Sagas: stages of steps

A **saga** is a named run of **stages**; each stage has **steps**: a query of this package, a `pf` command or a shell command. Use one for a bigger job: what must finish before the next part starts is a stage (prepare, load, report), what can happen at the same time is two steps of one stage (`limit` says how many at once).

```ts
sagas: {
  refresh: {
    summary: 'Prepare, load and report',
    params: { note: { default: 'refresh' } },
    stages: [
      { id: 'prepare', label: 'Prepare', steps: [{ query: 'ping' }, { query: 'ensure-log' }] },
      { id: 'load', label: 'Load', steps: [{ query: 'record' }] },
      { id: 'report', label: 'Report', steps: [{ query: 'report' }, { pf: ['other-package', 'notify'], writes: true }] },
    ],
  },
},
```

- `pf {{name}} refresh [--note <text>] [--from <stage>] [--only <stage>] [--db <connection>] [--dry-run] [--yes] [--plain]` runs the stages in order under the progress screen and asks **once**, listing every step that writes (a `writes: true` query, a `pf` or `run` step unless `writes: false`). A failure prints the `--from <stage>` to resume at. Exit 2 usage, 1 failure, 130 cancelled.
- A query step hands the saga's parameters on to the query by name (or maps them: `{ query: 'record', params: (p) => ({ note: p.label }) }`); its rows are counted, not printed. **Keep every query runnable alone** (`pf {{name}} record --note x`): that is how a stage is repeated and tested.
- No transaction spans stages: a stage that finished stays done when a later one fails. Make each stage safe to run again (`CREATE TABLE IF NOT EXISTS`, upserts) or say in its summary that it is not.
- A step that is not a query (`pf`, `run`) is skipped under `--dry-run` unless a `pf` step says `dry: true` (the command takes `--dry-run` itself). A read query after a write that a dry run skipped can find nothing: `report` checks `q.dryRun` for that reason.
- Saga, query and pipe names share one name space and may not use the flags of the command itself (`from`, `only`, `yes`, `dryRun`, `plain`, `noUi`, `db`, `json`, `csv`, ...) as parameter names.
- Add a stage when a part has its own failure mode or its own rerun; do not add one only to rename a step.

## Running pf in this repo

The global pf, run here, treats this checkout as `@pulpfixer/query-{{name}}`. The menu and `pf actions --all` list one action per query (`{{name}}:<query>`, icon `play`). A query with `writes: true` also gets `{{name}}:<query>:dry-run` (icon `beaker`). None is a button until `pf actions feature {{name}}:<query>`. The first run asks before loading this build; `pf repo` remembers the yes. Update `@pulpfixer/plugin-db` when the command works but the actions do not appear.

## Testing

Every query gets a test in `tests/` that registers the fake driver, runs `pf {{name}} <query>` through `plugin.commands[0].run(...)` and checks both the SQL text and values sent (`log[i]`) and the output. Answer the fake with rows shaped like the real table. Run `pnpm test` and `pnpm typecheck` (or `pf test`, `pf_run test`).

## Versions and publishing

- After a change, bump the version with `pf ver` (it lists the ready-to-run bump commands; `pf_bump` from the agent): `minor`, or `major` when a query is renamed or removed or its flags change incompatibly. Never edit the version by hand.
- Publishing goes to cellars as `@pulpfixer/query-{{name}}`: `pf ps` (runs `publish:cellars`: typecheck, test, `pnpm publish`). It always asks first. **Publish only when the user asks.**
- Cellars treats `@pulpfixer/query-` as a **clearance** prefix: the package is created restricted on its first publish, so only users with the clearance role can see or install it (`pf plugin install query-{{name}}`); others get a 404. A cellars administrator must have marked the prefix before the first publish.
