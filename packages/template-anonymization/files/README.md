# {{name}}

{{summary}}

An **anonymization project** for pf: connections to databases and S3 buckets, mxspec policies and conversions, and sets of jobs that run in parallel processes. Everything is declared in `anon.project.json`; the code in `src/` only reads it and runs it.

```
pf {{name}} check                  validate the project and every spec (reads no data and no key)
pf {{name}} connections            what each connection points at
pf {{name}} plan --set refresh     the stages a run goes through (--from <stage> / --only <stage> pick some)
pf {{name}} run --set refresh --dry-run   show what would run, write nothing
pf {{name}} run --set refresh      run it (asks first; --yes without a terminal)
pf {{name}} run --job users        one job
```

## Set up

1. `pnpm install`
2. `pf io key create {{name}}`: the secret key of the policy. It lives in `~/.pf/io/keys`, never in this repo. Under one key the fakes are the same in every process and every run, so foreign keys still match. (On another machine, `PF_ANON_KEY_<NAME>` can hold it.)
3. `pf db add {{name}}-source` and `pf db add {{name}}-target`: the databases. pf keeps the passwords (keychain, `env:NAME` or prompt). The S3 bucket uses your AWS profile (`profile` in the connection, or the usual environment).
4. Edit `anon.project.json` and the files in `specs/` (or ask the agent: `pf a`).

## The project file

| Part | What |
|------|------|
| `connections` | named places: `db` (a `pf db` connection), `s3` (a bucket and an optional key prefix, region, AWS profile or endpoint), `file` (a folder in this project, used by the tests). **Never a password or a key.** |
| `jobs` | one mxspec spec applied from one end to another. An anonymization policy job names its `tables`; a conversion job does not |
| `sets` | `stages`: each a list of job ids, or `{ "id", "label", "jobs" }` to name it. The jobs of a stage run in parallel processes (`--jobs n`, default up to 4); a stage starts when the one before it has worked |

A job's ends: a `db` end is a `table` (a policy job defaults to its table names); an `s3` or `file` end is a `key`, and an s3 input may use a `prefix` (every object under it) and a `suffix`. `{table}` in a key stands for the table, so a job with several tables writes one object per table. The format comes from the file name (`.csv`, `.tsv`, `.json`, `.jsonl`, `.ndjson`, `.xlsx`), or `format` and `options`.

A job may also be a **`pf` command** instead of a copy, for steps like packing the output for delivery: `"zip": { "pf": ["excel-pack", "build"] }` (runs in this folder, no shell; `writes: false` for a read, `dry: true` when the command takes `--dry-run`, otherwise it is skipped on a dry run; `yes: true` adds `--yes`).

## How it runs

`run` is a **saga**: the stages of the set in order, each job a step. It shows the plan, asks once, then starts one `pf {{name}} job <id>` process per job, with a limit on how many run at once. On a terminal the run screen shows the current stage, each job's progress bars and its log (`--plain` for plain lines); each process reads the key itself (the key is never on a command line) and its output is also kept in `.pf/logs/<time>-<set>/<id>.log`. When a job fails, no new job starts in its stage, the running ones finish, and later stages are skipped; resume with `--from <stage>` (the screen has a Resume button). `--only <stage>` runs one stage.

Jobs that depend on each other's data (a `scrub` rule with `known` learns values from the earlier tables of **the same process**) belong in one job with several `tables`, in the policy's order.

A job refuses to write where it reads, and two jobs of one stage may not write the same place.

See `AGENTS.md` for the rules the agent follows.
