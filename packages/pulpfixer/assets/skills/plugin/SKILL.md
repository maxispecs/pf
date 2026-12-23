---
name: plugin
description: Create or fill in a pf registry plugin (@pf-plugins/<name>), new pf commands (and optionally menu entries or agent tools) installed with pf plugin install and published to cellars. Use when the user wants to extend pf with their own command or tool, or asks how to write or publish a pf plugin.
---

# Plugin

A registry plugin adds commands to pf. It is the package `@pf-plugins/<name>`, installed with `pf plugin install <name>`; pf imports its default export (a `Plugin` from `@pulpfixer/kit/plugin`) at startup and appends its commands after every built-in one (a plugin never shadows a built-in). A plugin may also add menu `entries`, agent `tools` (served by `pf mcp`), database drivers (`api: 2`) or IO adapters (`api: 3`; for just an adapter prefer the `io-adapter` skill). If the work is a command that only one repo or one person needs, a scratch action (`pf sdk scratch`) is lighter than a plugin.

## No package yet

Ask the user for the plugin name (lowercase letter first, then letters, digits, dashes; it is also the first command, `pf <name>`, so not a built-in command or shortcut) and a one-line summary. Then ask them to run (from any folder; the repo goes in the suite's repos folder, `~/dev` unless `pf suite config` says otherwise, or in `--dir <path>`):

```bash
pf template apply plugin <name>      # or: pf sdk repo plugin <name>
```

It creates `<repos folder>/plugin-<name>/` with a working sample command, tests, `AGENTS.md` and pf's repo setup. It prints the folder (`cd <path>` under "Next:"); continue inside that folder, not in the current one.

## Filling it in

1. Read `AGENTS.md` in the repo: it has the rules (kit only, no shell, `--dry-run` for anything that changes something, tool naming and approval, no secrets). Call `pf_commands` for the repo's commands.
2. Ask the user what each command does, its arguments and flags, and what it reads or changes. Decide with them which commands only read and which change something.
3. Replace the sample in `src/index.ts` and `src/hello.ts`: one `Command` per `pf <word>` (`run(ctx, args)` returns 0, 1 for a failure, 2 for a usage error), logic in plain functions you can test. Use kit for everything pf-ish (`@pulpfixer/kit/exec`, `ui/prompt`, `ui/text`, `ui/palette`, `config`, `util`): the plugin never imports `pulpfixer` itself.
4. Menu entries or agent tools only when the user wants them. A tool is named `pf_<plugin>_<verb>`, declares `readOnly`, returns no secrets or user data, and asks the user through `session.elicit` when it writes; the model never approves through an argument.
5. Tests in `tests/`: keep the shape test, and add a test per command (usage errors exit 2, `--dry-run` writes nothing) and per tool (run it directly with a fake session). Use fakes of any service, never the real one.
6. Run `install` (first time), `typecheck`, `test` and `build` with `pf_run`. Fix failures before going on.
7. Call `pf_bump` with `minor` (`major` when a command or flag changes incompatibly).

## Publishing

Publishing is the user's step: ask them to run `pf ps` (it typechecks, tests and publishes `@pf-plugins/<name>` to cellars, and asks first). Then `pf plugin install <name>` on a machine that should have it. Do not publish unasked.

Leave `.npmrc` as it is (its auth line is `${NPM_TOKEN}`) and never read, print or write a token.
