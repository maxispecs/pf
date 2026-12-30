import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIcon, parseCodicons } from '../src/icon.ts';

test('normalizeIcon accepts codicon names only', () => {
	assert.equal(normalizeIcon('rocket'), 'rocket');
	assert.equal(normalizeIcon('  git-pull-request-2 '), 'git-pull-request-2');
	for (const bad of ['', '   ', 'Rocket', 'a_b', '-a', 'a-', 'a--b', 'a b', '"><script>', 'codicon-x"', 'a'.repeat(41), 5, null, undefined, {}]) {
		assert.equal(normalizeIcon(bad), '', String(bad));
	}
});

test('parseCodicons lists one choice per glyph, with the other names as aliases', () => {
	const css = `
@font-face { font-family: "codicon"; src: url("./codicon.ttf") format("truetype"); }
.codicon[class*='codicon-'] { font: normal normal normal 16px/1 codicon; }
.codicon-sync.codicon-modifier-spin { animation: codicon-spin 1.5s steps(30) infinite; }
.codicon-add:before { content: "\\ea60" }
.codicon-account:before { content: "\\eb99" }
.codicon-git-pull-request-assignee:before { content: "\\eb99" }
.codicon-bell-dot::before { content: "\\EB9A" }
`;
	assert.deepEqual(parseCodicons(css), [
		{ name: 'add', aliases: [] },
		{ name: 'account', aliases: ['git-pull-request-assignee'] },
		{ name: 'bell-dot', aliases: [] },
	]);
});

test('parseCodicons reads the bundled stylesheet', async () => {
	const { readFile } = await import('node:fs/promises');
	let css = '';
	for (const file of ['media/codicon.css', 'packages/ext-pulpfixer-vscode/media/codicon.css']) {
		try {
			css = await readFile(file, 'utf8');
			break;
		} catch {
			// not here: try the other working directory
		}
	}
	if (!css) {
		return; // copied from @vscode/codicons by the build, not committed
	}
	const choices = parseCodicons(css);
	assert.ok(choices.length > 300);
	assert.ok(choices.some(c => c.name === 'rocket' || c.aliases.includes('rocket')));
	for (const c of choices) {
		assert.equal(normalizeIcon(c.name), c.name);
	}
});
