# {{name}}

{{summary}}. A multi-level scratch repo made with `pf new scratch --multi`: its tools are grouped in toolsets.

```bash
pnpm install
pf hello Ana                 # the sample pf command (pulpfixer.json)
pf data                      # the data toolset menu (fetch, clean, pack)
pf data fetch list .         # a tool of the toolset inside it
pf data clean notes.txt      # trim, drop blank and repeated lines
pf list                      # list this repo's commands
pnpm start count README.md   # lines, words and characters of a file
pf r                         # rerun the CLI on every change
pnpm test
```

The code is in `src/` (`lib.ts` the logic, `cli.ts` the commands), the tests in `tests/`. `AGENTS.md` has the rules for the coding agent.
