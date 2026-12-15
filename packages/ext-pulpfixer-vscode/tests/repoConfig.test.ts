import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editRepoName, editSection, identityVisible, isPfRepoConfig, parseSection, pickConfigFile, readRepoName, repoNameProblem } from '../src/repoConfig.ts';

test('pickConfigFile prefers pulpfixer.json and falls back to an unconverted pf.json', () => {
	assert.equal(pickConfigFile(() => false), 'pulpfixer.json');
	assert.equal(pickConfigFile(n => n === 'pf.json'), 'pf.json');
	assert.equal(pickConfigFile(() => true), 'pulpfixer.json');
});

test('parseSection reads the bgTone object and says why a file is unusable', () => {
	assert.deepEqual(parseSection(null), { type: 'none' });
	assert.deepEqual(parseSection('  \n'), { type: 'none' });
	assert.deepEqual(parseSection('{"id":"x"}'), { type: 'none' });
	assert.deepEqual(parseSection('{"bgTone":{"color":"#fff"}}'), { type: 'section', values: { color: '#fff' } });
	assert.equal(parseSection('{ nope').type, 'invalid');
	assert.equal(parseSection('[1]').type, 'invalid');
	assert.equal(parseSection('{"bgTone":3}').type, 'invalid');
});

test('editSection creates the file content when there is none', () => {
	assert.deepEqual(editSection(null, { color: '#3b82f6' }), { ok: true, text: '{\n  "bgTone": {\n    "color": "#3b82f6"\n  }\n}\n' });
	assert.deepEqual(editSection(null, { color: undefined }), { ok: true, text: '' });
});

test('editSection keeps other keys, the indentation and the trailing newline', () => {
	const text = '{\n\t"id": "repo-1",\n\t"commands": { "x": "y" }\n}\n';
	const r = editSection(text, { color: '#3b82f6', logo: 'assets/logo.svg' });
	assert.ok(r.ok);
	assert.equal(r.text, '{\n\t"id": "repo-1",\n\t"commands": {\n\t\t"x": "y"\n\t},\n\t"bgTone": {\n\t\t"color": "#3b82f6",\n\t\t"logo": "assets/logo.svg"\n\t}\n}\n');
	assert.deepEqual(JSON.parse(r.text), { id: 'repo-1', commands: { x: 'y' }, bgTone: { color: '#3b82f6', logo: 'assets/logo.svg' } });
	const noNewline = editSection('{"id":"a"}', { color: '#fff' });
	assert.ok(noNewline.ok && !noNewline.text.endsWith('\n'));
});

test('editSection updates and removes keys, and drops an emptied section', () => {
	const text = JSON.stringify({ id: 'a', bgTone: { color: '#111111', logo: 'l.svg' } }, null, 2) + '\n';
	const changed = editSection(text, { color: '#222222' });
	assert.ok(changed.ok);
	assert.deepEqual(JSON.parse(changed.text).bgTone, { color: '#222222', logo: 'l.svg' });
	const cleared = editSection(text, { color: undefined, logo: undefined });
	assert.ok(cleared.ok);
	assert.deepEqual(JSON.parse(cleared.text), { id: 'a' });
});

test('editSection refuses text it cannot edit safely', () => {
	assert.equal(editSection('{ "id": ', { color: '#fff' }).ok, false);
	assert.equal(editSection('[]', { color: '#fff' }).ok, false);
	assert.equal(editSection('{"bgTone": []}', { color: '#fff' }).ok, false);
});

test('editSection ignores a __proto__ key', () => {
	const r = editSection('{}', { __proto__: 1, color: '#fff' } as Record<string, unknown>);
	assert.ok(r.ok);
	assert.deepEqual(JSON.parse(r.text), { bgTone: { color: '#fff' } });
});

test('readRepoName keeps a usable name and ignores anything else', () => {
	assert.equal(readRepoName(null), undefined);
	assert.equal(readRepoName('{"id":"x"}'), undefined);
	assert.equal(readRepoName('{"name":"  Alpha  "}'), 'Alpha');
	assert.equal(readRepoName('{"name":""}'), undefined);
	assert.equal(readRepoName('{"name":"bad\\nname"}'), undefined);
	assert.equal(readRepoName(`{"name":"${'a'.repeat(81)}"}`), undefined);
	assert.equal(readRepoName('{"name":"ok"}'), 'ok');
	assert.equal(readRepoName('{ nope'), undefined);
	assert.equal(repoNameProblem(''), undefined);
	assert.equal(repoNameProblem('  Hi  '), undefined);
	assert.match(repoNameProblem('bad\nname') ?? '', /control/);
	assert.match(repoNameProblem('a'.repeat(81)) ?? '', /80/);
});

test('editRepoName sets and clears the name and keeps every other key', () => {
	assert.deepEqual(editRepoName(null, 'Alpha'), { ok: true, text: '{\n  "name": "Alpha"\n}\n' });
	assert.deepEqual(editRepoName(null, '   '), { ok: true, text: '' });
	const text = '{\n\t"id": "repo-1",\n\t"name": "Old",\n\t"bgTone": { "color": "#fff" }\n}\n';
	const set = editRepoName(text, '  New  ');
	assert.ok(set.ok);
	assert.equal(set.text, '{\n\t"id": "repo-1",\n\t"name": "New",\n\t"bgTone": {\n\t\t"color": "#fff"\n\t}\n}\n');
	assert.equal(readRepoName(set.text), 'New');
	const cleared = editRepoName(text, undefined);
	assert.ok(cleared.ok);
	assert.deepEqual(JSON.parse(cleared.text), { id: 'repo-1', bgTone: { color: '#fff' } });
	assert.equal(readRepoName(cleared.text), undefined);
	const noNewline = editRepoName('{"id":"a"}', 'Beta');
	assert.ok(noNewline.ok && !noNewline.text.endsWith('\n'));
	assert.equal(editRepoName('{ "id": ', 'Alpha').ok, false);
	assert.equal(editRepoName('[]', 'Alpha').ok, false);
	assert.equal(editRepoName('{"id":"a"}', 'bad\nname').ok, false);
});

test('isPfRepoConfig: any non-empty config file means the repo is set up for pf', () => {
	assert.equal(isPfRepoConfig(null), false);
	assert.equal(isPfRepoConfig(' \n'), false);
	assert.equal(isPfRepoConfig('{"id":"x"}'), true);
	assert.equal(isPfRepoConfig('{ nope'), true);
});

test('identityVisible: the card shows with a logo, a color, or in a pf repo, never without a folder', () => {
	const base = { hasFolder: true, hasLogo: false, hasColor: false, pfRepo: false };
	assert.equal(identityVisible(base), false);
	assert.equal(identityVisible({ ...base, hasLogo: true }), true);
	assert.equal(identityVisible({ ...base, hasColor: true }), true);
	assert.equal(identityVisible({ ...base, pfRepo: true }), true);
	assert.equal(identityVisible({ ...base, hasFolder: false, hasLogo: true, hasColor: true, pfRepo: true }), false);
});
