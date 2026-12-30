// The icon selector: every glyph of the bundled codicon font as a searchable grid, and the small modal
// dialog the page's editors are built on. The extension sends the glyph list once (`icons` message).
(function () {
	'use strict';

	const { h } = window.PF;
	const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

	/** @type {{name: string, aliases: string[]}[]} */
	let glyphs = [];
	const known = new Set();

	function set(list) {
		glyphs = Array.isArray(list) ? list.filter(g => g && ICON_NAME.test(g.name)) : [];
		known.clear();
		for (const glyph of glyphs) {
			known.add(glyph.name);
			(glyph.aliases || []).forEach(a => known.add(a));
		}
	}

	/** The glyph, or a marked placeholder for a name the font does not have (it would draw nothing). */
	function node(name, fallback) {
		const wanted = typeof name === 'string' && ICON_NAME.test(name) ? name : fallback || 'terminal';
		if (known.size && !known.has(wanted)) {
			return h('span', { class: 'icon-missing', title: 'No icon is named "' + wanted + '"', 'aria-label': 'Unknown icon ' + wanted, text: '?' });
		}
		return h('span', { class: 'codicon codicon-' + wanted, 'aria-hidden': 'true' });
	}

	/** Exact name first, then a name or alias that starts with the text, then one that holds it. */
	function rank(glyph, query) {
		let best = 0;
		for (const name of [glyph.name, ...(glyph.aliases || [])]) {
			const score = name === query ? 4 : name.startsWith(query) ? 3 : name.split('-').some(part => part.startsWith(query)) ? 2 : name.includes(query) ? 1 : 0;
			best = Math.max(best, score);
		}
		return best;
	}

	/**
	 * A search box over a grid of glyphs. `onChange(name)` on a click, `onCommit()` on a double click or
	 * Enter. Arrow keys move in the grid; Enter in the search box takes the first match.
	 */
	function grid(options) {
		let value = options.value || '';
		const count = h('span', { class: 'muted small icon-count', 'aria-live': 'polite' });
		const cells = glyphs.map(glyph => {
			const cell = h('button', {
				type: 'button',
				class: 'icon-cell',
				role: 'option',
				tabindex: '-1',
				title: [glyph.name, ...(glyph.aliases || [])].join(', '),
				'aria-label': glyph.name,
				'data-icon': glyph.name,
				onclick: () => choose(glyph.name),
				ondblclick: () => options.onCommit && options.onCommit(),
			}, h('span', { class: 'codicon codicon-' + glyph.name, 'aria-hidden': 'true' }));
			return { glyph, cell };
		});
		const list = h('div', { class: 'icon-grid', role: 'listbox', 'aria-label': 'Icons' }, cells.map(c => c.cell));
		const search = h('input', {
			type: 'text',
			class: 'icon-search',
			placeholder: glyphs.length ? 'Search icons (rocket, database, git...)' : 'Icon name, e.g. rocket',
			'aria-label': glyphs.length ? 'Search icons' : 'Icon name',
			spellcheck: 'false',
			autocomplete: 'off',
		});
		const chosen = h('div', { class: 'icon-chosen muted small' });

		const holds = (glyph, name) => glyph.name === name || (glyph.aliases || []).includes(name);
		const visible = () => [...list.children].filter(c => !c.classList.contains('hidden'));

		function mark() {
			let current;
			for (const { glyph, cell } of cells) {
				const selected = !!value && holds(glyph, value);
				cell.classList.toggle('selected', selected);
				cell.setAttribute('aria-selected', String(selected));
				cell.tabIndex = -1;
				if (selected) {
					current = cell;
				}
			}
			const shown = visible();
			const stop = current && !current.classList.contains('hidden') ? current : shown[0];
			if (stop) {
				stop.tabIndex = 0;
			}
			chosen.replaceChildren(...(value ? [node(value), h('span', { text: value })] : [h('span', { text: options.emptyText || 'No icon chosen' })]));
		}

		function choose(name) {
			value = name;
			mark();
			if (options.onChange) {
				options.onChange(name);
			}
		}

		function filter() {
			const query = search.value.trim().toLowerCase().replace(/\s+/g, '-');
			const scored = cells.map((c, i) => ({ c, i, score: query ? rank(c.glyph, query) : 1 }));
			scored.sort((a, b) => b.score - a.score || a.i - b.i);
			for (const { c, score } of scored) {
				c.cell.classList.toggle('hidden', !score);
				list.append(c.cell);
			}
			const matches = scored.filter(s => s.score).length;
			count.textContent = glyphs.length ? (matches ? matches + (matches === 1 ? ' icon' : ' icons') : 'No icon matches') : '';
			list.scrollTop = 0;
			mark();
		}

		search.addEventListener('input', () => {
			if (!glyphs.length) {
				const typed = search.value.trim();
				choose(ICON_NAME.test(typed) ? typed : '');
				return;
			}
			filter();
		});
		search.addEventListener('keydown', e => {
			const first = visible()[0];
			if (e.key === 'ArrowDown' && first) {
				e.preventDefault();
				first.focus();
			} else if (e.key === 'Enter') {
				e.preventDefault();
				if (first && search.value.trim()) {
					choose(first.dataset.icon);
				}
				if (options.onCommit) {
					options.onCommit();
				}
			}
		});
		list.addEventListener('keydown', e => {
			const shown = visible();
			const at = shown.indexOf(document.activeElement);
			if (at < 0) {
				return;
			}
			const columns = Math.max(1, shown.filter(c => c.offsetTop === shown[0].offsetTop).length);
			const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
			if (step === undefined) {
				return;
			}
			e.preventDefault();
			if (at + step < 0) {
				search.focus();
				return;
			}
			const next = shown[Math.min(shown.length - 1, at + step)];
			shown[at].tabIndex = -1;
			next.tabIndex = 0;
			next.focus();
		});

		const el = h('div', { class: 'icon-picker' },
			h('div', { class: 'row tight' }, search, count),
			glyphs.length ? list : null,
			chosen);
		filter();

		return {
			el,
			get value() { return value; },
			set value(name) { value = name || ''; mark(); },
			focus: () => search.focus(),
			/** Brings the chosen glyph into view (only possible once the grid is on screen). */
			reveal: () => {
				const current = list.querySelector('.selected');
				if (current) {
					current.scrollIntoView({ block: 'center' });
				}
			},
		};
	}

	/**
	 * A modal dialog. `body` is its content and `buttons` its footer: `[{text, kind, run, left}]`, where `left`
	 * sets one apart from the rest. `run` returns false to keep the dialog open. Escape and a click outside close it.
	 */
	function dialog(title, body, buttons, onOpen) {
		const previous = document.activeElement;
		const el = h('dialog', { class: 'modal', 'aria-label': title });
		const close = () => {
			el.close();
			el.remove();
			if (previous && previous.isConnected && previous.focus) {
				previous.focus();
			}
		};
		const made = buttons.map(b => h('button', {
			type: 'button',
			class: [b.kind || '', b.left ? 'left' : ''].join(' ').trim(),
			text: b.text,
			onclick: () => {
				if (!b.run || b.run() !== false) {
					close();
				}
			},
		}));
		el.append(h('div', { class: 'modal-box' },
			h('h2', { text: title }),
			body,
			h('div', { class: 'modal-buttons' }, made)));
		el.addEventListener('cancel', e => {
			e.preventDefault();
			close();
		});
		el.addEventListener('mousedown', e => {
			if (e.target === el) {
				close();
			}
		});
		document.body.append(el);
		el.showModal();
		if (onOpen) {
			onOpen();
		}
		return {
			close,
			/** Presses the primary button, as Enter does. */
			submit: () => {
				const primary = made.find(b => b.classList.contains('primary'));
				if (primary) {
					primary.click();
				}
			},
		};
	}

	/** The selector on its own: one click picks. `clearText` adds a button that picks no icon (''). */
	function pick({ title, current, clearText, onPick }) {
		let opened;
		const picker = grid({
			value: current,
			onChange: name => {
				if (glyphs.length && name) {
					onPick(name);
					opened.close();
				}
			},
		});
		opened = dialog(title, picker.el, [
			...(clearText ? [{ text: clearText, left: true, run: () => onPick('') }] : []),
			{ text: 'Cancel' },
			...(glyphs.length ? [] : [{ text: 'Use', kind: 'primary', run: () => (picker.value ? onPick(picker.value) : false) }]),
		], () => {
			picker.reveal();
			picker.focus();
		});
	}

	window.PF.icons = { set, node, grid, pick, dialog };
})();
