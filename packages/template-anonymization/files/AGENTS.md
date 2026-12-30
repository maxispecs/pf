# {{name}}: anonymization project

{{summary}}. A pf **anonymization project**: `pf {{name}}` runs jobs that copy data from one place to another through mxspec policies and conversions. This repo holds only the declarations and a thin runner; connections, drivers and credentials belong to pf.

## Files

| Path | What |
|------|------|
| `anon.project.json` | connections, jobs and sets (`pf {{name}} check` validates it). The only file that wires the project |
| `specs/*.mxspec.json` | the mxspec documents: `anonymization` policies and `conversion`s. Written with the `mxspec` skill (`pf skill mxspec`) |
| `src/` | the runner (`project.ts` the document, `plan.ts`, `job.ts` ends and pipes, `launch.ts` the saga (a step per job, each a child pf), `commands.ts`, `index.ts`). Change it only to change how the project runs, not what it does |
| `tests/` | tests with local files; no database, no bucket |
| `.pf/logs/` | one log per job and run (git-ignored) |

## The base: three stages

The sample set `full` is the shape most anonymization work has, as one **saga** with named stages:

1. **import** (`import-users`, `import-orders`): pull each source table, as it is, into the `staging` folder (`.pf/staging`, git-ignored, **raw personal data: it never leaves this machine and is not committed**). A conversion spec (`specs/import.mxspec.json`, `keep: true`) so nothing changes on the way.
2. **anonymize** (`users`, `orders`): the policy job per table, staging to the `target` database. Every column has a rule.
3. **output** (`orders-archive`): the anonymized orders as a CSV file in the bucket (`specs/orders-export.mxspec.json`). Packing or notifying are more steps here: a `pf` job (`{ "pf": ["excel-pack", "build"] }`) in this stage or a fourth one.

`refresh` runs only stage 2 (after an import), `archive` only stage 3. Add jobs to a stage, or a stage to `full`, rather than a parallel set; keep each stage runnable alone (`--from`, `--only`). **A dry run of `full` stops at stage 2** (stage 1 wrote nothing to stage from): use `--set full --only import --dry-run`, or `--set refresh --dry-run` once an import has run.

## Rules

- **Fail closed.** A policy gives a rule to **every column** of every table. Never add `keep` to make an error go away; say it only for a column that is not personal data (a surrogate id, an amount). Names, emails, phones, addresses, birth dates, ids of people, IPs and free text get a rule (`name`, `email`, `phone`, `street`, `date.year`, `hash`, `scrub`, `null`).
- **Never write, print, copy or log a key.** The key is made with `pf io key create <name>` and read from `~/.pf/io/keys` or `PF_ANON_KEY_<NAME>`. Only its fingerprint may be shown. Never put it in a spec, a test, a log or an argument.
- **No secrets in the repo.** Connections only *name* things: a `pf db` connection, an S3 bucket, an AWS profile. Never a password, token, access key or connection string. Never commit data (`data/`, `.pf/` and exports are ignored).
- **Never write to the source.** A job must write to a different connection, bucket or folder than it reads. `check` refuses the obvious cases; do not weaken that check.
- **Run on the real systems only on request.** Start with `pf {{name}} check`, then `pf {{name}} run --set <set> --dry-run`. Do not run without `--dry-run` unless the user asked for that run.
- **Tables that need each other's fakes** (a `scrub` rule with `known`) go in one job with several `tables`; otherwise one job per table is fine, since keyed rules give the same fake in every process.
- Parallel jobs of a stage must not write the same place. Put dependent work in a later stage.
- **A run is a saga.** Name the stages (`{ "id": "anonymize", "label": "Anonymize the tables", "jobs": [...] }`) so the run screen and `--from <stage>` / `--only <stage>` say something. A step that is not a copy (download, pack) is a `pf` job: `{ "pf": ["words", "after", "pf"] }`, no shell. It writes unless `"writes": false`, and a dry run skips it unless `"dry": true` (the command takes `--dry-run`). Never put a key or a secret in its words: the project file holds none.

## Commands

`pf {{name}} [check|connections|plan|run|job]`: see `README.md` (`run` takes `--from <stage>`, `--only <stage>`, `--jobs <n>`, `--dry-run`, `--yes`, `--plain`). `pf io check <spec>` validates one spec; `pf io convert <spec> <file> --table <t> --limit 5` shows what a spec does to a file, locally, without touching the project.

## Workflow for a change

1. Edit the spec (`specs/*.mxspec.json`) or the project file.
2. `pf {{name}} check`.
3. `pnpm test` (add a test that runs a job on local files when you add a job kind).
4. `pf {{name}} run --set <set> --dry-run`.
