// Webview script for the Repo Settings page. Plain DOM only (`dom.js`), under a strict CSP. The Actions
// tab is `actions-editor.js` and the icon selector `icon-picker.js`.
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const app = document.getElementById('app');
	const { h, icons } = window.PF;
	/** A codicon class suffix; anything else is never put in a class name. */
	const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

	/** @type {any} */
	let state = null;
	/** Elements that are updated in place after the first render. */
	const ui = {};

	const EMOJI_CHOICES = ['🟦', '🟩', '🟥', '🟧', '🟪', '🟨', '⬛', '🚀', '🧪', '🛠️', '📦', '🔥'];

	/** One-click picks for the repo icon (codicon names); "Choose icon..." opens the whole grid. */
	const ICON_CHOICES = ['rocket', 'database', 'globe', 'server', 'terminal', 'package', 'beaker', 'bug', 'tools', 'cloud', 'lock', 'book'];

	// ---------- helpers ----------

	function post(message) {
		vscode.postMessage(message);
	}

	function setSetting(key, value) {
		post({ type: 'set', key, value });
	}

	function isHex(value) {
		return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test((value || '').trim());
	}

	function expandHex(value) {
		const v = value.trim().toLowerCase();
		return v.length === 4 ? '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3] : v;
	}

	/** Picks a readable text color for a background hex. */
	function textOn(hex) {
		if (!isHex(hex)) {
			return 'inherit';
		}
		const v = expandHex(hex);
		const r = parseInt(v.slice(1, 3), 16);
		const g = parseInt(v.slice(3, 5), 16);
		const b = parseInt(v.slice(5, 7), 16);
		return (r * 299 + g * 587 + b * 114) / 1000 > 140 ? '#1e1e1e' : '#f3f3f3';
	}

	function skipIfFocused(el) {
		return document.activeElement === el;
	}

	// ---------- structure (built once) ----------

	function build() {
		buildTabs();
		ui.actions = window.PF.actionsEditor.create({ post });
		ui.versionsNotice = h('p', { class: 'banner hidden' });
		ui.categoriesList = h('div', { class: 'cat-list' });
		ui.packagesList = h('div', { class: 'cat-list' });
		ui.newCategoryName = h('input', {
			type: 'text',
			class: 'grow',
			placeholder: 'New category name',
			'aria-label': 'New category name',
			onkeydown: e => {
				if (e.key === 'Enter') {
					addCategory();
				}
			},
		});
		ui.newCategoryColor = h('select', { 'aria-label': 'Color of the new category', onchange: () => { ui.colorChosen = true; } });
		ui.addCategory = h('button', { class: 'primary', text: 'Add category', onclick: addCategory });
		ui.logoBox = h('div', { class: 'logo-box' });
		ui.repoTitle = h('h1');
		ui.enabled = h('input', { type: 'checkbox', onchange: e => setSetting('enabled', e.target.checked) });

		ui.banner = h('div', { class: 'banner hidden' });
		ui.noWorkspace = h('div', { class: 'banner hidden', text: 'Open a folder or workspace to change repo settings.' });

		// Color
		ui.selectedLabel = h('span', { class: 'muted' });
		ui.palette = h('div');
		ui.colorPicker = h('input', {
			type: 'color',
			title: 'Pick any color',
			onchange: e => setSetting('color', e.target.value),
		});
		ui.colorText = h('input', {
			type: 'text',
			class: 'grow',
			placeholder: '#3b82f6',
			spellcheck: 'false',
			'aria-label': 'Hex color',
			onchange: e => commitHex(e.target.value),
			onkeydown: e => {
				if (e.key === 'Enter') {
					commitHex(e.target.value);
				}
			},
		});
		ui.colorError = h('p', { class: 'error-text hidden' });
		ui.paletteLabel = h('input', { type: 'text', placeholder: 'Name (optional)', 'aria-label': 'Palette color name', style: { width: '140px' } });

		// Strength
		ui.strength = h('input', {
			type: 'range',
			min: '0',
			max: '0.3',
			step: '0.005',
			'aria-label': 'Tone strength',
			oninput: e => {
				ui.strengthValue.textContent = Number(e.target.value).toFixed(3);
				post({ type: 'preview', input: { strength: Number(e.target.value) } });
			},
			onchange: e => setSetting('strength', Number(e.target.value)),
		});
		ui.strengthValue = h('span', { class: 'muted' });

		ui.surfaces = h('div');
		ui.accent = h('input', { type: 'checkbox', onchange: e => setSetting('accentBorder', e.target.checked) });

		// Logo
		ui.logoPreview = h('div', { class: 'logo-box big' });
		ui.logoPath = h('code');
		ui.logoSizing = h('div');
		ui.logoMessage = h('p', { class: 'error-text hidden' });
		ui.clearLogo = h('button', { class: 'danger', text: 'Clear', onclick: () => post({ type: 'clearLogo' }) });
		ui.iconPreview = h('div', { class: 'logo-box big' });
		ui.iconName = h('code');
		ui.iconNote = h('p', { class: 'muted small hidden', text: 'This repo has a logo image, so the icon is not shown. It appears again if the logo is cleared.' });
		ui.clearIcon = h('button', { class: 'danger', text: 'Clear', onclick: () => setSetting('icon', '') });
		ui.iconChips = h('div', { class: 'chips' });
		ui.locations = h('div');
		ui.emoji = h('input', {
			type: 'text',
			placeholder: '🟦',
			maxlength: '16',
			style: { width: '90px' },
			'aria-label': 'Window title prefix',
			onchange: e => setSetting('titleEmoji', e.target.value),
		});
		ui.emojiChips = h('div', { class: 'chips' }, EMOJI_CHOICES.map(e =>
			h('button', { type: 'button', text: e, title: 'Use ' + e, onclick: () => setSetting('titleEmoji', e) })));

		ui.mock = h('div', { class: 'mock', 'aria-hidden': 'true' });
		ui.previewNote = h('p', { class: 'muted small hidden' });

		app.replaceChildren(
			h('header', { class: 'page' },
				ui.logoBox,
				h('div', { class: 'titles' },
					ui.repoTitle,
					h('div', { class: 'muted small' }, 'Saved in this repo\u2019s ', h('code', { text: 'pulpfixer.json' }), ' (bgTone), so it is committed.')),
				h('label', { class: 'check' }, ui.enabled, h('span', { text: 'Tone on' }))),
			ui.noWorkspace,
			ui.banner,
			ui.tabBar,

			h('div', { class: 'tab-panel', role: 'tabpanel', 'data-tab': 'tone' },

			h('section', { class: 'card' },
				h('h2', { text: 'Color' }),
				h('p', { class: 'hint muted small' }, 'The tone mixed into the window chrome. ', ui.selectedLabel),
				h('div', { class: 'row' }, ui.colorPicker, ui.colorText,
					h('button', { text: 'Randomize', title: 'Stable color from the repo name', onclick: () => post({ type: 'randomize' }) }),
					h('button', { text: 'No color', onclick: () => post({ type: 'clearTone' }) })),
				ui.colorError,
				ui.palette,
				h('div', { class: 'row' }, ui.paletteLabel,
					h('button', { text: 'Save current color to palette', onclick: savePalette }),
					h('span', { class: 'muted small', text: 'Saved colors are stored in bgTone.palette for this repo.' }))),

			h('section', { class: 'card' },
				h('h2', { text: 'Intensity' }),
				h('p', { class: 'hint muted small', text: 'How much of the color is mixed into each area (0 to 0.3).' }),
				h('div', { class: 'row' }, ui.strength, ui.strengthValue)),

			h('section', { class: 'card' },
				h('h2', { text: 'Areas to tint' }),
				h('p', { class: 'hint muted small' }, 'The base is the color each area is blended onto. Change it if your theme differs from Dark+/Light+.'),
				ui.surfaces,
				h('div', { class: 'row' },
					h('label', { class: 'check' }, ui.accent,
						h('span', { class: 'text' }, 'Accent border',
							h('span', { class: 'muted small', text: 'Draw the raw color on the title bar bottom border and the active tab.' }))))),

			h('section', { class: 'card' },
				h('h2', { text: 'Preview' }),
				ui.mock,
				ui.previewNote)),

			h('div', { class: 'tab-panel', role: 'tabpanel', 'data-tab': 'logo' },
			h('section', { class: 'card' },
				h('h2', { text: 'Repo logo' }),
				h('p', { class: 'hint muted small' },
					'Pick an image that lives inside this repo. The path is stored relative to the repo root, so everyone who clones it sees the same logo.'),
				h('div', { class: 'row' },
					ui.logoPreview,
					h('div', { class: 'grow' },
						h('div', { class: 'row tight' }, ui.logoPath),
						h('div', { class: 'row tight' },
							h('button', { class: 'primary', text: 'Choose image from repo...', onclick: () => post({ type: 'pickLogo' }) }),
							ui.clearLogo),
						ui.logoMessage)),
				ui.logoSizing),

			h('section', { class: 'card' },
				h('h2', { text: 'Repo icon' }),
				h('p', { class: 'hint muted small' },
					'Used where the logo goes while the repo has no logo image: the Repo Identity card and the Explorer item. It is a codicon name, stored in ',
					h('code', { text: 'bgTone.icon' }), '.'),
				h('div', { class: 'row' },
					ui.iconPreview,
					h('div', { class: 'grow' },
						h('div', { class: 'row tight' }, ui.iconName),
						h('div', { class: 'row tight' },
							h('button', {
								class: 'primary',
								text: 'Choose icon...',
								onclick: () => icons.pick({ title: 'Repo icon', current: state.config.icon || '', clearText: 'No icon', onPick: name => setSetting('icon', name) }),
							}),
							ui.clearIcon),
						ui.iconChips,
						ui.iconNote))),

			h('section', { class: 'card' },
				h('h2', { text: 'Show the logo in' }),
				ui.locations,
				h('div', { class: 'row' }, h('span', { text: 'Window title prefix' }), ui.emoji, ui.emojiChips),
				h('p', { class: 'muted small', text: 'The native title bar can only show text, so the window title uses this emoji or text instead of the image. The logo itself shows in the Repo Identity view, the Explorer item and this tab\u2019s icon.' }))),

			h('div', { class: 'tab-panel', role: 'tabpanel', 'data-tab': 'actions' },
				h('section', { class: 'card' },
					h('h2', { text: 'Repo actions' }),
					h('p', { class: 'hint muted small' },
						'The buttons of the Repo Identity card, in order. A parent icon holds several actions in a menu. ',
						'Click an icon or a name to change it. Saved in ', h('code', { text: 'pulpfixer.json' }), ', so it is committed.'),
					ui.actions.el,
					h('div', { class: 'row' },
						h('button', { text: 'Refresh', title: 'Ask pf for the list again', onclick: () => post({ type: 'refreshActions' }) })))),

			h('div', { class: 'tab-panel', role: 'tabpanel', 'data-tab': 'versions' },
				ui.versionsNotice,
				h('section', { class: 'card' },
					h('h2', { text: 'Version categories' }),
					h('p', { class: 'hint muted small' },
						'Categories group the packages in the Versions list, in the order shown here, and a category\u2019s color tints its rows. ',
						'They are saved in the ', h('code', { text: 'categories' }), ' object of ', h('code', { text: 'versions.json' }),
						' (the same one the ver CLI\u2019s ', h('code', { text: 'category' }), ' command writes).'),
					ui.categoriesList,
					h('div', { class: 'row' }, ui.newCategoryName, ui.newCategoryColor, ui.addCategory)),
				h('section', { class: 'card' },
					h('h2', { text: 'Package categories' }),
					h('p', { class: 'hint muted small', text: 'Pick the category of each package. A package can be in one category.' }),
					ui.packagesList)),

			h('div', { class: 'row footer' },
				h('button', { text: 'Open pulpfixer.json', onclick: () => post({ type: 'openSettingsJson' }) }),
				h('button', { class: 'danger', text: 'Reset all for this repo', onclick: () => post({ type: 'reset' }) })),
		);
	}

	// ---------- tabs ----------

	// Each tab holds the cards of one topic. An unknown id (including the old 'appearance') opens the first.
	const TABS = [
		['tone', 'Color'],
		['logo', 'Logo'],
		['actions', 'Actions'],
		['versions', 'Versions'],
	];

	function showTab(tab, remember) {
		if (!TABS.some(t => t[0] === tab)) {
			tab = TABS[0][0];
		}
		for (const button of ui.tabBar.querySelectorAll('[role="tab"]')) {
			const active = button.dataset.tab === tab;
			button.classList.toggle('active', active);
			button.setAttribute('aria-selected', String(active));
			button.tabIndex = active ? 0 : -1;
		}
		for (const panel of app.querySelectorAll('.tab-panel')) {
			panel.classList.toggle('hidden', panel.dataset.tab !== tab);
		}
		if (remember) {
			vscode.setState({ tab });
		}
	}

	function buildTabs() {
		ui.tabBar = h('div', { class: 'tabs-bar', role: 'tablist', 'aria-label': 'Repo settings' }, TABS.map(([id, label]) =>
			h('button', {
				type: 'button',
				role: 'tab',
				class: 'tab',
				'data-tab': id,
				text: label,
				onclick: () => showTab(id, true),
				onkeydown: e => {
					const i = TABS.findIndex(t => t[0] === id);
					const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : -1;
					if (next >= 0 && next < TABS.length) {
						showTab(TABS[next][0], true);
						ui.tabBar.querySelector('[data-tab="' + TABS[next][0] + '"]').focus();
					}
				},
			})));
	}

	// ---------- versions tab ----------

	let versionsKey = null;

	function editCategory(edit) {
		versionsKey = null; // a refused edit re-renders from the stored file
		post({ type: 'categoryEdit', edit });
	}

	function addCategory() {
		const name = ui.newCategoryName.value;
		if (!name.trim()) {
			ui.newCategoryName.focus();
			return;
		}
		const color = ui.newCategoryColor.value;
		editCategory({ kind: 'add', name, ...(color ? { color } : {}) });
		ui.newCategoryName.value = '';
	}

	function categoryRow(c, index, total, canEdit) {
		const color = h('input', {
			type: 'color',
			title: 'Color of ' + c.name,
			'aria-label': 'Color of ' + c.name,
			disabled: !canEdit,
			onchange: e => editCategory({ kind: 'color', name: c.name, color: e.target.value }),
		});
		color.value = c.color && isHex(c.color) ? expandHex(c.color) : '#8b949e';
		color.classList.toggle('unset', !c.color);
		const name = h('input', {
			type: 'text',
			class: 'grow',
			value: c.name,
			'aria-label': 'Name of ' + c.name,
			disabled: !canEdit,
			onchange: e => {
				const to = e.target.value;
				if (to === c.name) {
					return;
				}
				editCategory({ kind: 'rename', name: c.name, to });
			},
			onkeydown: e => {
				if (e.key === 'Escape') {
					e.target.value = c.name;
					e.target.blur();
				}
			},
		});
		return h('div', { class: 'cat-row', 'data-category': c.name },
			color,
			c.color && canEdit ? h('button', { class: 'link', text: 'no color', title: 'List it without a tint', onclick: () => editCategory({ kind: 'color', name: c.name, color: null }) }) : null,
			name,
			h('span', { class: 'muted small count', text: c.count + (c.count === 1 ? ' package' : ' packages') }),
			h('button', { class: 'icon', title: 'Move up', 'aria-label': 'Move ' + c.name + ' up', disabled: !canEdit || index === 0, onclick: () => editCategory({ kind: 'move', name: c.name, by: -1 }) },
				h('span', { class: 'codicon codicon-arrow-up', 'aria-hidden': 'true' })),
			h('button', { class: 'icon', title: 'Move down', 'aria-label': 'Move ' + c.name + ' down', disabled: !canEdit || index === total - 1, onclick: () => editCategory({ kind: 'move', name: c.name, by: 1 }) },
				h('span', { class: 'codicon codicon-arrow-down', 'aria-hidden': 'true' })),
			h('button', { class: 'icon danger', title: 'Remove', 'aria-label': 'Remove ' + c.name, disabled: !canEdit, onclick: () => post({ type: 'categoryEdit', edit: { kind: 'remove', name: c.name } }) },
				h('span', { class: 'codicon codicon-trash', 'aria-hidden': 'true' })));
	}

	function packageRow(p, categories, canEdit) {
		const select = h('select', {
			'aria-label': 'Category of ' + p.label,
			disabled: !canEdit,
			onchange: e => {
				versionsKey = null;
				post({ type: 'setCategory', target: p.target, category: e.target.value });
			},
		}, h('option', { value: '', text: 'No category' }), categories.map(c => h('option', { value: c.name, text: c.name })));
		select.value = p.category || '';
		const category = p.category ? categories.find(c => c.name === p.category) : undefined;
		const dot = h('span', { class: 'cat-dot' });
		if (category && category.color) {
			dot.style.setProperty('background', category.color);
		} else {
			dot.classList.add('none');
		}
		return h('div', { class: 'cat-row package', 'data-target': p.target },
			dot,
			h('span', { class: 'text grow' }, p.label, p.label !== p.target ? h('span', { class: 'muted small', text: p.target }) : null),
			select);
	}

	function renderVersions() {
		const v = state.versions || { page: null, canEdit: false, palette: [] };
		const key = JSON.stringify(v);
		if (key === versionsKey) {
			return;
		}
		const focused = document.activeElement;
		if (focused && ui.categoriesList.contains(focused) && focused.tagName === 'INPUT' && focused.type === 'text' && versionsKey !== null) {
			return; // do not replace the name being typed; the next state redraws it
		}
		versionsKey = key;

		const page = v.page;
		const canEdit = v.canEdit && !!page;
		ui.versionsNotice.textContent = !page
			? 'This repo has no valid versions.json. Set up versioning with the ver skill (pf ver), then categories can be managed here.'
			: !v.canEdit ? 'Trust this workspace to change version categories.' : '';
		ui.versionsNotice.classList.toggle('hidden', !ui.versionsNotice.textContent);

		const categories = page ? page.categories : [];
		ui.categoriesList.replaceChildren(...(categories.length
			? categories.map((c, i) => categoryRow(c, i, categories.length, canEdit))
			: [h('p', { class: 'muted', text: page ? 'No categories yet. Add the first one below.' : '' })]));

		const choice = ui.newCategoryColor.value;
		ui.newCategoryColor.replaceChildren(
			...v.palette.map(p => h('option', { value: p.color, text: p.label })),
			h('option', { value: '', text: 'No color' }));
		const keep = ui.colorChosen && ui.newCategoryColor.querySelector('option[value="' + CSS.escape(choice) + '"]');
		ui.newCategoryColor.value = keep ? choice : (v.palette[0] ? v.palette[0].color : '');
		ui.newCategoryName.disabled = !canEdit;
		ui.newCategoryColor.disabled = !canEdit;
		ui.addCategory.disabled = !canEdit;

		const packages = page ? page.packages : [];
		ui.packagesList.replaceChildren(...(packages.length
			? packages.map(p => packageRow(p, categories, canEdit))
			: [h('p', { class: 'muted', text: page ? 'versions.json lists no packages.' : '' })]));
	}

	function commitHex(value) {
		const trimmed = value.trim();
		if (trimmed === '') {
			setSetting('color', '');
			return;
		}
		const withHash = trimmed.startsWith('#') ? trimmed : '#' + trimmed;
		if (!isHex(withHash)) {
			ui.colorError.textContent = 'Enter a valid hex color, e.g. #3b82f6.';
			ui.colorError.classList.remove('hidden');
			return;
		}
		setSetting('color', expandHex(withHash));
	}

	function savePalette() {
		const color = state && isHex(state.config.color) ? state.config.color : '';
		post({ type: 'addPalette', color, label: ui.paletteLabel.value });
		ui.paletteLabel.value = '';
	}

	// ---------- updates ----------

	function renderPalette() {
		const current = (state.config.color || '').toLowerCase();
		const groups = new Map();
		for (const p of state.palette) {
			if (!groups.has(p.group)) {
				groups.set(p.group, []);
			}
			groups.get(p.group).push(p);
		}
		const none = h('button', {
			class: 'swatch none' + (current === '' ? ' selected' : ''),
			title: 'No color',
			'aria-label': 'No color',
			'aria-pressed': String(current === ''),
			onclick: () => post({ type: 'clearTone' }),
		});
		const children = [h('div', { class: 'swatches' }, h('span', { class: 'swatch-wrap' }, none))];
		for (const [group, items] of groups) {
			children.push(h('div', { class: 'palette-group muted', text: group }));
			children.push(h('div', { class: 'swatches' }, items.map(p => swatch(p, current))));
		}
		ui.palette.replaceChildren(...children);
	}

	function swatch(p, current) {
		const selected = p.color.toLowerCase() === current;
		const button = h('button', {
			class: 'swatch' + (selected ? ' selected' : ''),
			style: { background: p.color },
			title: p.label === p.color ? p.color : p.label + ' ' + p.color,
			'aria-label': p.label + ' ' + p.color,
			'aria-pressed': String(selected),
			onclick: () => setSetting('color', p.color),
		});
		const wrap = h('span', { class: 'swatch-wrap' }, button);
		if (p.group === 'Custom') {
			wrap.append(h('button', {
				class: 'remove',
				text: '\u00d7',
				title: 'Remove from palette',
				'aria-label': 'Remove ' + p.color + ' from palette',
				onclick: () => post({ type: 'removePalette', color: p.color }),
			}));
		}
		return wrap;
	}

	function renderSurfaces() {
		const selected = new Set(state.config.surfaces);
		const rows = state.surfaceMeta.map(meta => {
			const override = state.config.baseColors[meta.id];
			const checkbox = h('input', {
				type: 'checkbox',
				onchange: e => {
					const next = new Set(state.config.surfaces);
					if (e.target.checked) {
						next.add(meta.id);
					} else {
						next.delete(meta.id);
					}
					setSetting('surfaces', state.surfaceMeta.map(m => m.id).filter(id => next.has(id)));
				},
			});
			checkbox.checked = selected.has(meta.id);
			const base = h('input', {
				type: 'color',
				title: 'Base color for ' + meta.label,
				'aria-label': 'Base color for ' + meta.label,
				onchange: e => setSetting('baseColors', { ...state.config.baseColors, [meta.id]: e.target.value }),
			});
			base.value = override || meta.defaultBase;
			return h('div', { class: 'surface-row' },
				h('label', { class: 'check' }, checkbox,
					h('span', { class: 'text' }, meta.label, h('span', { class: 'muted small', text: meta.hint }))),
				h('div', { class: 'base' },
					h('span', { class: 'muted small', text: override ? 'Base (custom)' : 'Base (theme default)' }),
					base,
					override && h('button', {
						class: 'link',
						text: 'reset',
						onclick: () => {
							const next = { ...state.config.baseColors };
							delete next[meta.id];
							setSetting('baseColors', next);
						},
					})));
		});
		ui.surfaces.replaceChildren(...rows);
	}

	const LOCATION_LABELS = [
		['identityCard', 'Repo Identity view', 'A card in the Explorer with the logo, repo name and tone.'],
		['explorerItem', 'Explorer item', 'A tree item that uses the logo as its icon.'],
		['scmCard', 'Repo Identity in Source Control', 'The same card in the Source Control view.'],
		['windowTitle', 'Window title', 'Prefix the window title with the emoji or text below.'],
	];

	function renderLocations() {
		const selected = new Set(state.config.logoLocations);
		ui.locations.replaceChildren(...LOCATION_LABELS.map(([id, label, hint]) => {
			const cb = h('input', {
				type: 'checkbox',
				onchange: e => {
					const next = new Set(state.config.logoLocations);
					if (e.target.checked) {
						next.add(id);
					} else {
						next.delete(id);
					}
					setSetting('logoLocations', LOCATION_LABELS.map(l => l[0]).filter(x => next.has(x)));
				},
			});
			cb.checked = selected.has(id);
			return h('div', { class: 'row tight' },
				h('label', { class: 'check' }, cb,
					h('span', { class: 'text' }, label, h('span', { class: 'muted small', text: hint }))));
		}));
	}

	function logoNode(logo, fallbackText, icon) {
		if (logo.status === 'ok' && logo.src) {
			return h('img', { src: logo.src, alt: '' });
		}
		// No image: the chosen codicon (its name becomes a class, so it is checked), else the text.
		return typeof icon === 'string' && ICON_NAME.test(icon)
			? icons.node(icon)
			: h('span', { class: 'muted', text: fallbackText });
	}

	function renderIcon() {
		const icon = state.config.icon || '';
		ui.iconPreview.replaceChildren(logoNode({ status: 'none' }, 'No icon', icon));
		ui.iconName.textContent = icon || 'No icon chosen';
		ui.clearIcon.disabled = !icon;
		ui.iconNote.classList.toggle('hidden', !(icon && state.logo.status === 'ok'));
		ui.iconChips.replaceChildren(...ICON_CHOICES.map(name => h('button', {
			type: 'button',
			class: name === icon ? 'selected' : '',
			title: 'Use ' + name,
			'aria-label': 'Use ' + name,
			'aria-pressed': name === icon ? 'true' : 'false',
			onclick: () => setSetting('icon', name),
		}, h('span', { class: 'codicon codicon-' + name }))));
	}

	const FIT_CHOICES = [
		['contain', 'Fit inside', 'The whole image fits the square box. A wide logo gets small.'],
		['height', 'Fit height', 'As tall as the box, which stays square. A wide logo is cropped.'],
	];
	const ALIGN_CHOICES = [
		['left', 'Left'],
		['center', 'Center'],
		['right', 'Right'],
	];

	/** A row of buttons where exactly one is selected; `onPick` gets the chosen id. */
	function segmented(label, choices, current, onPick) {
		return h('div', { class: 'row tight' },
			h('span', { class: 'seg-label', text: label }),
			h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label },
				choices.map(([id, text, hint]) => h('button', {
					type: 'button',
					class: id === current ? 'selected' : '',
					role: 'radio',
					'aria-checked': id === current ? 'true' : 'false',
					title: hint || text,
					text,
					onclick: () => onPick(id),
				}))));
	}

	/** Sizing and alignment of the logo in the card; the choices are shown on the preview box at once. */
	function renderLogoSizing() {
		const c = state.config;
		const hasLogo = state.logo.status === 'ok';
		const fit = c.logoFit === 'height' ? 'height' : 'contain';
		const align = c.logoAlign === 'left' || c.logoAlign === 'right' ? c.logoAlign : 'center';
		const classes = hasLogo ? ' fit-' + fit + ' align-' + align : '';
		ui.logoPreview.className = 'logo-box big' + classes;
		ui.logoSizing.replaceChildren(
			segmented('Size', FIT_CHOICES, fit, id => setSetting('logoFit', id)),
			segmented('Align', ALIGN_CHOICES, align, id => setSetting('logoAlign', id)),
			h('p', { class: 'muted small', text: 'These apply to the Repo Identity card and the window switcher. In "Fit height" the alignment decides which side is cropped when the logo is wider than its box.' }));
	}

	function renderLogo() {
		const letter = (state.repoName || '?').trim().charAt(0).toUpperCase();
		ui.logoBox.replaceChildren(logoNode(state.logo, letter, state.config.icon));
		ui.logoPreview.replaceChildren(logoNode(state.logo, 'No logo'));
		renderLogoSizing();
		ui.logoPath.textContent = state.logo.relPath || 'No logo selected';
		ui.clearLogo.disabled = !state.logo.relPath;
		if (state.logo.status === 'error') {
			ui.logoMessage.textContent = state.logo.message;
			ui.logoMessage.classList.remove('hidden');
		} else {
			ui.logoMessage.classList.add('hidden');
		}
	}

	function renderMock(preview) {
		const s = preview.surfaces;
		const colored = (el, bg) => {
			el.style.setProperty('background', bg);
			el.style.setProperty('color', textOn(bg));
			return el;
		};
		const logoImg = state.logo.status === 'ok' && state.logo.src
			? h('img', { src: state.logo.src, alt: '' })
			: ICON_NAME.test(state.config.icon || '')
				? h('span', { class: 'codicon codicon-' + state.config.icon })
				: null;
		const showTitle = state.config.logoLocations.includes('windowTitle') && state.config.titleEmoji;
		const tabs = colored(h('div', { class: 'tabs' }, h('span', { text: 'index.ts' }), h('span', { class: 'active', text: 'app.ts' })), s.tabBar);
		const activeTab = tabs.querySelector('.active');
		if (activeTab) {
			activeTab.style.setProperty('border-bottom-color', preview.accent || 'transparent');
		}
		const titlebar = colored(h('div', { class: 'titlebar' },
			h('div', { class: 'dots' }, h('i'), h('i'), h('i')),
			showTitle ? h('span', { text: state.config.titleEmoji }) : null,
			h('span', { text: 'app.ts \u2014 ' + state.repoName })), s.titleBar);
		titlebar.style.setProperty('border-bottom-color', preview.accent || 'transparent');

		ui.mock.replaceChildren(
			titlebar,
			h('div', { class: 'middle' },
				colored(h('div', { class: 'activity' }, h('i'), h('i'), h('i')), s.activityBar),
				colored(h('div', { class: 'sidebar' },
					state.config.logoLocations.includes('identityCard')
						? h('div', { class: 'id' }, logoImg, h('span', { text: state.repoName }))
						: h('div', { class: 'id' }, h('span', { text: 'EXPLORER' })),
					h('div', { class: 'line' }), h('div', { class: 'line' }), h('div', { class: 'line' })), s.sideBar),
				h('div', { class: 'main' },
					tabs,
					colored(h('div', { class: 'editor' }, h('div', { class: 'line' }), h('div', { class: 'line' }), h('div', { class: 'line' })), s.editor),
					colored(h('div', { class: 'panel', text: 'TERMINAL' }), s.panel))),
			colored(h('div', { class: 'statusbar', text: 'main' }), s.statusBar));

		const notes = [];
		if (!preview.tinted && !preview.error) {
			notes.push(state.kind.startsWith('highContrast')
				? 'High contrast themes are not tinted.'
				: 'No tone is applied right now (turned off or no color selected).');
		}
		ui.previewNote.textContent = notes.join(' ');
		ui.previewNote.classList.toggle('hidden', notes.length === 0);

		if (preview.error) {
			ui.banner.textContent = preview.error;
			ui.banner.className = 'banner error';
		} else {
			ui.banner.className = 'banner hidden';
		}
	}

	function update() {
		const c = state.config;
		ui.noWorkspace.classList.toggle('hidden', state.hasWorkspace);
		ui.repoTitle.textContent = state.repoName;
		ui.enabled.checked = c.enabled;
		ui.accent.checked = c.accentBorder;

		const validColor = isHex(c.color);
		ui.selectedLabel.textContent = validColor ? 'Selected: ' + c.color : c.color ? 'Not a valid hex color.' : 'No color selected.';
		ui.colorPicker.value = validColor ? expandHex(c.color) : '#3b82f6';
		if (!skipIfFocused(ui.colorText)) {
			ui.colorText.value = c.color;
		}
		ui.colorError.classList.add('hidden');

		if (!skipIfFocused(ui.strength)) {
			ui.strength.value = String(c.strength);
		}
		ui.strengthValue.textContent = Number(c.strength).toFixed(3);

		if (!skipIfFocused(ui.emoji)) {
			ui.emoji.value = c.titleEmoji;
		}

		renderPalette();
		renderSurfaces();
		renderLocations();
		renderLogo();
		renderIcon();
		renderMock(state.preview);
		ui.actions.render(state.actions);
		renderVersions();
	}

	// ---------- messaging ----------

	window.addEventListener('message', event => {
		const message = event.data;
		if (!message || typeof message.type !== 'string') {
			return;
		}
		if (message.type === 'state') {
			state = message.state;
			update();
			if (state.requestTab) {
				showTab(state.requestTab, true);
			}
		} else if (message.type === 'icons') {
			icons.set(message.icons);
			ui.actions.redraw();
			if (state) {
				update();
			}
		} else if (message.type === 'newMenu' && typeof message.action === 'string') {
			ui.actions.newMenu(message.action);
		} else if (message.type === 'preview' && state) {
			state.preview = message.preview;
			renderMock(message.preview);
		}
	});

	build();
	const saved = vscode.getState();
	showTab(saved && saved.tab, false);
	post({ type: 'ready' });
})();
