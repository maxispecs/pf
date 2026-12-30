/**
 * Repo actions for the identity card's buttons: what `pf actions --json` prints, validated, and the
 * terminal command line that runs one. Pure (no VS Code); `actionsService.ts` runs pf and the terminal.
 */

/** The `pf actions --json` shape this extension understands (`schema` in the document). */
export const SUPPORTED_SCHEMA = 1;
/** Codicon used when pf sends a name that is not one. */
export const FALLBACK_ICON = 'terminal';

export interface RepoAction {
	/** Stable id (`dev`, `deploy:staging`, a custom command's name). */
	id: string;
	/** Tooltip text. */
	label: string;
	/** pf's own label, set while the repo renames the action. */
	defaultLabel?: string;
	/** Codicon name. */
	icon: string;
	/** pf's own icon, set while the repo overrides it. */
	defaultIcon?: string;
	featured: boolean;
	/** Conditions that must all hold for the button to show (`changes`, `unpushed`, `pfBehind`); empty: always. */
	when: string[];
	/** The pf arguments that run it. */
	argv: string[];
	/** Heading the settings page lists it under (the repo's name for its own actions, `Develop` / `Agent` / `Tools` for pf's). */
	group?: string;
	/** Parent icon this action sits under. Absent: its own button. */
	menu?: string;
}

/** One parent icon from `pf actions --json` (`menus`). */
export interface RepoMenu {
	id: string;
	label: string;
	icon: string;
	/** Child action ids, in menu order. Absent: the order of the action list. */
	items?: string[];
	/** When exactly one child is visible, the card draws that action instead of this parent. */
	promoteSingle?: boolean;
}

/** A group `pf actions suggest` offers. The settings page shows it until it is applied. */
export interface ActionSuggestion {
	id: string;
	label: string;
	icon: string;
	summary: string;
	actions: string[];
	promoteSingle: boolean;
}

/** The pf that printed the list: its version and the stack version it was built from (null: no stamp, an older pf). */
export interface PfInfo {
	version: string;
	stack: string | null;
}

/** Writes a newer pf has: `place` (`actions move --before/--last`), `edit` (`actions edit`, menu resets). */
export type PfFeature = 'place' | 'edit';

export type ParsedActions =
	| { ok: true; repo: string | null; pf: PfInfo | null; menus: RepoMenu[]; actions: RepoAction[]; order: string[]; suggestions: ActionSuggestion[]; supports: PfFeature[] }
	| { ok: false; reason: string };

/** What a `when` condition is checked against. `null` / `undefined` means "could not be read". */
export interface ActionFacts {
	/** Files with uncommitted changes. */
	changes: number | null;
	/** Local commits no remote has. */
	unpushed: number | null;
	/** The repo's stack version (`versions.json`); empty when it has none. */
	repoStack: string;
	/** The pf's build stack: a version, null for a pf without a stamp, undefined when no pf answered. */
	pfStack: string | null | undefined;
}

/** `major.minor[.patch]` as numbers, or undefined when it is not one. */
function stackParts(v: string): number[] | undefined {
	return /^\d+(\.\d+){0,2}$/.test(v) ? v.split('.').map(Number) : undefined;
}

/** Negative, zero or positive like a sort comparator; undefined when either side is not a version. */
export function compareStack(a: string, b: string): number | undefined {
	const x = stackParts(a);
	const y = stackParts(b);
	if (!x || !y) {
		return undefined;
	}
	for (let i = 0; i < 3; i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d !== 0) {
			return d;
		}
	}
	return 0;
}

/**
 * Whether one condition holds. A fact that could not be read, or a condition this version does not know,
 * counts as holding: a button is never hidden on a guess. A pf with no stack stamp is older than the stamp, so it is behind.
 */
export function conditionHolds(condition: string, facts: ActionFacts): boolean {
	switch (condition) {
		case 'changes':
			return facts.changes === null || facts.changes > 0;
		case 'unpushed':
			return facts.unpushed === null || facts.unpushed > 0;
		case 'pfBehind': {
			if (facts.pfStack === undefined || facts.repoStack === '') {
				return true; // no pf answered, or the repo has no stack version: nothing to compare
			}
			if (facts.pfStack === null) {
				return true; // a pf with no stamp predates it, so it is behind
			}
			const c = compareStack(facts.pfStack, facts.repoStack);
			return c === undefined || c < 0;
		}
		default:
			return true;
	}
}

/** True when every condition holds (no conditions: always). */
export function evaluateWhen(when: readonly string[], facts: ActionFacts): boolean {
	return when.every(c => conditionHolds(c, facts));
}

const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A menu id: a letter, then lowercase letters, digits and dashes. The same rule as pf's `SHORT_NAME`. */
const MENU_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** True when `value` is a menu id pf will accept. */
export function isMenuId(value: string): boolean {
	return MENU_ID.test(value);
}

/** An action id or a menu id, as `buttonOrder` and a menu's `items` store them. */
const SLOT_ID = /^[a-z][a-z0-9]*(?:[-:][a-z0-9]+)*$/;

function slotId(value: unknown): string | undefined {
	return typeof value === 'string' && value.length <= 120 && SLOT_ID.test(value) ? value : undefined;
}
/** Icon a parent uses when pf named none, and when an action names a menu pf did not define. */
export const DEFAULT_MENU_ICON = 'list-tree';
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_TEXT = 120;
const MAX_ARGS = 8;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function cleanText(v: unknown): string | undefined {
	if (typeof v !== 'string' || CONTROL.test(v)) {
		return undefined;
	}
	const text = v.trim();
	return text === '' ? undefined : text.slice(0, MAX_TEXT);
}

/** One action out of the JSON, or undefined when it is unusable (a bad one never hides the others). */
export function parseAction(raw: unknown): RepoAction | undefined {
	if (!isObject(raw)) {
		return undefined;
	}
	const id = cleanText(raw.id);
	const argv = raw.argv;
	if (!id || !Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGS) {
		return undefined;
	}
	const args = argv.map(cleanText);
	if (args.some(a => a === undefined)) {
		return undefined;
	}
	const icon = typeof raw.icon === 'string' && ICON_NAME.test(raw.icon) ? raw.icon : FALLBACK_ICON;
	const group = cleanText(raw.group);
	const defaultLabel = cleanText(raw.defaultLabel);
	const defaultIcon = typeof raw.defaultIcon === 'string' && ICON_NAME.test(raw.defaultIcon) ? raw.defaultIcon : undefined;
	const menu = typeof raw.menu === 'string' && MENU_ID.test(raw.menu) ? raw.menu : undefined;
	return {
		id,
		...(group ? { group } : {}),
		...(menu ? { menu } : {}),
		label: cleanText(raw.label) ?? id,
		...(defaultLabel ? { defaultLabel } : {}),
		icon,
		...(defaultIcon ? { defaultIcon } : {}),
		featured: raw.featured === true,
		when: Array.isArray(raw.when) ? raw.when.map(cleanText).filter((c): c is string => c !== undefined) : [],
		argv: args as string[],
	};
}

/** The `menus` array of the document. A bad entry is dropped; a missing array is none (an older pf). */
export function parseMenus(raw: unknown): RepoMenu[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const seen = new Set<string>();
	const menus: RepoMenu[] = [];
	for (const item of raw) {
		if (!isObject(item) || typeof item.id !== 'string' || !MENU_ID.test(item.id) || seen.has(item.id)) {
			continue;
		}
		seen.add(item.id);
		const itemIds = Array.isArray(item.items) ? item.items.map(slotId).filter((id): id is string => id !== undefined) : [];
		const items = itemIds.filter((id, index) => itemIds.indexOf(id) === index);
		menus.push({
			id: item.id,
			label: cleanText(item.label) ?? item.id,
			icon: typeof item.icon === 'string' && ICON_NAME.test(item.icon) ? item.icon : DEFAULT_MENU_ICON,
			...(items?.length ? { items } : {}),
			...(item.promoteSingle === true ? { promoteSingle: true } : {}),
		});
	}
	return menus;
}

/** Parses the stdout of `pf actions [--all] --json`. */
export function parseActions(stdout: string): ParsedActions {
	// pf prints one JSON line on stdout; tolerate anything a wrapper script prints before it.
	const start = stdout.indexOf('{');
	if (start === -1) {
		return { ok: false, reason: 'pf printed no JSON (is pf up to date?)' };
	}
	let doc: unknown;
	try {
		doc = JSON.parse(stdout.slice(start).trim());
	} catch {
		return { ok: false, reason: 'pf printed JSON the extension cannot read' };
	}
	if (!isObject(doc) || !Array.isArray(doc.actions)) {
		return { ok: false, reason: 'pf printed an unexpected document' };
	}
	if (doc.schema !== SUPPORTED_SCHEMA) {
		return { ok: false, reason: `pf actions schema ${String(doc.schema)} is not supported (update the pulpfixer extension and pf)` };
	}
	const seen = new Set<string>();
	const actions: RepoAction[] = [];
	for (const raw of doc.actions) {
		const action = parseAction(raw);
		if (action && !seen.has(action.id)) {
			seen.add(action.id);
			actions.push(action);
		}
	}
	return {
		ok: true,
		repo: typeof doc.repo === 'string' ? doc.repo : null,
		pf: parsePfInfo(doc.pf),
		menus: parseMenus(doc.menus),
		actions,
		order: parseOrder(doc.order),
		suggestions: parseSuggestions(doc.suggestions),
		supports: (['place', 'edit'] as const).filter(f => Array.isArray(doc.supports) && doc.supports.includes(f)),
	};
}

/** The prefix pf gives the top-level slot of an action that shares its id with a parent (`action:ui`). */
export const ACTION_SLOT = 'action:';

/** True for a name `pf actions edit --label` stores: one line of plain text, at most 120 characters. */
export function isActionLabel(value: string): boolean {
	const text = value.trim();
	return text !== '' && text.length <= MAX_TEXT && !CONTROL.test(text);
}

/** The stored top-level order. A bad entry is dropped; a missing array is none (an older pf). */
function parseOrder(raw: unknown): string[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const seen = new Set<string>();
	const order: string[] = [];
	for (const item of raw) {
		const id = slotId(item);
		if (!id || seen.has(id)) {
			continue;
		}
		seen.add(id);
		order.push(id);
	}
	return order;
}

/** Groups pf suggests. A bad entry is dropped; a missing array is none. */
function parseSuggestions(raw: unknown): ActionSuggestion[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const suggestions: ActionSuggestion[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!isObject(item) || !isMenuId(typeof item.id === 'string' ? item.id : '') || seen.has(item.id as string)) {
			continue;
		}
		const actions = Array.isArray(item.actions) ? item.actions.map(slotId).filter((id): id is string => id !== undefined) : [];
		if (!actions.length) {
			continue;
		}
		seen.add(item.id as string);
		suggestions.push({
			id: item.id as string,
			label: cleanText(item.label) ?? (item.id as string),
			icon: typeof item.icon === 'string' && ICON_NAME.test(item.icon) ? item.icon : DEFAULT_MENU_ICON,
			summary: cleanText(item.summary) ?? '',
			actions,
			promoteSingle: item.promoteSingle === true,
		});
	}
	return suggestions;
}

/** The `pf` block of the document; null when an older pf did not print one. A missing stack stays null (no stamp). */
export function parsePfInfo(raw: unknown): PfInfo | null {
	if (!isObject(raw)) {
		return null;
	}
	const version = cleanText(raw.version) ?? '';
	const stack = typeof raw.stack === 'string' && stackParts(raw.stack.trim()) ? raw.stack.trim() : null;
	return { version, stack };
}

/** Quotes one argument for the shell a terminal opens (`win32`: PowerShell and cmd both honor double quotes). */
export function quoteArg(arg: string, platform: string = process.platform): string {
	// A backslash is a path separator on Windows but an escape character in POSIX shells.
	const plain = platform === 'win32' ? /^[A-Za-z0-9_@%+=:,./\\-]+$/ : /^[A-Za-z0-9_@%+=:,./-]+$/;
	if (plain.test(arg)) {
		return arg;
	}
	if (platform === 'win32') {
		return `"${arg.replace(/"/g, '""')}"`;
	}
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The command line typed into a terminal to run an action: `<pf> deploy staging`. */
export function commandLine(pf: string, argv: string[], platform: string = process.platform): string {
	return [pf, ...argv].map(a => quoteArg(a, platform)).join(' ');
}

/**
 * Actions whose button click must not stop at a prompt: a click is the confirmation, so the button passes the
 * flag that skips pf's own question. (`pf repo commit` shows the files and message, then continues; `pf cycle`
 * skips both its confirmation and the commit message prompt, using the suggested message.) The menu
 * and the plain command keep asking.
 */
const BUTTON_FLAGS: Readonly<Record<string, string>> = { 'repo:commit': '--yes', cycle: '--yes' };

/**
 * The color family of a button. A closed list: the webview turns it into a class name (`kind-<kind>`),
 * so only these values ever reach the class attribute.
 */
export const ACTION_KINDS = ['run', 'build', 'check', 'commit', 'push', 'deploy', 'production', 'publish', 'docs', 'agent', 'update', 'other'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

const KIND_BY_ID: Readonly<Record<string, ActionKind>> = {
	dev: 'run',
	start: 'run',
	run: 'run',
	serve: 'run',
	build: 'build',
	install: 'build',
	test: 'check',
	lint: 'check',
	doctor: 'check',
	'repo:commit': 'commit',
	'git:push': 'push',
	deploy: 'deploy',
	'deploy:staging': 'deploy',
	'deploy:production': 'production',
	doc: 'docs',
	docs: 'docs',
	agent: 'agent',
	troubleshoot: 'agent',
	cycle: 'update',
	update: 'update',
};

/** Which color family an action belongs to, from its id (`dev` run, `repo:commit` commit, `publish:*` publish, ...). */
export function actionKind(id: string): ActionKind {
	// Own keys only: an id like `constructor` must not find something on Object.prototype.
	const own = (key: string): ActionKind | undefined => (Object.hasOwn(KIND_BY_ID, key) ? KIND_BY_ID[key] : undefined);
	const exact = own(id);
	if (exact) {
		return exact;
	}
	const head = id.split(':')[0] ?? '';
	if (head === 'publish') {
		return 'publish';
	}
	if (head === 'deploy') {
		return id.endsWith(':production') || id.endsWith(':prod') ? 'production' : 'deploy';
	}
	return own(head) ?? 'other';
}

/** One icon on the card: a leaf action, or a parent whose `items` are the actions that share its menu. */
export interface ActionButton {
	id: string;
	label: string;
	icon: string;
	kind: ActionKind;
	/** Set on a parent. A leaf has none, so an older card snapshot still reads as a button that runs. */
	items?: ActionButton[];
}

/**
 * Featured actions that pass `when`, in pf's order, collapsed by menu. An action with no menu stays a button.
 * The first action of a menu becomes one parent in that slot; later siblings are its items and are not also
 * buttons. A menu pf did not define uses the id as the label and `list-tree` as the icon. One remaining child
 * stays inside the menu, unless the menu sets `promoteSingle`: then that child is the button.
 */
export function groupActionButtons(actions: readonly RepoAction[], menus: readonly RepoMenu[]): ActionButton[] {
	const defined = new Map(menus.map(m => [m.id, m]));
	const children = new Map<string, RepoAction[]>();
	for (const action of actions) {
		if (!action.menu) {
			continue;
		}
		const list = children.get(action.menu);
		if (list) {
			list.push(action);
		} else {
			children.set(action.menu, [action]);
		}
	}
	const emitted = new Set<string>();
	const out: ActionButton[] = [];
	const asButton = (action: RepoAction): ActionButton => ({ id: action.id, label: action.label, icon: action.icon, kind: actionKind(action.id) });
	for (const action of actions) {
		if (!action.menu) {
			out.push(asButton(action));
			continue;
		}
		if (emitted.has(action.menu)) {
			continue;
		}
		emitted.add(action.menu);
		const items = children.get(action.menu) ?? [];
		if (!items.length) {
			continue;
		}
		const menu = defined.get(action.menu);
		if (menu?.promoteSingle && items.length === 1) {
			out.push(asButton(items[0]!));
			continue;
		}
		const icon = menu && ICON_NAME.test(menu.icon) ? menu.icon : DEFAULT_MENU_ICON;
		out.push({
			id: action.menu,
			label: menu?.label || action.menu,
			icon,
			kind: items[0] ? actionKind(items[0].id) : 'other',
			items: items.map(asButton),
		});
	}
	return out;
}

/** One row of the Actions tab: a parent, a top-level action, or an action under a parent. */
export interface LayoutButton {
	kind: 'action' | 'menu';
	id: string;
	/** The top-level slot `pf actions move` takes (the id, or `action:<id>` beside a parent of that name). '' inside a parent. */
	slot: string;
	/** The parent an action row sits in; ''  at the top level. */
	menu: string;
	label: string;
	/** pf's own label while the repo renames the action, else ''. */
	defaultLabel: string;
	icon: string;
	/** pf's own icon while the repo overrides it, else ''. */
	defaultIcon: string;
	/** 0 on the card's row, 1 for an action inside a parent. */
	depth: 0 | 1;
	featured: boolean;
	command: string;
	when: string[];
	group: string;
	promoteSingle: boolean;
	canUp: boolean;
	canDown: boolean;
	/** Actions in a parent. 0 for an action row. */
	count: number;
}

/**
 * The Actions tab's two lists. Buttons are the card's order: parents (including an empty one) and the featured
 * actions that are not in a parent, with every member of a parent indented under it. Available is the unticked
 * actions that have no parent. `order` is pf's `buttonOrder`; empty means derive it from the action list.
 */
export function buttonLayout(actions: readonly RepoAction[], menus: readonly RepoMenu[], order: readonly string[]): { buttons: LayoutButton[]; available: RepoAction[] } {
	const menuById = new Map(menus.map(menu => [menu.id, menu]));
	const menuNames = new Set(menus.map(menu => menu.id));
	for (const action of actions) {
		if (action.menu) {
			menuNames.add(action.menu);
		}
	}
	const actionById = new Map(actions.map(action => [action.id, action]));
	const slotOf = (action: RepoAction) => (menuNames.has(action.id) ? ACTION_SLOT + action.id : action.id);
	const topAction = (slot: string) => {
		const id = slot.startsWith(ACTION_SLOT) && menuNames.has(slot.slice(ACTION_SLOT.length)) ? slot.slice(ACTION_SLOT.length) : menuNames.has(slot) ? '' : slot;
		return actionById.get(id);
	};
	const slots: string[] = [];
	const seen = new Set<string>();
	const add = (slot: string) => {
		if (!seen.has(slot) && (menuNames.has(slot) || topAction(slot))) {
			seen.add(slot);
			slots.push(slot);
		}
	};
	for (const id of order) {
		add(id);
	}
	if (!order.length) {
		for (const action of actions) {
			add(action.menu ?? slotOf(action));
		}
	} else {
		for (const action of actions) {
			if (!action.menu) {
				add(slotOf(action));
			}
		}
	}
	for (const id of menuNames) {
		add(id);
	}
	const top: { kind: 'action' | 'menu'; slot: string }[] = [];
	for (const slot of slots) {
		if (menuNames.has(slot)) {
			top.push({ kind: 'menu', slot });
			continue;
		}
		const action = topAction(slot);
		if (action?.featured && !action.menu) {
			top.push({ kind: 'action', slot });
		}
	}
	const buttons: LayoutButton[] = [];
	top.forEach(({ kind, slot }, index) => {
		const canUp = index > 0;
		const canDown = index < top.length - 1;
		if (kind === 'action') {
			buttons.push(layoutAction(topAction(slot)!, slot, canUp, canDown));
			return;
		}
		const menu = menuById.get(slot);
		const children = childrenOf(actions, slot, menu?.items);
		buttons.push({
			kind: 'menu',
			id: slot,
			slot,
			menu: '',
			label: menu?.label || slot,
			defaultLabel: '',
			icon: menu?.icon || DEFAULT_MENU_ICON,
			defaultIcon: '',
			depth: 0,
			featured: false,
			command: '',
			when: [],
			group: '',
			promoteSingle: menu?.promoteSingle === true,
			canUp,
			canDown,
			count: children.length,
		});
		children.forEach((child, childIndex) => {
			buttons.push(layoutAction(child, '', childIndex > 0, childIndex < children.length - 1));
		});
	});
	return { buttons, available: actions.filter(action => !action.featured && !action.menu) };
}

function childrenOf(actions: readonly RepoAction[], menuId: string, items: readonly string[] | undefined): RepoAction[] {
	const members = actions.filter(action => action.menu === menuId);
	if (!items?.length) {
		return members;
	}
	const byId = new Map(members.map(action => [action.id, action]));
	const out: RepoAction[] = [];
	const seen = new Set<string>();
	for (const id of items) {
		const action = byId.get(id);
		if (action && !seen.has(id)) {
			seen.add(id);
			out.push(action);
		}
	}
	for (const action of members) {
		if (!seen.has(action.id)) {
			out.push(action);
		}
	}
	return out;
}

/** A top-level row has a `slot`; a row inside a parent has none. */
function layoutAction(action: RepoAction, slot: string, canUp: boolean, canDown: boolean): LayoutButton {
	return {
		kind: 'action',
		id: action.id,
		slot,
		menu: slot ? '' : action.menu ?? '',
		label: action.label,
		defaultLabel: action.defaultLabel ?? '',
		icon: action.icon,
		defaultIcon: action.defaultIcon ?? '',
		depth: slot ? 0 : 1,
		featured: action.featured,
		command: `pf ${action.argv.join(' ')}`,
		when: action.when,
		group: action.group ?? '',
		promoteSingle: false,
		canUp,
		canDown,
		count: 0,
	};
}

/** The pf arguments a button click runs: the action's argv plus its non-interactive flag, once. */
export function buttonArgv(action: Pick<RepoAction, 'id' | 'argv'>): string[] {
	const flag = BUTTON_FLAGS[action.id];
	return flag && !action.argv.includes(flag) ? [...action.argv, flag] : action.argv;
}

/**
 * `current` PATH with the `extra` directories appended when missing. A GUI-launched editor has a short
 * PATH without node, and pf is a `#!/usr/bin/env node` script, so it needs the usual install places.
 */
export function mergePath(current: string | undefined, extra: readonly string[], sep: string = process.platform === 'win32' ? ';' : ':'): string {
	const parts = (current ?? '').split(sep).filter(p => p !== '');
	for (const dir of extra) {
		if (dir !== '' && !parts.includes(dir)) {
			parts.push(dir);
		}
	}
	return parts.join(sep);
}

/** True when pf itself started but its `node` (or another interpreter) was not on PATH (exit 127, `env: node: No such file`). */
export function isMissingInterpreter(code: unknown, stderr: string): boolean {
	return code === 127 && /no such file or directory|not found/i.test(stderr);
}

/** Where the action list stands (`ActionsService.status` has this shape). */
export type ActionsStatusInfo =
	| { type: 'ready' | 'loading' | 'no-pf' | 'old-pf' }
	| { type: 'unavailable' | 'error'; reason: string };

/** The sentence the settings page shows when the list cannot be used (empty while it can). */
export function statusNotice(status: ActionsStatusInfo): string {
	switch (status.type) {
		case 'no-pf':
			return 'pf was not found. Install pf (or set bgTone.pfPath) to choose repo action buttons.';
		case 'old-pf':
			return 'This pf has no actions command yet. Run pf update, then refresh.';
		case 'unavailable':
			return `Repo actions are not available here (${status.reason}).`;
		case 'error':
			return `Could not read the repo actions: ${status.reason}`;
		default:
			return '';
	}
}

/** What the "edit featured" picker changed: ids to feature and ids to unfeature. */
export function diffFeatured(all: readonly RepoAction[], selectedIds: string[]): { feature: string[]; unfeature: string[] } {
	const selected = new Set(selectedIds);
	return {
		feature: all.filter(a => selected.has(a.id) && !a.featured).map(a => a.id),
		unfeature: all.filter(a => !selected.has(a.id) && a.featured).map(a => a.id),
	};
}
