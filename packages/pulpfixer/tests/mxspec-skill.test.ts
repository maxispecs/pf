import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ANON_RULE_INFO, ANON_RULE_NAMES, CONVERSION_FIELD_KEYS, CONVERSION_TYPES, FORMULA_FUNCTIONS } from '@pulpfixer/plugin-io/api';
import { bundledSkillsDir, discoverSkills, parseSkillFile } from '../src/skills/discover.js';

const dir = path.join(bundledSkillsDir(), 'mxspec');
const skill = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
const reference = fs.readFileSync(path.join(dir, 'reference.md'), 'utf8');

test('mxspec skill: frontmatter names it and says when to use it', () => {
  const parsed = parseSkillFile(skill, 'x');
  assert.equal(parsed.name, 'mxspec');
  assert.match(parsed.description, /\.mxspec\.json/);
  assert.match(skill, /\[reference\.md\]\(reference\.md\)/);
});

test('mxspec skill: reference.md lists every function, type, field key, rule and rule option', () => {
  for (const fn of FORMULA_FUNCTIONS) assert.ok(reference.includes(`\`${fn}(`), `function ${fn} is missing`);
  for (const type of CONVERSION_TYPES) assert.ok(reference.includes(`| \`${type}\` |`), `type ${type} is missing`);
  for (const keys of Object.values(CONVERSION_FIELD_KEYS)) {
    for (const key of keys) assert.ok(reference.includes(`\`${key}\``), `field key ${key} is missing`);
  }
  const rules = reference.slice(reference.indexOf('## Anonymization'), reference.indexOf('## Formulas'));
  for (const rule of ANON_RULE_NAMES) assert.ok(rules.includes(`| \`${rule}\` |`), `rule ${rule} is missing`);
  for (const [rule, info] of Object.entries(ANON_RULE_INFO)) {
    const row = rules.split('\n').find((l) => l.startsWith(`| \`${rule}\` |`)) ?? '';
    for (const option of Object.keys(info.options)) assert.ok(row.includes(`\`${option}\``), `option ${option} of ${rule} is missing`);
  }
});

test('mxspec skill: pf finds it among the bundled skills', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mxspec-skill-'));
  try {
    const found = discoverSkills(null, {}, home, bundledSkillsDir(), null).find((s) => s.name === 'mxspec');
    assert.ok(found);
    assert.equal(found.dir, dir);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
