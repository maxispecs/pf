import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

/** A small DOM, enough to run the versions list script and its name filter. */
class El {
	className = '';
	children: El[] = [];
	hidden = false;
	dataset: Record<string, string> = {};
	textContent = '';
	value = '';
	listeners: Record<string, (event: { key?: string; preventDefault?: () => void }) => void> = {};
	selectionStart = 0;
	selectionEnd = 0;
	style = { setProperty() {} };
	classList = {
		add: (...names: string[]) => {
			const have = new Set(this.className.split(/\s+/).filter(Boolean));
			for (const name of names) have.add(name);
			this.className = [...have].join(' ');
		},
		contains: (name: string) => this.className.split(/\s+/).includes(name),
	};

	constructor(readonly tag: string) {}

	append(...nodes: El[]) {
		this.children.push(...nodes);
	}

	setAttribute() {}

	addEventListener(type: string, fn: (event: { key?: string; preventDefault?: () => void }) => void) {
		this.listeners[type] = fn;
	}

	querySelector(sel: string): El | null {
		const cls = sel.startsWith('.') ? sel.slice(1) : '';
		if (cls && this.classList.contains(cls)) return this;
		for (const child of this.children) {
			const found = child.querySelector(sel);
			if (found) return found;
		}
		return null;
	}

	doc: { activeElement: El | null } | null = null;

	focus() {
		if (this.doc) this.doc.activeElement = this;
	}

	setSelectionRange(start: number, end: number) {
		this.selectionStart = start;
		this.selectionEnd = end;
	}
}

/** The list script, from the repo root (the suite's test runner) or this package. */
function versionsListScript(): string {
	for (const file of ['packages/ext-pulpfixer-vscode/media/versions-list.js', 'media/versions-list.js']) {
		const full = path.resolve(file);
		if (existsSync(full)) return full;
	}
	throw new Error('versions-list.js was not found');
}

function load() {
	const document: { activeElement: El | null; createElement(tag: string): El } = {
		activeElement: null,
		createElement(tag: string) {
			const el = new El(tag);
			el.doc = document;
			return el;
		},
	};
	const window = { scrollTo() {}, bgToneVersions: undefined as { render: (versions: unknown, post: () => void, inCard: boolean) => El | null } | undefined };
	let scrolls = 0;
	window.scrollTo = () => {
		scrolls += 1;
	};
	const context = vm.createContext({ document, window, queueMicrotask });
	vm.runInContext(readFileSync(versionsListScript(), 'utf8'), context);
	const render = window.bgToneVersions!.render;
	return {
		render,
		scrolls: () => scrolls,
		input(section: El) {
			const field = section.querySelector('.ver-filter');
			assert.ok(field, 'filter box');
			return field;
		},
		document,
	};
}

const tips = { major: 'up', minor: 'up' };

function row(label: string, extra: Record<string, unknown> = {}) {
	return { label, target: label === 'stack' ? 'stack' : 'packages/' + label, version: '1.0', tips, ...extra };
}

function sample(version = '1.0') {
	return {
		rows: [
			row('pulpfixer', { target: 'pulpfixer', level: 'main', version: '9.7' }),
			row('stack', { target: 'stack', version: '7.8' }),
			row('app-pulpfixer', { level: 'promoted', category: 'SDK', version: '1.2' }),
			row('kit', { category: 'SDK', version }),
			row('plugin-aws', { category: 'Plugins', version: '6.4' }),
			row('plugin-db', { category: 'DB', level: 'regular', version: '1.9' }),
			row('db-mysql', { category: 'DB', version: '1.2' }),
		],
		pending: null,
		canBump: true,
		stackDone: false,
		hint: '',
		categories: ['SDK', 'Plugins', 'DB'],
	};
}

function named(section: El, shown: boolean) {
	const list = section.children.find(child => child.classList.contains('versions-list'));
	assert.ok(list);
	return list.children
		.filter(child => child.classList.contains('ver-row') && child.hidden === !shown)
		.map(child => child.dataset.name);
}

function groups(section: El) {
	const list = section.children.find(child => child.classList.contains('versions-list'));
	assert.ok(list);
	return list.children.filter(child => child.classList.contains('ver-group') && !child.hidden).map(child => child.textContent);
}

function type(field: El, text: string) {
	field.value = text;
	field.listeners.input?.({});
}

test('the Versions view filters rows by name and hides empty groups', () => {
	const { render, input, scrolls } = load();
	const section = render(sample(), () => undefined, false);
	assert.ok(section);
	assert.deepEqual(named(section, true), ['pulpfixer', 'stack', 'app-pulpfixer', 'kit', 'plugin-aws', 'plugin-db', 'db-mysql']);
	assert.deepEqual(groups(section), ['Promoted', 'SDK', 'Plugins', 'DB']);
	const field = input(section);
	assert.equal(field.value, '');
	assert.equal(scrolls(), 0);

	type(field, 'DB');
	assert.deepEqual(named(section, true), ['plugin-db', 'db-mysql']);
	assert.deepEqual(groups(section), ['DB']);
	assert.equal(scrolls(), 1);

	type(field, '  kit  ');
	assert.deepEqual(named(section, true), ['kit']);
	assert.deepEqual(groups(section), ['SDK']);

	type(field, 'missing');
	assert.deepEqual(named(section, true), []);
	assert.deepEqual(groups(section), []);
	const empty = section.children.find(child => child.classList.contains('versions-empty'));
	assert.ok(empty);
	assert.equal(empty.hidden, false);
	assert.equal(empty.textContent, 'No matching versions');

	type(field, '');
	assert.deepEqual(named(section, true), ['pulpfixer', 'stack', 'app-pulpfixer', 'kit', 'plugin-aws', 'plugin-db', 'db-mysql']);
	assert.equal(empty.hidden, true);

	type(field, 'kit');
	const clear = section.querySelector('.ver-filter-clear');
	assert.ok(clear);
	assert.equal(clear.hidden, false);
	clear.listeners.click?.({});
	assert.equal(field.value, '');
	assert.equal(clear.hidden, true);
	assert.deepEqual(named(section, true), ['pulpfixer', 'stack', 'app-pulpfixer', 'kit', 'plugin-aws', 'plugin-db', 'db-mysql']);
});

test('Escape clears the filter, and an empty box leaves Escape alone', () => {
	const { render, input } = load();
	const section = render(sample(), () => undefined, false);
	assert.ok(section);
	const field = input(section);
	type(field, 'stack');
	assert.deepEqual(named(section, true), ['stack']);
	let prevented = false;
	field.listeners.keydown?.({
		key: 'Escape',
		preventDefault() {
			prevented = true;
		},
	});
	assert.equal(prevented, true);
	assert.equal(field.value, '');
	assert.deepEqual(named(section, true), ['pulpfixer', 'stack', 'app-pulpfixer', 'kit', 'plugin-aws', 'plugin-db', 'db-mysql']);

	prevented = false;
	field.listeners.keydown?.({
		key: 'Escape',
		preventDefault() {
			prevented = true;
		},
	});
	assert.equal(prevented, false);
});

test('a refresh keeps the query, and the same list is reused while the versions are unchanged', () => {
	const { render, input, document } = load();
	const post = () => undefined;
	const first = render(sample(), post, false);
	assert.ok(first);
	const field = input(first);
	type(field, 'plugin');
	field.selectionStart = 2;
	field.selectionEnd = 4;
	document.activeElement = field;

	const same = render(sample(), post, false);
	assert.equal(same, first);
	assert.deepEqual(named(first, true), ['plugin-aws', 'plugin-db']);

	const next = render(sample('7.3'), post, false);
	assert.ok(next);
	assert.notEqual(next, first);
	assert.equal(input(next).value, 'plugin');
	assert.deepEqual(named(next, true), ['plugin-aws', 'plugin-db']);
	assert.deepEqual(groups(next), ['Plugins', 'DB']);
	return new Promise<void>(resolve => {
		queueMicrotask(() => {
			assert.equal(document.activeElement, input(next));
			assert.equal(input(next).selectionStart, 2);
			assert.equal(input(next).selectionEnd, 4);
			resolve();
		});
	});
});

/** [ids, classes and attributes, elements]. Pseudo-classes count as classes; pseudo-elements do not. */
function specificity(selector: string): [number, number, number] {
	const s = selector.replace(/::[A-Za-z-]+(?:\([^)]*\))?/g, '');
	const ids = s.match(/#[A-Za-z0-9_-]+/g)?.length ?? 0;
	const classes = s.match(/\.[A-Za-z0-9_-]+|\[[^\]]+\]|:(?!:)[A-Za-z-]+(?:\([^)]*\))?/g)?.length ?? 0;
	const stripped = s.replace(/#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]|:(?!:)[A-Za-z-]+(?:\([^)]*\))?/g, ' ');
	const elements = stripped.match(/[A-Za-z*][\w-]*/g)?.length ?? 0;
	return [ids, classes, elements];
}

function versionsCss(): string {
	for (const file of ['packages/ext-pulpfixer-vscode/media/versions.css', 'media/versions.css']) {
		const full = path.resolve(file);
		if (existsSync(full)) return readFileSync(full, 'utf8');
	}
	throw new Error('versions.css was not found');
}

test('versions.css hides [hidden] rows and groups even though they set display:flex', () => {
	const css = versionsCss().replace(/\/\*[\s\S]*?\*\//g, '');
	const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({
		selector: match[1].trim(),
		body: match[2],
	}));
	const displayOf = (body: string) => body.match(/display\s*:\s*([^;]+)/)?.[1].trim();
	// The user-agent [hidden] rule loses to these author rules; the override has to beat them itself.
	for (const target of ['.ver-row', '.ver-group']) {
		const flex = blocks.filter(block => block.selector.split(',').some(part => part.trim() === target) && displayOf(block.body)?.replace(/\s*!important\s*$/, '') === 'flex');
		assert.ok(flex.length > 0, `${target} sets display:flex`);
		assert.ok(flex.every(block => !/!important/.test(displayOf(block.body) ?? '')), `${target} display is not !important`);
	}
	const hidden = blocks.filter(block => /\[hidden\]/.test(block.selector) && /^none\s*!important$/.test(displayOf(block.body) ?? ''));
	assert.ok(hidden.length > 0, 'a [hidden] rule sets display: none !important');
	for (const target of ['.ver-row', '.ver-group']) {
		const beats = hidden.some(block =>
			block.selector.split(',').some(part => {
				const sel = part.trim();
				const [a, b, c] = specificity(sel);
				const [d, e, f] = specificity(target);
				return /\[hidden\]/.test(sel) && (a > d || (a === d && b > e) || (a === d && b === e && c > f));
			}),
		);
		assert.ok(beats, `[hidden] display:none is more specific than ${target}`);
	}
	// Nothing else may set display with !important, or it could put a hidden row back on screen.
	for (const block of blocks) {
		const declared = displayOf(block.body);
		if (declared && /!important/.test(declared)) {
			assert.match(declared, /^none\s*!important$/);
			assert.match(block.selector, /\[hidden\]/);
		}
	}
});

test('the card list has no filter box', () => {
	const { render } = load();
	const section = render(sample(), () => undefined, true);
	assert.ok(section);
	assert.equal(section.querySelector('.ver-filter'), null);
	assert.equal(section.classList.contains('versions-card'), true);
	assert.deepEqual(named(section, true), ['pulpfixer', 'stack', 'app-pulpfixer', 'kit', 'plugin-aws', 'plugin-db', 'db-mysql']);
});
