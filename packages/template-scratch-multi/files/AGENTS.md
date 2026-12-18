# {{name}}

{{summary}}. A **multi-level scratch repo**: a place to try a bigger idea with pf around it, its tools grouped in toolsets. It is private and never published. It starts with a small working sample so there is something to run, test and grow from; replace any of it freely.

## Layout

| Path | What |
|------|------|
| `src/lib.ts` | plain functions with no input or output of their own (`greet`, `countText`, `table`, `listing`, `cleanLines`, `pack`): put the logic here |
| `src/cli.ts` | `main(args, io)`: the commands (`hello`, `count`, `fetch list|read`, `clean`, `pack`, `help`), returns the exit code; output goes through `io` so tests can capture it |
| `src/index.ts` | the entry point: runs `main` on the command line arguments |
| `tests/*.test.ts` | `node:test` tests for the library and the CLI |
| `pulpfixer.json` | pf's view of the repo: `hello` and `list` (`pf hello`, `pf list`), the `data` toolset (`pf data`, with `fetch list|read`, `clean` and `pack`), the featured `dev`, `test` and `repo` buttons, and the `id` that `pf rp` owns (keep it) |

## Running it

- `pf r` (`pnpm dev`): runs the CLI and reruns it on every change.
- `pnpm start <command> [args]`: runs it once (`pnpm start count README.md`).
- `pf hello [name]`: the sample command from `pulpfixer.json`.
- `pf data`: the **toolset** `data`: a `commands` entry that holds `commands` instead of a `run` opens as a submenu in the menu. `pf data fetch` is a toolset inside it (`pf data fetch list [folder]`, `pf data fetch read <file>`), `pf data clean <file>` and `pf data pack <file>` are plain tools.
- `pf list`: lists this repo's commands (`pnpm ask`, which `pf rp` installs). The Repo Identity card also shows dev, test and pf repo.
- `pnpm test`, `pnpm typecheck` (or `pf test`).

## Growing the toolsets

- A tool is a `commands` entry with a `run`; a toolset is one with `commands` and no `run`. Toolsets nest at most **3 levels** deep; names are lowercase letters, digits and dashes.
- Nest when a group has more than about five tools or when tools share a first step (`fetch list`, `fetch read`). Do not nest for its own sake: one level is enough for a handful of tools.
- One verb per tool, a `description` on every tool and toolset (it is the menu text), and the same words in `cli.ts` and `pulpfixer.json` so `pf data fetch list` runs `pnpm start fetch list`.
- A tool's arguments follow it: `pf data clean in.txt` runs `pnpm --silent start clean in.txt`.
- Keep a top-level `hello` command: pf recognizes a scratch repo by it.

## Rules

1. Keep the logic in plain functions and test them; keep reading files, the network and printing in `cli.ts`.
2. No secrets in the repo: no tokens, passwords or keys in code or config. Read them from the environment when an experiment needs one.
3. No runtime dependencies unless the user asks for one; Node's built-ins go a long way.
4. Data the user brings (exports, dumps, CSV files) stays out of git: put it under `.pf/` (ignored) or a folder you add to `.gitignore`.

## When it grows up

- A set of named database queries becomes a query package: `pf new query <name>`.
- Scripted IO (database to CSV and the like) becomes a pipe package: `pf new pipe <name>`.
- Versions: `pf ver` lists the bump commands (`pf rp` set it up). Never edit the version by hand.
