# mxspec reference

Every name the language has, version 1. A test keeps this list equal to the code.

## Document header

| Key | Meaning |
|-----|---------|
| `kind` | `conversion` or `anonymization` |
| `version` | `1` (a newer one is refused) |
| `description` | optional text, shown by `pf io check` |
| `$schema` | optional, for the editor (`@pulpfixer/plugin-io/schemas/conversion.schema.json`, `anonymization.schema.json`) |

## Conversion

Document keys: `fields` (required, the output row in order), `keep` (`true` starts from a copy of the input row).

A field is `"column"` (copied; dotted paths go into objects), `"=formula"`, or an object with a `type`.

| `type` | Keys besides the common ones |
|--------|------------------------------|
| `text` | `trim`, `lower`, `upper` |
| `number` | `div`, `times`, `round` |
| `int` | `div`, `times`, `round` |
| `decimal` | `shift`, `places` |
| `bool` | none |
| `date` | `format` (`iso`, `epoch-s`, `epoch-ms`), `iso` |
| `json` | none |
| `oneOf` | `values` (required) |
| `const` | `value` (required), and no common key |
| `object` | `fields` (required), and no common key |

Common keys: `from` (column, default the field name), `expr` (a formula instead of `from`), `map` (replace values first), `optional`, `default` (not with `optional`), `catch`.

Order of steps: read, `map`, convert by type, modifiers (`trim` `lower` `upper`, `div` `times` `round`, `shift` `places`, `iso`), then `optional` / `default` / `catch`.

## Anonymization

Document keys: `key` (the key's name, never the key), `tables` (in copy order; each an object of column to rule, or `"skip"`).

A rule is its name or `{ "rule": name, ...options }`.

| Rule | Options |
|------|---------|
| `keep` | |
| `null` | |
| `const` | `value` (required) |
| `redact` | `text` |
| `hash` | `length` (1 to 64), `as` |
| `email` | `as` |
| `name` | `as` |
| `firstName` | `as` |
| `lastName` | `as` |
| `username` | `as` |
| `phone` | `as` |
| `street` | `as` |
| `city` | `as` |
| `ip` | `as` |
| `uuid` | `as` |
| `text` | `as` |
| `mask` | `keepStart`, `keepEnd`, `char` |
| `truncate` | `length` (required) |
| `date.year` | |
| `date.month` | |
| `date.shift` | `days` (required), `by`, `as` |
| `number.round` | `step` (required) |
| `expr` | `expr` (required): a formula over `value` and the row's columns; not keyed |
| `scrub` | `detector`, `language`, `known`, `labels`: free text; a detector finds the personal data (names, emails, phones, IBANs, ...) and each finding becomes a keyed fake (`labels` maps a label to a rule; labels: person, organization, email, phone, address, place, date, iban, account, card, id, ip, url, other). Best effort, use `null` for a column that must not leak |

## Formulas

Literals: numbers (`12`, `1.5`, `.5`; no exponent), text in `'...'` or `"..."` (a doubled quote is one quote), `true`, `false`, `null`. Names are columns (`customer.email` goes into objects); `col('Any Name')` reads any column.

Operators, loosest to tightest: `??`, `or`, `and`, `not`, `=` `!=` `<` `<=` `>` `>=`, `&`, `+` `-`, `*` `/` `%`, unary `-`. All left associative.

Null: arithmetic and functions give `null` for a `null` value (not `if`, `coalesce`, `is_null`, `is_empty`, `in`, `min`, `max`); `&` reads `null` as empty text; `and` / `or` / `not` / `if` read it as false. Missing = `null` or blank text.

| Group | Functions |
|-------|-----------|
| Text | `upper(s)`, `lower(s)`, `trim(s)`, `left(s, n)`, `right(s, n)`, `substr(s, start, [len])`, `replace(s, find, with)`, `length(s)`, `split(s, sep, n)`, `pad_start(s, width, [fill])`, `contains(s, part)`, `starts_with(s, part)`, `ends_with(s, part)`, `text(x)` |
| Numbers | `number(x)`, `int(x)`, `round(x, [places])`, `floor(x)`, `ceil(x)`, `abs(x)`, `min(a, ...)`, `max(a, ...)`, `decimal(x, [places])` |
| Dates | `date(x, [format])`, `year(d)`, `month(d)`, `day(d)`, `add_days(d, n)`, `days_between(a, b)`, `iso(d)`, `format_date(d, pattern)` with `yyyy` `mm` `dd` `HH` `MM` `SS` |
| Logic | `if(test, then, [else])`, `coalesce(a, ...)`, `is_null(x)`, `is_empty(x)`, `in(x, a, ...)` |
| Other | `json(s)`, `col('name')` |

Limits: 4096 characters, 64 levels of nesting, 1 MiB of text from one function. No `now()`, regular expressions or loops.

## Commands and API

- `pf io check <spec.mxspec.json> [--json]`: validate and outline; reads no data and no key.
- `pf io convert <spec.mxspec.json> <input> [--table <name>] [--format ndjson|csv|table] [--limit <n>]`: run over a file (the user does this, not the agent).
- `@pulpfixer/plugin-io/api`: `loadConversion`, `loadAnonymization`, `loadSpec`, `parseSpec`, `conversionFromJson`, `anonymizationFromJson`, `expr`, `compileFormula`, `SpecError`, `FormulaError`, `FORMULA_FUNCTIONS`, `CONVERSION_TYPES`, `ANON_RULE_NAMES`. Options: `{ functions: { name: (...values) => value } }` adds formula functions.
