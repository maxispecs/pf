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
	/** Codicon name. */
	icon: string;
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
}

/** The pf that printed the list: its version and the stack version it was built from (null: no stamp, an older pf). */
export interface PfInfo {
	version: string;
	stack: string | null;
}

export type ParsedActions =
	| { ok: true; repo: string | null; pf: PfInfo | null; menus: RepoMenu[]; actions: RepoAction[] }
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
	const menu = typeof raw.menu === 'string' && MENU_ID.test(raw.menu) ? raw.menu : undefined;
	return {
		id,
		...(group ? { group } : {}),
		...(menu ? { menu } : {}),
		label: cleanText(raw.label) ?? id,
		icon,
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
		menus.push({
			id: item.id,
			label: cleanText(item.label) ?? item.id,
			icon: typeof item.icon === 'string' && ICON_NAME.test(item.icon) ? item.icon : DEFAULT_MENU_ICON,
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
	return { ok: true, repo: typeof doc.repo === 'string' ? doc.repo : null, pf: parsePfInfo(doc.pf), menus: parseMenus(doc.menus), actions };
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
 * stays inside the menu, so the icon does not change shape as `when` hides the others.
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
