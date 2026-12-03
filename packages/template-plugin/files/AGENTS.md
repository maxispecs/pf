# @pf-plugins/{{name}}

A **registry plugin** for pf: new commands (and optionally menu entries and agent tools) that pf loads at startup when the package is installed.

- Package: `@pf-plugins/{{name}}`, installed with `pf plugin install {{name}}` (`pf plugin update`, `pf plugin remove {{name}}`)
- Its entry point default-exports a `Plugin` (`@pulpfixer/kit/plugin`). A failing plugin never stops pf: pf shows why it was skipped.
- The guide is the "Writing a plugin" page of the pf docs (`pf docs`). The `plugin` skill (bundled with pf) walks through the work: `pf skill plugin`, or `pf_skill` from the agent.

## Layout

| Path | What |
|------|------|
| `src/index.ts` | the plugin: `name`, `summary`, `commands`, and optional `entries`, `tools`, `api` |
| `src/hello.ts` | the sample's logic, a plain function. Replace it; keep the logic out of `run` so it can be tested |
| `tests/*.test.ts` | the plugin's shape, its commands, its tools |
| `pulpfixer.json` | pf's view of the repo (keep its `id`; `pf rp` owns it) |
| `.npmrc` | cellars registry; the token comes from `${NPM_TOKEN}`. Never write a token into any file |

## Rules

1. **Depend on `@pulpfixer/kit` only.** A plugin never imports pf's core (`pulpfixer`) or another plugin's internals; what a plugin needs from pf is in kit (`@pulpfixer/kit/<subpath>`: `context`, `exec`, `ui/text`, `ui/prompt`, `config`, `util`...). No other third-party runtime dependencies.
2. **A command is `{ name, summary, group, usage, run(ctx, args) }`** and `run` returns the exit code: 0 done, 1 failed, 2 usage. The name is lowercase letters, digits and dashes and is not a built-in command or shortcut (a built-in always wins).
3. **Anything that changes something supports `--dry-run`** and says what it would do; destructive things ask first and need `--yes` without a terminal. Use `confirm` / `ask` from `@pulpfixer/kit/ui/prompt`; both answer null / false without a terminal, so give flags too.
4. **Output:** results on stdout (pipeable), messages on stderr. Colors come from `@pulpfixer/kit/ui/palette` (`out()` / `err()`) so `NO_COLOR` works. Never print a secret.
5. **No shell.** Run programs with `runCmd` / `capture` from `@pulpfixer/kit/exec` and an argv array, never a shell line built from user input.
6. **Agent tools** (`tools(ctx)`) are named `pf_<plugin>_<verb>` (the plugin name with its dashes as underscores), declare `readOnly`, and never return secrets. A tool that writes asks the user itself (`asksUser: true` and `session.elicit`); the model never approves through an argument. Keep `tools()` cheap and free of side effects: it runs at every `pf mcp` start. Only add tools for data that is safe to show an agent (not user data, not secrets).
7. **`api`:** a plugin with only commands, entries and tools needs none. `api: 2` is for `dbDrivers`, `api: 3` for `ioAdapters`; a newer one makes older pf versions refuse the plugin.
8. **Secrets and connections belong to the user's machine**, not to this repo: environment variables, the keychain through pf, `pf db` connections. No tokens, hosts or passwords in the code.

## Testing

`tests/plugin.test.ts` shows the shape: the plugin contract, a pure function, a command run with `buildContext(...)` and stdout captured. Add a test per command (argument errors give exit 2, `--dry-run` writes nothing) and per tool (run it directly with a fake session). Run `pnpm test` and `pnpm typecheck` (or `pf test`, `pf_run test`).

## Versions and publishing

- After a change, bump the version with `pf ver` (it lists the ready-to-run bump commands; `pf_bump` from the agent): `minor`, or `major` when a command or flag changes incompatibly. Never edit the version by hand.
- Publishing goes to cellars as `@pf-plugins/{{name}}`: `pf ps` (runs `publish:cellars`: typecheck, test, `pnpm publish`). It always asks first. **Publish only when the user asks.**
