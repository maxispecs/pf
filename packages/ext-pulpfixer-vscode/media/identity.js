// Webview script for the Repo Identity card. Strict CSP: no inline styles, DOM APIs only.
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const root = document.getElementById('card');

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

	const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
	const ACTION_KINDS = ['run', 'build', 'check', 'commit', 'push', 'deploy', 'production', 'publish', 'docs', 'agent', 'update', 'other'];

	let actionsKey = '';
	let actionsEl = null;
	/** Buttons from the last actions row, including parents (`items`). */
	let actionButtons = [];
	/** The parent icon whose menu is open. Page state: a refresh that does not change the buttons leaves it open. */
	let openMenuId = null;
	/** The open menu stays until closed (a click or key opened it); an unpinned one is a hover and closes on leaving. */
	let menuPinned = false;

	// A native `title` tooltip does not show reliably in this webview, so the buttons' labels are drawn as a hint.
	const HINT_DELAY_MS = 400;
	/** Moving to the next button within this long after a hint closed shows its hint at once. */
	const HINT_WARM_MS = 300;
	const hint = h('div', 'hint');
	hint.setAttribute('role', 'tooltip');
	hint.setAttribute('aria-hidden', 'true');
	document.body.append(hint);
	let hintAnchor = null;
	let hintShown = false;
	let hintTimer = 0;
	let hintClosedAt = 0;

	function placeHint() {
		if (!hintAnchor || !hintAnchor.isConnected) {
			hideHint();
			return;
		}
		hint.textContent = hintAnchor.dataset.hint || '';
		const margin = 4;
		const gap = 4;
		const a = hintAnchor.getBoundingClientRect();
		const vw = document.documentElement.clientWidth;
		const vh = document.documentElement.clientHeight;
		const w = hint.offsetWidth;
		const ht = hint.offsetHeight;
		// Below the button, above it when there is no room, else wherever it fits in the view.
		let top = a.bottom + gap;
		if (top + ht > vh - margin && a.top - gap - ht >= margin) {
			top = a.top - gap - ht;
		}
		top = Math.max(margin, Math.min(top, vh - ht - margin));
		const left = Math.max(margin, Math.min(a.left + a.width / 2 - w / 2, vw - w - margin));
		hint.style.setProperty('left', Math.round(left) + 'px');
		hint.style.setProperty('top', Math.round(top) + 'px');
		hint.classList.add('hint-shown');
		hintShown = true;
	}

	function showHint(anchor, immediate) {
		clearTimeout(hintTimer);
		// The open menu replaces the hint of its own icon.
		if (anchor.dataset.menu && anchor.dataset.menu === openMenuId) {
			return;
		}
		hintAnchor = anchor;
		if (immediate || hintShown || Date.now() - hintClosedAt < HINT_WARM_MS) {
			placeHint();
		} else {
			hintTimer = setTimeout(placeHint, HINT_DELAY_MS);
		}
	}

	function hideHint() {
		clearTimeout(hintTimer);
		if (hintShown) {
			hintClosedAt = Date.now();
		}
		hintAnchor = null;
		hintShown = false;
		hint.classList.remove('hint-shown');
	}

	function hintTarget(node) {
		return node instanceof Element ? node.closest('[data-hint]') : null;
	}

	document.addEventListener('mouseover', event => {
		const target = hintTarget(event.target);
		if (target !== hintAnchor) {
			if (target) {
				showHint(target, false);
			} else {
				hideHint();
			}
		}
	});
	document.documentElement.addEventListener('mouseleave', hideHint);
	document.addEventListener('focusin', event => {
		const target = hintTarget(event.target);
		if (target && target.matches(':focus-visible')) {
			showHint(target, true);
		}
	});
	document.addEventListener('focusout', event => {
		if (hintTarget(event.target) === hintAnchor) {
			hideHint();
		}
	});
	document.addEventListener('pointerdown', event => {
		hideHint();
		if (!openMenuId) {
			return;
		}
		const target = event.target;
		// The parent button's own click toggles. A press inside the menu chooses a child.
		if (target instanceof Element && (target.closest('.action-menu') || target.closest('.act-menu'))) {
			return;
		}
		openMenuId = null;
		syncMenu();
	});
	document.addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			hideHint();
			if (openMenuId) {
				const id = openMenuId;
				openMenuId = null;
				syncMenu();
				const opener = root.querySelector('[data-menu="' + CSS.escape(id) + '"]');
				if (opener) {
					opener.focus();
				}
			}
		}
	});
	window.addEventListener('blur', hideHint);
	window.addEventListener('scroll', hideHint, true);

	/** One flat icon button; its label is the hover hint and names it for screen readers. */
	function iconButton(icon, label, onClick, extraClass) {
		const button = h('button', 'act' + (extraClass ? ' ' + extraClass : ''));
		button.type = 'button';
		button.dataset.hint = label;
		button.setAttribute('aria-label', label);
		button.append(h('span', 'codicon codicon-' + (ICON_NAME.test(icon) ? icon : 'terminal')));
		button.addEventListener('click', onClick);
		return button;
	}

	/**
	 * The row of featured repo actions. The same element is reused while the actions are unchanged, so the
	 * periodic refresh does not rebuild the buttons under the pointer (that would drop a tooltip or focus).
	 */
	function actionsRow(actions) {
		const a = actions || { buttons: [], canEdit: false, hint: '' };
		const key = JSON.stringify(a);
		if (key === actionsKey) {
			return actionsEl;
		}
		actionsKey = key;
		const buttons = Array.isArray(a.buttons) ? a.buttons : [];
		actionButtons = buttons;
		if (!buttons.length && !a.canEdit && !a.hint) {
			actionsEl = null;
			return null;
		}
		// With buttons the row sits beside the name; a hint alone gets its own line under the card.
		const row = h('div', buttons.length || a.canEdit ? 'actions actions-inline' : 'actions');
		row.setAttribute('role', 'toolbar');
		row.setAttribute('aria-label', 'Repo actions');
		for (const b of buttons) {
			// The color family is a whitelist (src/actions.ts ACTION_KINDS): only these names reach the class attribute.
			const kind = ACTION_KINDS.includes(b.kind) ? b.kind : 'other';
			const items = menuItems(b);
			if (items.length) {
				const button = iconButton(b.icon, b.label, () => toggleMenu(b.id), 'kind-' + kind + ' act-menu');
				button.dataset.menu = typeof b.id === 'string' ? b.id : '';
				button.setAttribute('aria-haspopup', 'menu');
				button.setAttribute('aria-expanded', 'false');
				button.append(h('span', 'codicon codicon-chevron-down'));
				row.append(button);
			} else {
				row.append(iconButton(b.icon, b.label, () => vscode.postMessage({ type: 'run', id: b.id }), 'kind-' + kind));
			}
		}
		if (a.canEdit) {
			row.append(iconButton('edit', 'Choose featured actions...', () => vscode.postMessage({ type: 'editActions' }), 'act-edit'));
		}
		if (a.hint) {
			row.append(h('span', 'actions-hint', a.hint));
		}
		actionsEl = row;
		return row;
	}

	/** Children of a parent button. A leaf, or a child missing an id or a label, has none. */
	function menuItems(button) {
		if (!button || !Array.isArray(button.items)) {
			return [];
		}
		return button.items.filter(item => item && typeof item.id === 'string' && item.id && typeof item.label === 'string');
	}

	/**
	 * A click on a parent icon. A menu opened by hovering stays open (the click pins it, so leaving does not close it);
	 * a click on a pinned one closes it. Keyboard and touch have no hover, so for them this is the way in.
	 */
	function toggleMenu(id) {
		if (openMenuId === id && menuPinned) {
			openMenuId = null;
		} else {
			openMenuId = id;
			menuPinned = true;
		}
		syncMenu();
	}

	// The menu also opens when the pointer rests on its parent icon and closes shortly after it leaves both.
	const MENU_OPEN_MS = 120;
	const MENU_CLOSE_MS = 250;
	let menuTimer = 0;

	function scheduleMenu(id) {
		clearTimeout(menuTimer);
		if (id) {
			if (openMenuId === id) {
				return;
			}
			menuTimer = setTimeout(() => {
				hideHint();
				openMenuId = id;
				menuPinned = false;
				syncMenu();
			}, openMenuId ? 0 : MENU_OPEN_MS);
		} else if (openMenuId && !menuPinned) {
			menuTimer = setTimeout(() => {
				if (!menuPinned) {
					openMenuId = null;
					syncMenu();
				}
			}, MENU_CLOSE_MS);
		}
	}

	document.addEventListener('mouseover', event => {
		const target = event.target instanceof Element ? event.target : null;
		const opener = target ? target.closest('[data-menu]') : null;
		if (opener && opener.dataset.menu) {
			scheduleMenu(opener.dataset.menu);
		} else if (target && target.closest('.action-menu')) {
			clearTimeout(menuTimer);
		} else {
			scheduleMenu(null);
		}
	});
	document.documentElement.addEventListener('mouseleave', () => scheduleMenu(null));

	/**
	 * The open menu, an overlay under its icon (inline under the card when the view is too short; see placeMenu).
	 * Rebuilt from `openMenuId`; a refresh that replaces the card calls this again and the menu stays open.
	 */
	function syncMenu() {
		const existing = document.querySelector('.action-menu');
		if (existing) {
			existing.remove();
		}
		const parent = actionButtons.find(b => b && b.id === openMenuId && menuItems(b).length);
		for (const button of root.querySelectorAll('[data-menu]')) {
			const open = !!parent && button.dataset.menu === openMenuId;
			button.setAttribute('aria-expanded', open ? 'true' : 'false');
			button.classList.toggle('act-open', open);
		}
		if (!parent) {
			openMenuId = null;
			menuPinned = false;
			return;
		}
		const menu = h('div', 'action-menu');
		menu.setAttribute('role', 'menu');
		menu.setAttribute('aria-label', parent.label || parent.id);
		for (const item of menuItems(parent)) {
			const kind = ACTION_KINDS.includes(item.kind) ? item.kind : 'other';
			const row = h('button', 'action-menu-item kind-' + kind);
			row.type = 'button';
			row.setAttribute('role', 'menuitem');
			const icon = ICON_NAME.test(item.icon) ? item.icon : 'terminal';
			row.append(h('span', 'codicon codicon-' + icon), h('span', 'action-menu-label', item.label));
			row.addEventListener('click', () => {
				vscode.postMessage({ type: 'run', id: item.id });
				openMenuId = null;
				syncMenu();
			});
			row.addEventListener('keydown', event => {
				const items = [...menu.querySelectorAll('[role="menuitem"]')];
				const index = items.indexOf(row);
				if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
					event.preventDefault();
					const next = items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
					if (next) {
						next.focus();
					}
				}
			});
			menu.append(row);
		}
		placeMenu(menu);
		// A label cut by the narrow overlay shows its full text as the hover hint.
		for (const row of menu.querySelectorAll('.action-menu-item')) {
			const label = row.querySelector('.action-menu-label');
			if (label && label.scrollWidth > label.clientWidth) {
				row.dataset.hint = label.textContent || '';
			}
		}
	}

	/**
	 * Draws the open menu as an overlay under its parent icon (above it when there is no room below), on top of
	 * the rows below the card. A webview cannot draw outside its own view, so when the list fits neither below nor
	 * above in the view's current height it goes back to being a block under the card, which the view scrolls.
	 */
	function placeMenu(menu) {
		const opener = root.querySelector('[data-menu="' + CSS.escape(openMenuId || '') + '"]');
		if (opener) {
			document.body.append(menu);
			menu.classList.add('action-menu-overlay');
			const margin = 4;
			const gap = 2;
			const a = opener.getBoundingClientRect();
			const vw = document.documentElement.clientWidth;
			const vh = document.documentElement.clientHeight;
			const w = menu.offsetWidth;
			const ht = menu.offsetHeight;
			const below = a.bottom + gap;
			const above = a.top - gap - ht;
			let top = null;
			if (below + ht <= vh - margin) {
				top = below;
			} else if (above >= margin) {
				top = above;
			}
			if (top !== null && w <= vw - 2 * margin) {
				const left = Math.max(margin, Math.min(a.left, vw - w - margin));
				menu.style.setProperty('left', Math.round(left) + 'px');
				menu.style.setProperty('top', Math.round(top) + 'px');
				return;
			}
			menu.classList.remove('action-menu-overlay');
			menu.style.removeProperty('left');
			menu.style.removeProperty('top');
		}
		const card = root.querySelector('.card');
		if (card) {
			card.after(menu);
		} else {
			root.append(menu);
		}
	}

	/** The view was resized or scrolled: the parent icon moved, so the open menu is placed again. */
	function replaceMenu() {
		const menu = document.querySelector('.action-menu');
		if (menu && openMenuId) {
			placeMenu(menu);
		}
	}
	window.addEventListener('resize', replaceMenu);
	window.addEventListener('scroll', replaceMenu, true);

	let logoKey = '';
	let logoEl = null;

	/** The logo box, reused while its image is unchanged so a refresh never reloads the picture. */
	function logoBox(state) {
		const letter = (state.name || '?').trim().charAt(0).toUpperCase();
		// Sizing is a whitelist of class names: only these values ever reach the class attribute.
		const fit = state.logoFit === 'height' ? 'height' : 'contain';
		const align = state.logoAlign === 'left' || state.logoAlign === 'right' ? state.logoAlign : 'center';
		// Without an image the chosen codicon stands in (the name is checked, it becomes a class), else the first letter.
		const icon = !state.logoSrc && typeof state.icon === 'string' && ICON_NAME.test(state.icon) ? state.icon : '';
		const key = state.logoSrc ? ['img', state.logoSrc, fit, align].join(':') : icon ? 'icon:' + icon : 'letter:' + letter;
		if (key === logoKey && logoEl) {
			return logoEl;
		}
		const logo = h('div', state.logoSrc ? 'logo fit-' + fit + ' align-' + align : 'logo logo-empty');
		if (state.logoSrc) {
			logo.title = 'Repo logo. To change it, drag an image from the Explorer here and hold Shift while you drop it.';
			const img = document.createElement('img');
			img.src = state.logoSrc;
			img.alt = '';
			logo.append(img);
		} else {
			// No logo yet: a click picks an icon (a dropped image still becomes the logo).
			logo.title = (icon ? 'Repo icon' : 'No repo logo') + '. Click to choose an icon, or drag an image from the Explorer here and hold Shift while you drop it.';
			logo.tabIndex = 0;
			logo.setAttribute('role', 'button');
			logo.setAttribute('aria-label', 'Choose a repo icon');
			logo.addEventListener('click', () => vscode.postMessage({ type: 'chooseIcon' }));
			logo.addEventListener('keydown', event => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					vscode.postMessage({ type: 'chooseIcon' });
				}
			});
			if (icon) {
				logo.append(h('span', 'codicon codicon-' + icon));
			} else {
				logo.textContent = letter;
			}
		}
		logoKey = key;
		logoEl = logo;
		return logo;
	}

	/** `12345` -> `12.3k`, so a big diff still fits the narrow card. */
	function compactCount(n) {
		return n >= 10000 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
	}

	/** The `+added -removed` pair for a diff size; null when it is missing, malformed or empty. Cached data is not trusted. */
	function linesEl(lines, plain, delta) {
		const ok = n => typeof n === 'number' && Number.isInteger(n) && n >= 0;
		if (!lines || !ok(lines.added) || !ok(lines.removed) || (lines.added === 0 && lines.removed === 0)) {
			return null;
		}
		const el = h('span', plain ? 'lines lines-plain' : 'lines');
		el.title = lines.added + (lines.added === 1 ? ' line added, ' : ' lines added, ') + lines.removed + (lines.removed === 1 ? ' line removed' : ' lines removed');
		if (delta) {
			// One net number (added minus removed) instead of the pair.
			const net = lines.added - lines.removed;
			el.title = (net > 0 ? '+' : net < 0 ? '\u2212' : '') + compactCount(Math.abs(net)) + ' net lines (' + el.title + ')';
			el.append(h('span', 'lines-delta', (net > 0 ? '+' : net < 0 ? '\u2212' : '\u00b1') + compactCount(Math.abs(net))));
			return el;
		}
		el.append(h('span', 'lines-added', '+' + compactCount(lines.added)), h('span', 'lines-removed', '\u2212' + compactCount(lines.removed)));
		return el;
	}

	function linesText(lines, delta) {
		const el = linesEl(lines, false, delta);
		return el ? ' (' + el.title + ')' : '';
	}

	/** Long enough that a normal double-click arrives before the single click bumps. */
	const VERSION_CLICK_MS = 400;

	/** A package path or `stack`. Anything else is not sent (the bump checks it against versions.json anyway). */
	function versionTarget(value) {
		return typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\u0000-\u001f]/.test(value) ? value : '';
	}

	/**
	 * One version on the line under the repo name. A click bumps minor and a double-click bumps major, when the
	 * workspace is trusted and the target is known. Otherwise it stays text.
	 */
	function versionLink(className, text, title, target, canBump) {
		const safe = versionTarget(target);
		const link = canBump === true && safe;
		const hint = link
			? title + '. Click to bump minor, double-click to bump major'
			: canBump === false
				? title + '. Trust this workspace to bump versions'
				: title;
		if (!link) {
			const el = h('span', className, text);
			el.title = hint;
			return el;
		}
		const button = h('button', className, text);
		button.type = 'button';
		button.title = hint;
		button.dataset.hint = hint;
		button.setAttribute('aria-label', hint);
		let wait = 0;
		button.addEventListener('click', event => {
			// The second click of a double-click has detail 2. A later click of the same series is ignored.
			if (event.detail > 1) {
				clearTimeout(wait);
				wait = 0;
				if (event.detail === 2) {
					vscode.postMessage({ type: 'bump', target: safe, part: 'major' });
				}
				return;
			}
			// Keyboard activation (detail 0) has no double-click, so it bumps minor at once.
			if (event.detail === 0) {
				vscode.postMessage({ type: 'bump', target: safe, part: 'minor' });
				return;
			}
			clearTimeout(wait);
			wait = setTimeout(() => {
				wait = 0;
				vscode.postMessage({ type: 'bump', target: safe, part: 'minor' });
			}, VERSION_CLICK_MS);
		});
		return button;
	}

	let stateKey = '';

	function render(state) {
		const { at, ...content } = state;
		const key = JSON.stringify(content);
		vscode.setState(state);
		if (key === stateKey) {
			return;
		}
		stateKey = key;
		const logo = logoBox(state);

		const info = h('div', 'info');
		// A real button, so Enter and Space rename as well as a click. The page sends no text; the extension asks.
		const name = h('button', 'name', state.name);
		name.type = 'button';
		name.dataset.hint = 'Click to rename this repo';
		name.setAttribute('aria-label', 'Rename ' + (state.name || 'repo'));
		name.addEventListener('click', () => vscode.postMessage({ type: 'rename' }));
		info.append(name);
		// The line below the name: the version and, beside it, the files with uncommitted changes. The versions are
		// the main packages' when the repo has any (the stack version then sits beside them in a badge; with several
		// mains only the versions are shown, in the versions pane's order, the package name in each tooltip), else the stack's.
		// Each version is a link: one click bumps minor, a double-click bumps major. The first click waits so the
		// second can take its place. Only the target and the part leave the page; the extension checks both.
		const hasChanges = typeof state.changes === 'number' && state.changes > 0;
		const mains = (Array.isArray(state.mains) ? state.mains : []).filter(m => m && typeof m.label === 'string' && typeof m.version === 'string' && m.version);
		if (mains.length || state.version || hasChanges) {
			const meta = h('div', 'meta');
			if (mains.length) {
				for (const main of mains) {
					meta.append(versionLink('version', 'v' + main.version, main.label + ' version ' + main.version, main.target, state.canBump));
				}
			} else if (state.version) {
				meta.append(versionLink('version', 'v' + state.version, 'Stack version ' + state.version, 'stack', state.canBump));
			}
			if (mains.length && state.version) {
				meta.append(versionLink('stack-badge', state.version, 'Stack version ' + state.version, 'stack', state.canBump));
			}
			if (hasChanges) {
				const label = state.changes + (state.changes === 1 ? ' uncommitted file' : ' uncommitted files') + linesText(state.changeLines) + ' - click to commit them';
				const changes = h('button', 'changes');
				changes.type = 'button';
				changes.title = label;
				changes.addEventListener('click', () => vscode.postMessage({ type: 'commit' }));
				changes.setAttribute('aria-label', label);
				changes.append(h('span', 'codicon codicon-git-commit'), h('span', 'changes-count', String(state.changes)));
				const changeLines = linesEl(state.changeLines);
				if (changeLines) {
					changes.append(changeLines);
				}
				meta.append(changes);
			}
			info.append(meta);
		}

		const card = h('div', 'card');
		card.append(logo, info);
		const children = [card];

		const actions = actionsRow(state.actions);
		if (actions) {
			if (actions.classList.contains('actions-inline')) {
				card.append(actions);
			} else {
				children.push(actions);
			}
		}

		agentTimes = [];
		const agents = Array.isArray(state.agents) ? state.agents : [];
		if (agents.length) {
			const list = h('div', 'agents');
			for (const run of agents) {
				const row = h('div', 'agent');
				row.title = run.title;
				if (typeof run.id === 'string' && run.id) {
					// Clickable: the extension opens this chat in the agent pane (it checks the id against the chats it listed).
					const chatId = run.id;
					const open = () => vscode.postMessage({ type: 'openChat', id: chatId });
					row.classList.add('agent-link');
					row.title = run.title + ' (open in the agent pane)';
					row.tabIndex = 0;
					row.setAttribute('role', 'button');
					row.addEventListener('click', open);
					row.addEventListener('keydown', e => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							open();
						}
					});
				}
				const time = h('span', 'agent-time');
				const dot = h('span', 'agent-dot');
				row.append(dot, h('span', 'agent-title', run.title), time);
				agentTimes.push({ el: time, dot, run });
				list.append(row);
			}
			children.push(list);
		}
		const commits = Array.isArray(state.commits) ? state.commits : [];
		if (commits.length) {
			const list = h('div', 'agents');
			for (const commit of commits) {
				const row = h('div', 'agent');
				const state = commit.pushed === true ? 'Pushed' : commit.pushed === false ? 'Not pushed' : '';
				row.title = String(commit.hash).slice(0, 7) + ' ' + commit.title + (state ? ' (' + state.toLowerCase() + ')' : '') + linesText(commit.lines, true);
				const time = h('span', 'agent-time');
				const icon = h('span', 'codicon codicon-git-commit commit-icon' + (commit.pushed === true ? ' commit-pushed' : commit.pushed === false ? ' commit-local' : ''));
				row.append(icon, h('span', 'agent-title', commit.title));
				// Committed lines are plain (black and white) and show the net delta; only the uncommitted ones are colored pairs.
				const commitLines = linesEl(commit.lines, true, true);
				if (commitLines) {
					row.append(commitLines);
				}
				row.append(time);
				agentTimes.push({ el: time, run: { status: 'success', updatedAt: commit.updatedAt }, commit: true });
				list.append(row);
			}
			children.push(list);
		}
		// The Source Control card can carry the versions list (the `bgTone.versions` = `card` setting).
		const versions = window.bgToneVersions ? window.bgToneVersions.render(state.versions, message => vscode.postMessage(message), true) : null;
		if (versions) {
			children.push(versions);
		}
		updateAgentTime();
		root.replaceChildren(...children);
		fitCard();
		syncMenu();
		if (hintShown) {
			placeHint();
		}
	}

	/**
	 * The width the info column wants: the whole title, and nothing else. The version and commit-count line does not
	 * count (it is usually the wider one, and it clips on its own), so the layout only changes when the title no
	 * longer fits.
	 */
	function wantedInfoWidth(name) {
		return name ? Math.ceil(name.scrollWidth) : 0;
	}

	/**
	 * The compact layout (title hidden, smaller buttons) when the card is too narrow for the title. Always measured
	 * with the full-size buttons, so the result does not depend on the previous one.
	 */
	function fitCard() {
		const card = root.querySelector('.card');
		if (!card) {
			return;
		}
		card.classList.remove('compact');
		const info = card.querySelector('.info');
		let compact = false;
		if (info && card.querySelector('.actions-inline')) {
			compact = info.clientWidth < wantedInfoWidth(card.querySelector('.name'));
			card.classList.toggle('compact', compact);
		}
		// The page too (the commit rows are outside the card): the compact view drops the line counts.
		document.body.classList.toggle('compact', compact);
	}

	let fitFrame = 0;
	new ResizeObserver(() => {
		cancelAnimationFrame(fitFrame);
		fitFrame = requestAnimationFrame(() => {
			fitCard();
			replaceMenu();
		});
	}).observe(document.body);

	let agentTimes = [];

	function ago(ms) {
		const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
		if (s < 45) { return 'just now'; }
		const m = Math.round(s / 60);
		if (m < 60) { return m + 'm ago'; }
		const hrs = Math.round(m / 60);
		if (hrs < 24) { return hrs + 'h ago'; }
		return Math.round(hrs / 24) + 'd ago';
	}

	/** A finished chat keeps its status circle for this long; older chats get none (the slot stays empty). */
	const FRESH_MS = 30 * 60 * 1000;

	/** The circle: pulsing while the chat is running, solid green / red for a chat that just finished. */
	function dotClass(run) {
		if (run.status === 'running') {
			return 'agent-dot agent-dot-running';
		}
		if (Date.now() - run.updatedAt > FRESH_MS) {
			return 'agent-dot';
		}
		if (run.status === 'success') {
			return 'agent-dot agent-dot-done';
		}
		return run.status === 'error' ? 'agent-dot agent-dot-error' : 'agent-dot';
	}

	function dotLabel(run) {
		const cls = dotClass(run);
		return cls.includes('running') ? 'Running'
			: cls.includes('done') ? 'Finished'
			: cls.includes('error') ? 'Finished with an error'
			: '';
	}

	function updateAgentTime() {
		for (const { el, dot, run } of agentTimes) {
			el.textContent = run.status === 'running' ? 'running' : ago(run.updatedAt);
			if (!dot) {
				continue; // a commit row has no status circle
			}
			dot.className = dotClass(run);
			const label = dotLabel(run);
			if (label) {
				dot.title = label;
			} else {
				dot.removeAttribute('title');
			}
		}
	}

	setInterval(updateAgentTime, 30000);

	// Dropping an image on the card makes it the repo logo. The workbench only lets a drag from the Explorer into a
	// webview while Shift is held. Only the dropped paths go to the extension, which checks them.
	const DROP_TYPES = ['application/vnd.code.uri-list', 'text/uri-list', 'resourceurls', 'text/plain'];
	let dropTimer = 0;

	function canDrop(dataTransfer) {
		const types = Array.from((dataTransfer && dataTransfer.types) || [], t => String(t).toLowerCase());
		return types.includes('files') || DROP_TYPES.some(t => types.includes(t));
	}

	function droppedItems(dataTransfer) {
		const items = [];
		for (const type of DROP_TYPES) {
			let text = '';
			try {
				text = dataTransfer.getData(type) || '';
			} catch {
				text = '';
			}
			if (!text) {
				continue;
			}
			if (type === 'resourceurls') {
				try {
					const list = JSON.parse(text);
					if (Array.isArray(list)) {
						items.push(...list.filter(item => typeof item === 'string'));
					}
				} catch {
					// not a list: ignore it
				}
				continue;
			}
			items.push(...text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')));
		}
		return items.slice(0, 50);
	}

	/** The drop highlight goes away shortly after the last dragover (dragleave is unreliable across nested elements). */
	function showDropTarget() {
		document.body.classList.add('logo-drop');
		clearTimeout(dropTimer);
		dropTimer = setTimeout(() => document.body.classList.remove('logo-drop'), 150);
	}

	window.addEventListener('dragover', event => {
		if (!canDrop(event.dataTransfer)) {
			return;
		}
		event.preventDefault();
		event.dataTransfer.dropEffect = 'copy';
		showDropTarget();
	});
	window.addEventListener('drop', event => {
		if (!canDrop(event.dataTransfer)) {
			return;
		}
		event.preventDefault();
		clearTimeout(dropTimer);
		document.body.classList.remove('logo-drop');
		vscode.postMessage({ type: 'dropLogo', items: droppedItems(event.dataTransfer) });
	});

	window.addEventListener('message', event => {
		const message = event.data;
		if (message && message.type === 'state') {
			render(message.state);
		}
	});

	/** The last known card: the one in the HTML, or the one this page saved if that is newer. */
	function initialState() {
		let fromHtml = null;
		try {
			fromHtml = root.dataset.state ? JSON.parse(root.dataset.state) : null;
		} catch {
			fromHtml = null;
		}
		const saved = vscode.getState();
		if (saved && typeof saved === 'object' && (!fromHtml || (saved.at || 0) > (fromHtml.at || 0))) {
			return saved;
		}
		return fromHtml;
	}

	const initial = initialState();
	if (initial) {
		render(initial);
	}
	vscode.postMessage({ type: 'ready' });
})();
