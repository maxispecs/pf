# @pf-plugins/{{name}}

{{summary}}. A [pf](https://cellars.staging.pangenea.com/) plugin: once installed, `pf {{name}}` is a command of pf.

## Install

```bash
pf plugin install {{name}}
pf {{name}}                       # the sample command
pf plugin                         # lists it
```

## Develop

```bash
pnpm install
pnpm test
pnpm build
pf ps            # publish to cellars (asks first)
```

The rules for writing a plugin are in `AGENTS.md`. The sample command in `src/index.ts` says hello: replace it with the real thing.
