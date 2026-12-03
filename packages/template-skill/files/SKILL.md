---
name: {{name}}
description: "{{summary}}"
---

# {{name}}

Replace this page with the instructions an agent should follow. Write it for the agent that reads it cold: what the task is, the steps in order, what to ask the user, what never to do.

## When to use it

- Say which requests this skill is for (the description above is what the agent matches against, so keep it specific).

## Steps

1. Ask the user for what you cannot find out yourself.
2. Do the work with the repo's own commands (`pf_commands`, `pf_run`) rather than guessing tools.
3. Check the result and report what changed.

## Helper scripts

Put deterministic work in `scripts/` (plain Node, no dependencies) and have the steps call it, so the agent runs a tested script instead of improvising. The sample prints a greeting:

```bash
node scripts/hello.mjs [<who>]
```

Delete the sample when you have no script. More detail that does not belong on this page goes in `reference.md`.
