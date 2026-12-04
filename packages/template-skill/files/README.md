# @pf-skills/{{name}}

An agent skill for [pf](https://cellars.staging.pangenea.com/): {{summary}}

## Install

```bash
pf skill install {{name}}                 # into ~/.pf/skills (pf agent and pf_skill find it)
pf skill install {{name}} --to claude     # or into an agent's own skills folder (cursor, claude, agents)
pf skill {{name}}                         # run it
```

## Develop

```bash
pnpm test
pf ps            # publish to cellars (asks first)
```

The skill is `SKILL.md`; the rules for writing one are in `AGENTS.md`.
