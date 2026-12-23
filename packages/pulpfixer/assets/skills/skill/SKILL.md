---
name: skill
description: Create or fill in a pf agent skill (@pf-skills/<name>), a SKILL.md plus optional helper scripts that teaches an agent one task, installed with pf skill install and published to cellars. Use when the user wants to write a new skill, package an existing one for sharing, or asks how to publish a skill.
---

# Skill

A skill is a folder with a `SKILL.md` that teaches an agent one task. Published, it is the package `@pf-skills/<name>` whose root *is* the skill folder; `pf skill install <name>` puts it in `~/.pf/skills/<name>` (or an agent's own skills folder with `--to`), and `pf skill <name>`, `pf agent` and `pf_skill` find it. For a skill only one repo needs, a plain `.cursor/skills/<name>/SKILL.md` in that repo is enough: a package is for sharing.

## No package yet

Ask the user for the skill name (lowercase letter first, then letters, digits, dashes; do not use `available`, `install`, `update`, `remove` or `run`, which are `pf skill` subcommands) and what it does and when to use it, in one line. Then ask them to run (from any folder; the repo goes in the suite's repos folder, `~/dev` unless `pf suite config` says otherwise, or in `--dir <path>`):

```bash
pf template apply skill <name>      # or: pf sdk repo skill <name>
```

It creates `<repos folder>/skill-<name>/` with a `SKILL.md`, `reference.md`, a sample script, a test, `AGENTS.md` and pf's repo setup. It prints the folder (`cd <path>` under "Next:"); continue inside that folder, not in the current one.

## Filling it in

1. Read `AGENTS.md` in the repo: it has the rules. The frontmatter `name` must stay the skill name (pf installs into a folder of that name; the test checks it).
2. Ask the user what the task is, when it should and should not trigger, which steps are always the same, and what must never happen. Look at the repo's other skills (`pf skill --list`) for tone and length.
3. Write `SKILL.md`: a specific `description` (what it does and when to use it), then short numbered steps for an agent that reads it cold. Move long lists and formats to `reference.md` and link it from the step that needs it.
4. Put anything deterministic in `scripts/` (plain Node, no dependencies, `--dry-run` for writes), name it in `SKILL.md` as `scripts/<file>`, keep `package.json` `files` in step, and add a test that runs it. Delete the sample script when there is none.
5. No secrets, hosts or personal data in any file: the package is published.
6. Run `test` with `pf_run`. Fix failures before going on. To try the skill before publishing, ask the user to symlink the checkout into `~/.pf/skills/<name>`.
7. Call `pf_bump` with `minor` (`major` when the steps change incompatibly).

## Publishing

Publishing is the user's step: ask them to run `pf ps` (it tests and publishes `@pf-skills/<name>` to cellars, and asks first). Then `pf skill install <name>` on a machine that should have it. Do not publish unasked.

Leave `.npmrc` as it is (its auth line is `${NPM_TOKEN}`) and never read, print or write a token.
