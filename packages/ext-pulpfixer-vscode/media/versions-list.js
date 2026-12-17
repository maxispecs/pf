// Shared by the Repo Identity card and the Versions view: draws the version rows with their [+] buttons.
// Strict CSP: no inline styles, DOM APIs only. Exposes window.bgToneVersions.render(versions, post, inCard).
(function () {
	'use strict';

	function h(tag, className, text) {
		const el = document.createElement(tag);
		if (className) {
			el.className = className;
		}
		if (text !== undefined) {
			el.textContent = text;
		}
		return el;
	}

	/** One [+] button: major sits before the version, minor after it (as in `pf v`). */
	function plus(row, part, canBump, post) {
		const tip = row.tips[part] || part;
		const label = 'Bump ' + row.label + ' ' + part + ': ' + tip;
		const button = h('button', 'ver-plus ver-' + part);
		button.type = 'button';
		button.title = canBump ? label : label + ' (trust this workspace to bump versions)';
		button.setAttribute('aria-label', label);
		button.disabled = !canBump;
		button.append(h('span', 'codicon codicon-add'));
		// Only the target and the part leave the page; the extension checks both against versions.json.
		button.addEventListener('click', () => post({ type: 'bump', target: row.target, part }));
		return button;
	}

	// How each feature level looks: the shape differs (half star, full star, badge), not only the color.
	const LEVELS = {
		regular: { icon: 'star-half', name: 'featured', hint: 'listed first in its category' },
		promoted: { icon: 'star-full', name: 'promoted', hint: 'listed under the stack' },
		main: { icon: 'verified-filled', name: 'main', hint: 'on top of the list, its version leads the card (any number of packages can be main)' },
	};

	/** The row's feature level when it is one of the three (the page never trusts a saved value), else undefined. */
	function levelOf(row) {
		return typeof row.level === 'string' && Object.prototype.hasOwnProperty.call(LEVELS, row.level) ? row.level : undefined;
	}

	/** The star: one shape per feature level; click opens a picker for the level (the stack has none). */
	function star(row, canEdit, post) {
		const kind = levelOf(row);
		const level = kind ? LEVELS[kind] : undefined;
		const label = level
			? 'Feature level of ' + row.label + ': ' + level.name + ' (' + level.hint + '). Click to change'
			: 'Feature ' + row.label + ' (featured, promoted or main)';
		const button = h('button', 'ver-star' + (level ? ' ver-star-on ver-star-' + kind : ''));
		button.type = 'button';
		button.title = canEdit ? label : label + ' (trust this workspace to edit versions)';
		button.setAttribute('aria-label', label);
		button.disabled = !canEdit;
		button.append(h('span', 'codicon codicon-' + (level ? level.icon : 'star-empty')));
		// Only the package path leaves the page; the extension opens the picker and checks everything it writes.
		button.addEventListener('click', () => post({ type: 'feature', target: row.target }));
		return button;
	}

	/** The tag: opens the category picker for a package. Filled and colored when it has a category (the stack has none). */
	function tag(row, canEdit, post) {
		const label = row.category ? 'Category of ' + row.label + ': ' + row.category + ' (click to change)' : 'Set a category for ' + row.label;
		const button = h('button', 'ver-tag' + (row.category ? ' ver-tag-on' : ''));
		button.type = 'button';
		button.title = canEdit ? label : label + ' (trust this workspace to edit versions)';
		button.setAttribute('aria-label', label);
		button.disabled = !canEdit;
		button.append(h('span', 'codicon codicon-tag'));
		// Only the package path leaves the page; the extension opens the picker and checks everything it writes.
		button.addEventListener('click', () => post({ type: 'categorize', target: row.target }));
		return button;
	}

	/**
	 * The label of this version (the `tag` of the entry): a small chip with the text once set, a faint bookmark on row
	 * hover otherwise. Click opens the tag input (change or remove). Text only, never HTML. The stack has one too.
	 */
	function versionLabel(row, canEdit, post) {
		const text = typeof row.tag === 'string' ? row.tag : '';
		const what = row.target === 'stack' && row.label === 'stack' ? 'the stack' : row.label;
		const label = text
			? 'Tag of ' + what + ' ' + row.version + ': ' + text + ' (click to change or remove; the next bump removes it)'
			: 'Tag ' + what + ' ' + row.version + ' (for example stable)';
		const button = h('button', 'ver-label' + (text ? ' ver-label-on' : ''));
		button.type = 'button';
		button.title = canEdit ? label : label + ' (trust this workspace to edit versions)';
		button.setAttribute('aria-label', label);
		button.disabled = !canEdit;
		if (text) {
			button.append(h('span', 'ver-label-text', text));
		} else {
			button.append(h('span', 'codicon codicon-bookmark'));
		}
		// Only the target leaves the page; the extension opens the input and checks everything it writes.
		button.addEventListener('click', () => post({ type: 'tag', target: row.target }));
		return button;
	}

	/** The card's title row: "Versions" and a button for the category manager (the Versions view has it in its toolbar). */
	function cardTitle(canEdit, post) {
		const title = h('div', 'versions-title');
		title.append(h('span', undefined, 'Versions'));
		const button = h('button', 'ver-manage');
		button.type = 'button';
		button.title = canEdit ? 'Manage version categories' : 'Manage version categories (trust this workspace to edit versions)';
		button.setAttribute('aria-label', 'Manage version categories');
		button.disabled = !canEdit;
		button.append(h('span', 'codicon codicon-tag'));
		button.addEventListener('click', () => post({ type: 'manageCategories' }));
		title.append(button);
		return title;
	}

	/** A category color, only when it is a plain hex color: the one value that ever reaches a style property. */
	function tintOf(color) {
		return typeof color === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color) ? color : '';
	}

	/** The line that starts a group of rows: a dot in the category color and its name. */
	function groupHeader(text, color) {
		const el = h('div', 'ver-group', text);
		el.setAttribute('role', 'presentation');
		const tint = tintOf(color);
		if (tint) {
			el.classList.add('ver-tinted');
			el.style.setProperty('--ver-cat', tint);
		}
		return el;
	}

	/** The Versions view's filter. Kept here so a redraw (the view refreshes on a timer) puts the same text back. */
	let filterQuery = '';

	/**
	 * Show the rows whose name contains the query, and a group header only when a row under it is still shown.
	 * An empty query shows everything. Matching ignores case and surrounding spaces.
	 */
	function applyNameFilter(list, empty, query) {
		const q = query.trim().toLowerCase();
		let shown = 0;
		let header = null;
		let headerShown = 0;
		const closeHeader = () => {
			if (header) {
				header.hidden = q !== '' && headerShown === 0;
			}
		};
		for (const child of list.children) {
			if (child.classList.contains('ver-group')) {
				closeHeader();
				header = child;
				headerShown = 0;
				continue;
			}
			if (!child.classList.contains('ver-row')) {
				continue;
			}
			const name = (child.dataset.name || '').toLowerCase();
			const match = q === '' || name.includes(q);
			child.hidden = !match;
			if (match) {
				shown += 1;
				headerShown += 1;
			}
		}
		closeHeader();
		empty.hidden = q === '' || shown > 0;
	}

	/** The filter box at the top of the Versions view. The card's list has none. */
	function nameFilter(list, empty) {
		const stick = h('div', 'ver-filter-stick');
		const bar = h('div', 'ver-filter-bar');
		const icon = h('span', 'codicon codicon-search');
		icon.setAttribute('aria-hidden', 'true');
		const input = h('input', 'ver-filter');
		input.type = 'search';
		input.placeholder = 'Filter by name';
		input.setAttribute('aria-label', 'Filter versions by name');
		input.setAttribute('aria-controls', 'versions-rows');
		input.spellcheck = false;
		input.autocomplete = 'off';
		input.value = filterQuery;
		const clear = h('button', 'ver-filter-clear');
		clear.type = 'button';
		clear.title = 'Clear filter';
		clear.setAttribute('aria-label', 'Clear filter');
		clear.append(h('span', 'codicon codicon-close'));
		const apply = () => {
			applyNameFilter(list, empty, filterQuery);
			clear.hidden = input.value === '';
		};
		input.addEventListener('input', () => {
			filterQuery = input.value;
			apply();
			// The matches collapse to the top; stay there so the first one is on screen.
			if (typeof window.scrollTo === 'function') {
				window.scrollTo(0, 0);
			}
		});
		const clearQuery = () => {
			input.value = '';
			filterQuery = '';
			apply();
		};
		input.addEventListener('keydown', event => {
			// First Escape clears a query; a second one (the box already empty) leaves the field.
			if (event.key === 'Escape' && input.value) {
				event.preventDefault();
				clearQuery();
			}
		});
		clear.addEventListener('click', () => {
			clearQuery();
			input.focus();
		});
		bar.append(icon, input, clear);
		stick.append(bar);
		return { bar: stick, input, apply };
	}

	let key = '';
	let element = null;

	/**
	 * The versions section, or null when there is nothing to show. The same element is reused while the
	 * state is unchanged, so the periodic refresh does not rebuild buttons under the pointer.
	 */
	function render(versions, post, inCard) {
		const v = versions && Array.isArray(versions.rows) ? versions : { rows: [], pending: null, canBump: false, stackDone: false, hint: '', categories: [] };
		const next = JSON.stringify([v, !!inCard]);
		if (next === key) {
			return element;
		}
		// A refresh rebuilds the rows. If the filter box had the keyboard, give it back once the new one is on the page.
		const previousFilter = element && element.querySelector('.ver-filter');
		const keepFocus = !!(previousFilter && document.activeElement === previousFilter);
		const selection = keepFocus ? [previousFilter.selectionStart || 0, previousFilter.selectionEnd || 0] : null;
		key = next;
		if (!v.rows.length) {
			element = null;
			return null;
		}
		const section = h('div', 'versions' + (inCard ? ' versions-card' : ''));
		if (inCard) {
			section.append(cardTitle(v.canBump, post));
		}
		// Shown at the top while a bump waits for a commit (versions.json differs from HEAD). No payload leaves
		// the page: the extension works out the files and the message itself and commits without asking.
		if (v.pending && typeof v.pending.message === 'string') {
			const commit = h('button', 'ver-commit');
			commit.type = 'button';
			commit.title = v.canBump ? v.pending.message : v.pending.message + ' (trust this workspace to commit versions)';
			commit.setAttribute('aria-label', 'Commit versions: ' + v.pending.message);
			commit.disabled = !v.canBump;
			commit.append(h('span', 'codicon codicon-git-commit'), h('span', undefined, 'Commit versions'));
			commit.addEventListener('click', () => post({ type: 'commitVersions' }));
			section.append(commit);
		}
		const list = h('div', 'versions-list');
		list.id = 'versions-rows';
		list.setAttribute('role', 'list');
		const empty = h('div', 'versions-empty', 'No matching versions');
		empty.hidden = true;
		empty.setAttribute('role', 'status');
		// The filter is the Versions view only. The card's list is short and already has a title row.
		let filterInput = null;
		let refilter = null;
		if (!inCard) {
			const filter = nameFilter(list, empty);
			filterInput = filter.input;
			refilter = filter.apply;
			section.append(filter.bar, empty);
		}
		// With categories, a header starts each group of rows: the promoted block (whatever the category), each
		// category, then the packages with none. Rows come in that order already (see versionsState): the main
		// package and the stack come first without a header, a category lists its regular featured rows first.
		const grouped = Array.isArray(v.categories) && v.categories.length > 0;
		let group;
		for (const row of v.rows) {
			const kind = levelOf(row);
			if (grouped && row.target !== 'stack' && kind !== 'main') {
				const promoted = kind === 'promoted';
				const key = promoted ? '\0promoted' : row.category || '\0other';
				if (key !== group) {
					group = key;
					list.append(groupHeader(promoted ? 'Promoted' : row.category || 'Other', promoted ? undefined : row.color));
				}
			}
			const tint = tintOf(row.color);
			const el = h('div', 'ver-row' + (row.target === 'stack' ? ' ver-stack' : '') + (kind ? ' ver-featured ver-level-' + kind : '') + (tint ? ' ver-tinted' : ''));
			el.dataset.name = typeof row.label === 'string' ? row.label : '';
			el.setAttribute('role', 'listitem');
			if (tint) {
				el.style.setProperty('--ver-cat', tint);
			}
			// Left-aligned and cut from the left (see .ver-name): the end of a path is the name that matters.
			const name = h('span', 'ver-name');
			name.append(h('bdi', undefined, row.label));
			name.title = row.target + (kind ? ' (' + LEVELS[kind].name + ')' : '') + (row.category ? ' (' + row.category + ')' : '') + (row.since ? ' (since ' + row.since + ')' : '')
				+ ' - click to show ' + (row.target === 'stack' ? 'versions.json' : 'the folder') + ' in Files';
			// A click shows the package in the Files view; only the target leaves the page, the extension finds the folder.
			name.classList.add('ver-name-link');
			name.setAttribute('role', 'button');
			name.tabIndex = 0;
			name.addEventListener('click', () => post({ type: 'reveal', target: row.target }));
			name.addEventListener('keydown', event => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					post({ type: 'reveal', target: row.target });
				}
			});
			const control = h('span', 'ver-control');
			control.append(plus(row, 'major', v.canBump, post), h('span', 'ver-version', row.version), plus(row, 'minor', v.canBump, post));
			// The stack cannot be featured: an empty slot keeps the rows lined up.
			el.append(row.target === 'stack' ? h('span', 'ver-star-slot') : star(row, v.canBump, post), name, versionLabel(row, v.canBump, post));
			// The stack has no category: an empty slot keeps the version columns lined up.
			el.append(row.target === 'stack' ? h('span', 'ver-tag-slot') : tag(row, v.canBump, post), control);
			list.append(el);
		}
		section.append(list);
		if (refilter) {
			refilter();
		}
		if (v.hint) {
			section.append(h('div', 'versions-hint', v.hint));
		}
		if (filterInput && keepFocus) {
			const field = filterInput;
			const range = selection;
			queueMicrotask(() => {
				field.focus();
				if (range && typeof field.setSelectionRange === 'function') {
					try {
						field.setSelectionRange(range[0], range[1]);
					} catch {
						// A search field can refuse a range; the text is already restored.
					}
				}
			});
		}
		element = section;
		return section;
	}

	window.bgToneVersions = { render };
})();
