// The Actions tab of the Repo Settings page: the card's buttons as parent cards and rows that are dragged
// into order, the unticked actions under them, and the dialogs that name an action or a parent.
// The page only posts ids, names and icon names; the extension checks them and pf writes pulpfixer.json.
(function () {
	'use strict';

	const { h, icons } = window.PF;
	const MENU_ID = /^[a-z][a-z0-9-]{0,39}$/;
	const DEFAULT_MENU_ICON = 'list-tree';
	const WHEN_TEXT = { changes: 'there are uncommitted files', unpushed: 'there are unpushed commits', pfBehind: 'the installed pf is older than this repo' };
	const EMPTY = { status: 'loading', notice: '', canEdit: false, canPlace: false, canName: false, buttons: [], available: [], suggestions: [] };

	const icon = name => h('span', { class: 'codicon codicon-' + name, 'aria-hidden': 'true' });

	function create({ post }) {
		let data = EMPTY;
		let drawn = null;
		/** What is being dragged: `{kind: 'action'|'menu', id, from: 'top'|'menu'|'available', slot, menu}`. */
		let drag = null;
		/** The focus key to restore after the next render. */
		let refocus = null;
		let query = '';

		const notice = h('p', { class: 'banner hidden' });
		const oldPf = h('p', { class: 'banner hidden', text: 'This pf is older than the extension: run pf update to drag and drop, rename actions and change their icons. Alt+Up and Alt+Down still move.' });
		const suggestions = h('div');
		const addParent = h('button', { type: 'button', class: 'primary', onclick: () => parentDialog(null) }, icon('add'), ' Add parent icon');
		const buttons = h('div', { class: 'ae-list ae-buttons', 'aria-label': 'Buttons on the card' });
		const search = h('input', {
			type: 'text',
			class: 'grow',
			placeholder: 'Search available actions',
			'aria-label': 'Search available actions',
			spellcheck: 'false',
			oninput: e => {
				query = e.target.value.trim().toLowerCase();
				renderAvailable();
			},
		});
		const available = h('div', { class: 'ae-list ae-available', 'aria-label': 'Available actions' });
		const el = h('div', { class: 'actions-editor' },
			notice, oldPf, suggestions,
			h('div', { class: 'ae-head' }, h('h3', { text: 'Buttons' }), addParent),
			buttons,
			h('div', { class: 'ae-head' }, h('h3', { text: 'Available' }), search),
			available);

		/** A write is on its way: the next state redraws even when pf refused it and nothing changed. */
		function send(message) {
			drawn = null;
			post(message);
		}

		// ---------- moving ----------

		const topRows = () => data.buttons.filter(b => b.depth === 0);
		const childRows = menu => data.buttons.filter(b => b.depth === 1 && b.menu === menu);

		/** Puts `item` before the slot or sibling `before` (undefined: last) in the parent `menu` ('' the top level). */
		function place(item, menu, before) {
			// A hidden action that leaves its parent would otherwise drop out of the buttons.
			const feature = item.from === 'available' || (!!item.hidden && menu === '');
			if (item.kind === 'menu') {
				send({ type: 'placeAction', id: item.slot, before });
				return;
			}
			send({ type: 'placeAction', id: item.id, menu, before, feature });
		}

		/** True when dropping there would change nothing. */
		function samePlace(item, menu, before) {
			if (item.from === 'available' || (item.from === 'menu' ? item.menu : '') !== menu) {
				return false;
			}
			const list = menu ? childRows(menu).map(r => r.id) : topRows().map(r => r.slot);
			const own = menu ? item.id : item.slot;
			const next = list[list.indexOf(own) + 1];
			return before === own || before === next;
		}

		/** Alt+Up / Alt+Down on a row. */
		function step(item, dir, key) {
			const list = item.from === 'menu' ? childRows(item.menu).map(r => r.id) : topRows().map(r => r.slot);
			const own = item.from === 'menu' ? item.id : item.slot;
			const at = list.indexOf(own);
			if (at < 0 || (dir === 'up' ? at === 0 : at === list.length - 1)) {
				return;
			}
			refocus = key;
			if (!data.canPlace) {
				send({ type: 'moveAction', id: item.from === 'menu' ? item.id : item.slot, dir });
				return;
			}
			place(item, item.from === 'menu' ? item.menu : '', dir === 'up' ? list[at - 1] : list[at + 2]);
		}

		/** Off the card: a child also leaves its parent. */
		const removal = item => (item.from === 'menu' ? { type: 'removeButton', id: item.id } : { type: 'setFeatured', id: item.id, featured: false });

		// ---------- drag and drop ----------

		function clearDrop() {
			for (const node of el.querySelectorAll('.drop-before, .drop-end, .drop-into')) {
				node.classList.remove('drop-before', 'drop-end', 'drop-into');
			}
		}

		function draggable(node, item) {
			if (!data.canPlace || !data.canEdit) {
				return;
			}
			node.setAttribute('draggable', 'true');
			node.addEventListener('dragstart', e => {
				drag = item;
				e.dataTransfer.effectAllowed = 'move';
				e.dataTransfer.setData('text/plain', item.id);
				node.classList.add('dragging');
				el.classList.add('is-dragging', 'dragging-' + item.kind);
			});
			node.addEventListener('dragend', () => {
				drag = null;
				node.classList.remove('dragging');
				el.classList.remove('is-dragging', 'dragging-action', 'dragging-menu');
				clearDrop();
			});
		}

		/** The first of `rows` whose middle is below the pointer: the drop goes before it. */
		function rowBelow(rows, y) {
			return rows.find(row => {
				const box = row.getBoundingClientRect();
				return y < box.top + box.height / 2;
			});
		}

		/**
		 * Where a drop at this point lands: `{menu, before, show: [node, class]}`, or `{remove: true}` over
		 * the available list. Null when nothing can be dropped there.
		 */
		function target(event) {
			if (!drag) {
				return null;
			}
			if (available.contains(event.target)) {
				return drag.kind === 'action' && drag.from !== 'available' ? { remove: true, show: [available, 'drop-into'] } : null;
			}
			if (!buttons.contains(event.target)) {
				return null;
			}
			const card = event.target.closest('.menu-card');
			if (card && drag.kind === 'action') {
				const menu = card.dataset.menu;
				const head = card.querySelector('.menu-head');
				const box = head.getBoundingClientRect();
				// The top of a header is the gap above the parent; the rest of the card is inside it.
				if (event.clientY > box.top + box.height * 0.35) {
					const children = card.querySelector('.menu-children');
					if (head.contains(event.target)) {
						return { menu, before: undefined, show: [head, 'drop-into'] };
					}
					const rows = [...children.querySelectorAll(':scope > .act-row')];
					const below = rowBelow(rows, event.clientY);
					return { menu, before: below && below.dataset.id, show: below ? [below, 'drop-before'] : [children, 'drop-end'] };
				}
			}
			const below = rowBelow([...buttons.children].filter(c => c.dataset.slot), event.clientY);
			return { menu: '', before: below && below.dataset.slot, show: below ? [below, 'drop-before'] : [buttons, 'drop-end'] };
		}

		el.addEventListener('dragover', e => {
			const to = target(e);
			clearDrop();
			if (!to) {
				return;
			}
			e.preventDefault();
			e.dataTransfer.dropEffect = 'move';
			if (to.remove || !samePlace(drag, to.menu, to.before)) {
				to.show[0].classList.add(to.show[1]);
			}
		});
		el.addEventListener('dragleave', e => {
			if (!el.contains(e.relatedTarget)) {
				clearDrop();
			}
		});
		el.addEventListener('drop', e => {
			const to = target(e);
			clearDrop();
			if (!to) {
				return;
			}
			e.preventDefault();
			const item = drag;
			if (to.remove) {
				send(removal(item));
			} else if (!samePlace(item, to.menu, to.before)) {
				place(item, to.menu, to.before);
			}
		});

		// ---------- dialogs ----------

		function field(label, input, hint) {
			return h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), input, hint ? h('span', { class: 'muted small', text: hint }) : null);
		}

		/** A text input whose Enter presses the dialog's primary button. */
		function textInput(props, submit) {
			return h('input', Object.assign({
				type: 'text',
				spellcheck: 'false',
				autocomplete: 'off',
				onkeydown: e => {
					if (e.key === 'Enter') {
						e.preventDefault();
						submit();
					}
				},
			}, props));
		}

		/** The icon field of a dialog: the grid, and "Default icon" when one is set. `value` is a name, null (reset) or undefined (untouched). */
		function iconField(current, fallback, canReset, submit) {
			let value;
			const reset = h('button', { type: 'button', class: 'link', text: 'Use the default icon', onclick: () => {
				value = null;
				picker.value = fallback || '';
				reset.classList.add('hidden');
			} });
			reset.classList.toggle('hidden', !canReset);
			const picker = icons.grid({
				value: current,
				emptyText: 'Default icon',
				onChange: name => {
					value = name || undefined;
					reset.classList.remove('hidden');
				},
				onCommit: submit,
			});
			const node = h('div', { class: 'field' }, h('div', { class: 'row tight' }, h('span', { class: 'field-label', text: 'Icon' }), reset), picker.el);
			return { node, picker, get value() { return value; } };
		}

		function actionDialog(id) {
			const item = find(id);
			if (!item || !data.canName || !data.canEdit) {
				return;
			}
			let opened;
			const submit = () => opened.submit();
			const renamed = !!item.defaultLabel;
			const fallback = item.defaultLabel || item.label;
			const name = textInput({ value: renamed ? item.label : '', placeholder: fallback, maxlength: '120', 'aria-label': 'Name' }, submit);
			const chooser = iconField(item.icon, item.defaultIcon, !!item.defaultIcon, submit);
			opened = icons.dialog('Edit action', h('div', null,
				h('p', { class: 'muted small' }, h('code', { text: item.command || item.id })),
				field('Name', name, 'Shown on the button’s tooltip and in its parent’s menu. Empty uses “' + fallback + '”.'),
				chooser.node), [
				{ text: 'Cancel' },
				{
					text: 'Save',
					kind: 'primary',
					run: () => {
						const typed = name.value.trim();
						const label = typed === '' ? (renamed ? null : undefined) : typed === item.label ? undefined : typed;
						const picked = chooser.value === item.icon ? undefined : chooser.value;
						if (label !== undefined || picked !== undefined) {
							send({ type: 'saveAction', id: item.id, label, icon: picked });
						}
					},
				},
			], () => {
				chooser.picker.reveal();
				name.focus();
				name.select();
			});
		}

		/** `menu` is a parent row, or null for a new one; `move` is an action that goes into a new one. */
		function parentDialog(menu, move) {
			if (!data.canEdit) {
				return;
			}
			let opened;
			const submit = () => opened.submit();
			const creating = !menu;
			const custom = menu && menu.label !== menu.id ? menu.label : '';
			const taken = new Set(data.buttons.filter(b => b.kind === 'menu').map(b => b.id));
			const problem = h('span', { class: 'error-text small hidden' });
			const id = textInput({ placeholder: 'services', maxlength: '40', 'aria-label': 'Name', oninput: () => problem.classList.add('hidden') }, submit);
			const label = textInput({ value: custom, placeholder: creating ? 'Same as the name' : menu.id, maxlength: '120', 'aria-label': 'Label' }, submit);
			const chooser = iconField(creating ? '' : menu.icon, DEFAULT_MENU_ICON, !creating && data.canName && menu.icon !== DEFAULT_MENU_ICON, submit);
			const promote = h('input', { type: 'checkbox' });
			promote.checked = !creating && !!menu.promoteSingle;
			opened = icons.dialog(creating ? 'New parent icon' : 'Edit parent ' + menu.id, h('div', null,
				creating ? field('Name', id, 'A short name pf stores, such as services.') : null,
				creating ? problem : null,
				field('Label', label, 'Shown on the parent icon’s tooltip. Empty uses the name.'),
				chooser.node,
				h('label', { class: 'check' }, promote, h('span', { text: 'When only one action is showing, make it the button itself' }))), [
				...(creating ? [] : [{
					text: 'Delete parent',
					kind: 'danger',
					left: true,
					run: () => send({ type: 'removeMenu', id: menu.id }),
				}]),
				{ text: 'Cancel' },
				{
					text: creating ? 'Create' : 'Save',
					kind: 'primary',
					run: () => {
						const name = creating ? id.value.trim() : menu.id;
						if (creating && (!MENU_ID.test(name) || taken.has(name))) {
							problem.textContent = taken.has(name) ? name + ' is already a parent.' : 'A letter, then lowercase letters, digits and dashes.';
							problem.classList.remove('hidden');
							id.focus();
							return false;
						}
						const typed = label.value.trim();
						const message = { type: 'saveMenu', id: name, create: creating };
						if (typed && typed !== custom) {
							message.label = typed;
						} else if (!typed && custom && data.canName) {
							message.label = null;
						}
						if (chooser.value !== undefined && (creating ? chooser.value !== null : chooser.value !== menu.icon)) {
							message.icon = chooser.value;
						}
						if (promote.checked !== (!creating && !!menu.promoteSingle)) {
							message.promoteSingle = promote.checked;
						}
						if (move) {
							message.move = move;
						}
						if (creating || message.label !== undefined || message.icon !== undefined || message.promoteSingle !== undefined) {
							send(message);
						}
						return true;
					},
				},
			], () => {
				chooser.picker.reveal();
				const first = creating ? id : label;
				first.focus();
				first.select();
			});
		}

		// ---------- rows ----------

		const find = id => data.buttons.find(b => b.kind === 'action' && b.id === id) || data.available.find(a => a.id === id);

		function iconButton(name, title, onclick, extra) {
			return h('button', Object.assign({ type: 'button', class: 'tool', title, 'aria-label': title, disabled: !data.canEdit, onclick }, extra || {}), icon(name));
		}

		/** The drag handle, which also takes the focus for Alt+Up / Alt+Down. */
		function grip(item, key, label) {
			return h('button', {
				type: 'button',
				class: 'grip',
				title: data.canPlace ? 'Drag, or press Alt+Up / Alt+Down' : 'Press Alt+Up / Alt+Down to move',
				'aria-label': 'Move ' + label,
				'data-focus': key,
				disabled: !data.canEdit,
			}, icon('gripper'));
		}

		function movable(node, item, key) {
			node.addEventListener('keydown', e => {
				if (data.canEdit && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
					e.preventDefault();
					e.stopPropagation();
					step(item, e.key === 'ArrowUp' ? 'up' : 'down', key);
				}
			});
		}

		function describe(item) {
			const shown = item.when && item.when.length ? 'Shown only when ' + item.when.map(c => WHEN_TEXT[c] || c).join(' and ') : '';
			return h('button', {
				type: 'button',
				class: 'act-text',
				title: data.canName ? 'Change the name and icon' : item.label,
				disabled: !data.canEdit || !data.canName,
				onclick: () => actionDialog(item.id),
			},
			h('span', { class: 'act-name' }, item.label, item.defaultLabel ? h('span', { class: 'tag', title: 'Named in this repo. pf calls it: ' + item.defaultLabel, text: 'renamed' }) : null),
			h('span', { class: 'muted small act-command', text: item.command || item.id }),
			shown ? h('span', { class: 'muted small', text: shown }) : null);
		}

		function iconTile(name, title, onclick, disabled) {
			return h('button', { type: 'button', class: 'icon-tile', title, 'aria-label': title, disabled, onclick }, icons.node(name));
		}

		function actionRow(item, from) {
			const hidden = from === 'menu' && !item.featured;
			const state = { kind: 'action', id: item.id, from, slot: item.slot || '', menu: item.menu || '', hidden };
			const key = from + ':' + item.id;
			const tools = [];
			if (from === 'menu') {
				tools.push(iconButton(item.featured ? 'eye' : 'eye-closed', item.featured ? 'Shown in the menu. Hide it' : 'Hidden from the menu. Show it',
					() => {
						refocus = key + ':eye';
						send({ type: 'setFeatured', id: item.id, featured: !item.featured });
					}, { 'data-focus': key + ':eye', 'aria-pressed': String(!!item.featured) }));
			}
			if (from === 'available') {
				tools.push(h('button', {
					type: 'button',
					class: 'add',
					title: 'Make it a button',
					'aria-label': 'Add ' + item.label,
					disabled: !data.canEdit,
					onclick: () => send({ type: 'setFeatured', id: item.id, featured: true }),
				}, icon('add'), ' Add'));
			}
			tools.push(iconButton('list-tree', 'Move to a parent...', () => send({ type: 'editMenu', id: item.id })));
			if (from !== 'available') {
				tools.push(iconButton('close', 'Remove this button', () => send(removal(state))));
			}
			const row = h('div', { class: 'act-row' + (hidden ? ' is-hidden' : ''), 'data-id': item.id, 'data-slot': from === 'top' ? item.slot : undefined },
				from === 'available' ? h('span', { class: 'grip static', 'aria-hidden': 'true' }, data.canPlace ? icon('gripper') : null) : grip(state, key, item.label),
				iconTile(item.icon, data.canName ? 'Change the name and icon of ' + item.label : item.label, () => actionDialog(item.id), !data.canEdit || !data.canName),
				describe(item),
				hidden ? h('span', { class: 'muted small', text: 'hidden' }) : null,
				h('div', { class: 'tools' }, tools));
			if (from !== 'available') {
				movable(row, state, key);
			}
			draggable(row, state);
			return row;
		}

		function menuCard(menu) {
			const state = { kind: 'menu', id: menu.id, from: 'top', slot: menu.slot, menu: '' };
			const key = 'menu:' + menu.id;
			const rows = childRows(menu.id);
			const summary = (menu.label !== menu.id ? menu.id + ' · ' : '') +
				(menu.count === 1 ? '1 action' : menu.count + ' actions') +
				(menu.promoteSingle ? ' · a single one shows as itself' : '');
			const head = h('div', { class: 'menu-head' },
				grip(state, key, menu.label),
				iconTile(menu.icon, 'Edit the parent ' + menu.label, () => parentDialog(menu), !data.canEdit),
				h('button', { type: 'button', class: 'act-text', disabled: !data.canEdit, title: 'Edit the parent', onclick: () => parentDialog(menu) },
					h('span', { class: 'act-name', text: menu.label }),
					h('span', { class: 'muted small', text: summary })),
				h('div', { class: 'tools' },
					iconButton('edit', 'Edit the parent: icon, label', () => parentDialog(menu)),
					iconButton('trash', 'Delete this parent. Its actions become their own buttons.', () => send({ type: 'removeMenu', id: menu.id }))));
			movable(head, state, key);
			draggable(head, state);
			return h('div', { class: 'menu-card', 'data-slot': menu.slot, 'data-menu': menu.id },
				head,
				h('div', { class: 'menu-children' },
					rows.length ? rows.map(row => actionRow(row, 'menu')) : h('p', { class: 'muted small empty', text: data.canPlace ? 'Drag actions here.' : 'No actions yet.' })));
		}

		function renderAvailable() {
			const all = data.available;
			const shown = all.filter(a => !query || [a.label, a.id, a.command, a.group].some(text => (text || '').toLowerCase().includes(query)));
			const grouped = new Set(all.map(a => a.group || '')).size > 1;
			const rows = [];
			let last = null;
			for (const item of shown) {
				const group = item.group || '';
				if (grouped && group !== last) {
					rows.push(h('h4', { class: 'ae-group', text: group || 'Other' }));
				}
				last = group;
				rows.push(actionRow(item, 'available'));
			}
			if (!shown.length) {
				rows.push(h('p', { class: 'muted empty', text: all.length ? 'No action matches.' : data.buttons.length ? 'Every action is already a button.' : '' }));
			}
			available.replaceChildren(...rows);
		}

		function render(next) {
			const state = next || EMPTY;
			const key = JSON.stringify(state);
			if (key === drawn) {
				return;
			}
			const focused = refocus || (document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.focus : null);
			data = state;
			drawn = key;
			drag = null;
			el.classList.remove('is-dragging', 'dragging-action', 'dragging-menu');

			notice.textContent = data.notice;
			notice.classList.toggle('hidden', !data.notice);
			oldPf.classList.toggle('hidden', !(data.status === 'ready' && !data.canPlace));
			addParent.disabled = !data.canEdit;

			suggestions.replaceChildren(...data.suggestions.map(s => h('div', { class: 'suggest' },
				icons.node(s.icon, DEFAULT_MENU_ICON),
				h('span', { class: 'text' }, s.summary || s.label),
				h('button', {
					type: 'button',
					text: 'Group',
					disabled: !data.canEdit,
					title: 'Group these actions under ' + (s.label || s.id),
					onclick: () => send({ type: 'applySuggestion', id: s.id }),
				}))));

			const top = topRows().map(b => (b.kind === 'menu' ? menuCard(b) : actionRow(b, 'top')));
			buttons.replaceChildren(...(top.length ? top : [h('p', {
				class: 'muted empty',
				text: data.status === 'loading' ? 'Loading the repo actions...' : data.notice ? '' : 'No buttons yet. Add one from the list below.',
			})]));
			renderAvailable();

			if (focused) {
				const again = el.querySelector('[data-focus="' + CSS.escape(focused) + '"]');
				if (again && !again.disabled) {
					again.focus();
				}
			}
			refocus = null;
		}

		return {
			el,
			render,
			/** Draw again from the same state (the icon list arrived). */
			redraw() {
				drawn = null;
				render(data);
			},
			/** "New menu..." from the quick pick: the dialog, then the action moves in. */
			newMenu(action) {
				parentDialog(null, action);
			},
		};
	}

	window.PF.actionsEditor = { create };
})();
