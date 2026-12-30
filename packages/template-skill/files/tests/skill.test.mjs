import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const pkg = JSON.parse(read('package.json'));

/** The `key: value` lines between the `---` markers of SKILL.md. */
function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(m, 'SKILL.md starts with a --- frontmatter block');
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

test('SKILL.md is named like the package and says when to use it', () => {
  const fm = frontmatter(read('SKILL.md'));
  assert.equal(`@pf-skills/${fm.name}`, pkg.name, 'the skill name is the package name: pf installs it into a folder of that name');
  assert.match(fm.name, /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
  assert.ok(fm.description && fm.description.length >= 20, 'the description is what an agent matches against: say what it does and when to use it');
});

test('the package ships the files the skill names', () => {
  for (const f of pkg.files) assert.ok(fs.existsSync(path.join(root, f)), `${f} is listed in package.json files but is missing`);
  const text = read('SKILL.md');
  for (const m of text.matchAll(/scripts\/[\w.-]+\.(?:mjs|js|sh)/g)) assert.ok(fs.existsSync(path.join(root, m[0])), `SKILL.md names ${m[0]}, which does not exist`);
});

test('no token or secret is written into the skill', () => {
  for (const f of ['SKILL.md', 'reference.md', ...fs.readdirSync(path.join(root, 'scripts')).map((s) => `scripts/${s}`)]) {
    assert.doesNotMatch(read(f), /NPM_TOKEN=\S|_authToken=[^$\s]|-----BEGIN [A-Z ]*PRIVATE KEY-----/, f);
  }
});

test('the sample script runs', () => {
  const out = execFileSync(process.execPath, [path.join(root, 'scripts', 'hello.mjs'), 'Ana'], { encoding: 'utf8' });
  assert.equal(out, 'hello Ana, from the {{name}} skill\n');
});
