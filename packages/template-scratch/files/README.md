# {{name}}

{{summary}}. A scratch repo made with `pf new scratch`.

```bash
pnpm install
pf hello Ana                 # the sample pf command (pulpfixer.json)
pf sample count README.md    # a tool of the `sample` toolset (pf sample opens its menu)
pf list                      # list this repo's commands
pnpm start count README.md   # lines, words and characters of a file
pf r                         # rerun the CLI on every change
pnpm test
```

The code is in `src/` (`lib.ts` the logic, `cli.ts` the commands), the tests in `tests/`. `AGENTS.md` has the rules for the coding agent.
