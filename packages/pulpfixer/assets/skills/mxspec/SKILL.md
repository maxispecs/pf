---
name: mxspec
description: Write, review or fix mxspec specs (*.mxspec.json), pf's JSON language for row conversions and anonymization policies with safe formulas, and design other declarative formats the mxspec way. Use when the user wants a conversion or anonymization policy as a file, mentions mxspec, a .mxspec.json file, pf io check or pf io convert, asks for a new declarative JSON format, or works in an anonymization project (anon.project.json, pf new anon).
---

# mxspec

mxspec is pf's language for declaring how rows are shaped: a JSON document of `kind` `conversion` (each output field from a column, a formula or a typed field) or `anonymization` (a rule for every column of every table, under a secret key), with computed values written as formulas. It compiles to the same `convert(...)` and `anonymization(...)` objects as TypeScript, and is checked completely when it loads.

The full reference is in the docs (`pf docs`, section mxspec). [reference.md](reference.md) next to this file lists every type, key, rule, operator and function.

## Workflow

1. **Get the columns, not the data.** Ask the user for the column names and types of each input (a header line, a schema, a few made-up rows). Never open, read or run anything over real data: rows can hold personal data, and there are no agent tools for IO on purpose.
2. **Pick the kind.** Reshaping rows (types, names, computed fields) is a `conversion`. Taking personal data out of tables is an `anonymization`. Dropping or splitting rows is neither: that stays `filter` / `flatMap` in the pipe's code.
3. **Write the file** as `specs/<name>.mxspec.json`, starting with the header and a `$schema` for the editor:
   ```json
   { "$schema": "../node_modules/@pulpfixer/plugin-io/schemas/conversion.schema.json", "kind": "conversion", "version": 1, "fields": {} }
   ```
   Use a plain column name when it is copied as it is, a typed field when it must be converted, and a formula (`"=..."` or `"expr"`) only for a value computed from several columns.
4. **Check it** with `pf io check specs/<name>.mxspec.json`. It reads no data and no key, and prints each field or column with how it is made. Fix every error at the JSON path it names.
5. **Wire and test it** in a pipe package: `loadConversion(new URL('../specs/<name>.mxspec.json', import.meta.url)).converter` (or `loadAnonymization(...).policy`), add `specs` to `files` in `package.json`, and write a test that calls the converter on made-up rows, including one that must fail. The user runs `pf io convert` on real files.

## Principles

Follow these when you write a spec, and when you design any new declarative format for pf.

1. **Data, not code.** Declarative JSON; formulas are parsed and checked, never evaluated as JavaScript. Nothing is reachable but the row.
2. **The spec looks like what it produces.** The keys of `fields` are the output row, in order.
3. **Strict, no guessing.** An empty value is an error unless the field says `optional`, `default` or `catch`. Money is `decimal`, never floating point.
4. **Fail closed.** Unknown keys, types, rules and functions are refused; in a policy every column needs a rule.
5. **Errors point at the place** (JSON path, did-you-mean, the character in a formula) and **never repeat a data value**.
6. **Deterministic.** No clock, no randomness; the same input and key give the same output.
7. **Order-independent.** One meaning per key; modifiers run in one documented order whatever their order in the file.
8. **A versioned header.** `kind` and `version` on every document; a newer version is refused.
9. **The same objects as code.** What a spec cannot say stays in code (`anon.custom`, custom formula functions).
10. **A small, closed vocabulary**, kept equal across the docs, the JSON Schema and the code by tests.

## Reviewing an anonymization policy

Go through every column of every table with the user and ask: is it personal, alone or combined with others? Then:

- `keep` only a column you know is not personal (ids, status codes, amounts that identify nobody). Say why in the review.
- Prefer the keyed fakes (`email`, `name`, `phone`, `hash`, ...) for anything that must stay joinable, and `null` / `redact` for what nobody needs.
- Use `as` to give two columns one namespace when their fakes must match (the same person's email in two tables), and `date.shift` with `by` so one person's dates move together.
- `expr` is **not keyed**: `left(value, 1)` is the same for everybody with that initial under any key. Never use it to hide a value, only to coarsen one.
- Free text (`notes`, `comment`) is `null` or `redact`: it can hold anything.
- The key's name goes in the file, never the key. The user creates it with `pf io key create <name>`.

## Anonymization projects

`pf new anon <name>` makes a repo (`pf template apply anonymization`) that runs mxspec specs against real connections, many in parallel. The agent edits declarations; the user runs them. The sample set `full` is three stages: **import** (source tables as they are into `.pf/staging`, raw data that is git-ignored and never leaves the machine), **anonymize** (a policy job per table into the target) and **output** (a file in the bucket); keep that shape when adding tables, give every new job to its stage, and keep `refresh` and `archive` as the stages that run alone.

- `anon.project.json` (kind `anonymization-project`) holds `connections` (`db`: a `pf db` connection name; `s3`: bucket, optional key prefix, region, AWS profile; `file`: a folder in the project), `jobs` (one spec from one end to another: `spec`, `tables` for a policy, `from`, `to`) and `sets` (`stages`: each a list of job ids, or `{ id, label, jobs }` to name it; the jobs of a stage run in parallel processes, stages run in order, and the run is a saga with its stages shown on the run screen, `--from <stage>` / `--only <stage>`). A job that is not a copy is `{ "pf": ["words", "after", "pf"] }` (no shell; `writes: false`, `dry: true`, `yes: true`): use it for download or pack steps. `{table}` in a key stands for the table. **Never put a password, token, access key or key material in it.**
- Start every change with `pf <name> check` (reads no data and no key), then `pf <name> plan --set <set>`, then `pf <name> run --set <set> --dry-run`. Run without `--dry-run` only when the user asks: it writes to the outputs.
- A job never writes where it reads, and two jobs of a stage never write the same place (`check` enforces both). Give one policy job per table, or one job with several `tables` when a `scrub` rule with `known` must learn names from earlier tables (the learned values live in one process).
- Create the key once with `pf io key create <name>`; every process reads it itself, so fakes agree across tables and runs. Never print, copy or pass the key.
- Specs live in `specs/<name>.mxspec.json` and follow the workflow above; the review rules for policies apply to every table the project touches.
- Test with local `file` connections (see `tests/job.test.ts` in the repo), never with real data.

## Common mistakes

- `"total": "price * qty"` is a column named `price * qty`. A formula starts with `=`: `"=price * qty"`.
- `+` on text: join with `&` (`first & ' ' & last`).
- `==`, `||`, `!`: write `=`, `or`, `not`.
- A column with spaces or a keyword name (`First Name`, `and`): `col('First Name')`.
- `"truncate"` alone: a rule with a required option needs the long form `{ "rule": "truncate", "length": 3 }`.
- `default` together with `optional`: they exclude each other; `default` already covers no value.
- `from` together with `expr`: a field reads one or the other.
- Floating point money: `{ "type": "decimal", "from": "amount_cents", "shift": -2 }` or `decimal(price * qty, 2)`.
- A modifier order assumption: `round` runs after `div` and `times` whatever their order in the file. For another order, use a formula.
- Expecting `now()`, regular expressions or loops: they do not exist on purpose. Compute such values in code.

## Designing another declarative format

When pf needs a new declarative file (not mxspec itself), apply the same principles: a `kind` and `version` header, strict keys with did-you-mean, one meaning per key, errors with a path and never a value, no evaluation of code, a JSON Schema that a test keeps equal to the code, and a docs page. Reuse the formula language (`compileFormula` from `@pulpfixer/plugin-io/api`) rather than inventing another expression syntax.
