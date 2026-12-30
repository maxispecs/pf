# @pf-skills/{{name}}

An **agent skill** published for pf: a `SKILL.md` that teaches an agent one task, with optional helper scripts. It has no runtime code of its own and no dependencies.

- Package: `@pf-skills/{{name}}`, installed with `pf skill install {{name}}` (`pf skill update`, `pf skill remove {{name}}`)
- The package **is** the skill folder: `SKILL.md` at the package root, plus `reference.md` and `scripts/`. pf installs it into a folder named `{{name}}`, so the `name` in the frontmatter must be `{{name}}` (the test checks it).
- The `skill` skill (bundled with pf) walks through the work: `pf skill skill`, or `pf_skill` from the agent. The concepts page of the pf docs (`pf docs`, "Skills") says where skills are found.

## Layout

| Path | What |
|------|------|
| `SKILL.md` | frontmatter (`name`, `description`) and the instructions |
| `reference.md` | details the agent needs only sometimes, linked from `SKILL.md` |
| `scripts/` | deterministic helpers (plain Node, no dependencies); `SKILL.md` says when to run each |
| `tests/skill.test.mjs` | frontmatter, listed files, no secrets, the sample script |
| `pulpfixer.json` | pf's view of the repo (keep its `id`; `pf rp` owns it) |
| `.npmrc` | cellars registry; the token comes from `${NPM_TOKEN}`. Never write a token into any file |

## Writing the skill

1. **The description decides when the skill is used.** One or two sentences: what it does and *when to use it* ("Use when the user ..."). Specific beats general: an agent matches requests against it.
2. **Write for an agent that reads it cold.** Numbered steps, in order; what to ask the user; which pf tools to call (`pf_commands`, `pf_run`, `pf_bump`); what never to do. No history, no marketing.
3. **Keep `SKILL.md` short** (a page). Long lists, formats and edge cases go in `reference.md`, linked from the step that needs them.
4. **Scripts for anything deterministic.** A script is tested and the same every time: plain Node (or shell), no dependencies, no network unless the skill is about the network, `--dry-run` for anything that writes. Name them in `SKILL.md` as `scripts/<file>` (the test checks they exist) and list the folder in `package.json` `files`.
5. **No secrets, hosts or personal data** in any file: the package is published. Tell the agent where a secret comes from (an environment variable, the keychain, `pf db` connections), never what it is.
6. **Never publish or deploy from a skill's steps** unless the user asked for it in that conversation; say so in the steps that could.

## Testing

`pnpm test` checks the frontmatter, the files `SKILL.md` names, that no secret is present, and the sample script. Add a test for each script you write (run it with `execFileSync`, check its output and exit code).

## Versions and publishing

- After a change, bump the version with `pf ver` (it lists the ready-to-run bump commands; `pf_bump` from the agent): `minor`, or `major` when the skill's steps change incompatibly. Never edit the version by hand.
- Publishing goes to cellars as `@pf-skills/{{name}}`: `pf ps` (runs `publish:cellars`: test, `pnpm publish`). It always asks first. **Publish only when the user asks.**
