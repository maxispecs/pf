import { normalizeIcon } from './icon.ts';
import { LogoAlign, LogoFit, normalizeLogoAlign, normalizeLogoFit } from './logo.ts';
import { type LineStats, parseLineStats } from './gitChanges.ts';
import { MainPackage, NO_VERSIONS, VersionsState, parseVersionsState } from './versions.ts';

/** workspaceState key of the last Repo Identity card the extension drew in this workspace. */
export const CARD_SNAPSHOT_KEY = 'bgTone.cardSnapshot';

export interface CardLogo {
	/** The logo's URI as a string; each webview turns it into its own resource URL. */
	uri: string;
	mtime: number;
	/** How the image is sized and where it sits in its box (`bgTone.logoFit` / `logoAlign`). */
	fit: LogoFit;
	align: LogoAlign;
}

export interface CardAgent {
	/** The chat id (Cursor's composer id) a click opens. A snapshot cached before this existed has none: the row is not clickable until the first refresh. */
	id?: string;
	title: string;
	status: string;
	updatedAt: number;
}

export interface CardCommit {
	hash: string;
	title: string;
	updatedAt: number;
	/** True when a remote has it (purple, like the graph's remote lane), false when local only (blue); absent when unknown. */
	pushed?: boolean;
	/** Lines added and removed by the commit (`git log --numstat`); absent when unknown or for a merge commit. */
	lines?: LineStats;
}

export interface CardActionItem {
	id: string;
	label: string;
	icon: string;
	/** Color family (`actionKind`); a snapshot cached by an older version has none. */
	kind?: string;
}

export interface CardActionButton extends CardActionItem {
	/** Present when this button opens a menu. A snapshot from before menus existed has none. */
	items?: CardActionItem[];
}

export interface CardActions {
	buttons: CardActionButton[];
	canEdit: boolean;
	hint: string;
}

/** What the card shows, independent of any one webview. */
export interface CardSnapshot {
	name: string;
	/** The repo's stack version (`versions.json`), shown small beside the name; empty when the repo has none. */
	version: string;
	/** A click on a version may bump it. False in an untrusted workspace, and on a card saved before version links. */
	canBump: boolean;
	/**
	 * The main packages (`versions.json`, the `main` feature level), possibly none. With any, the card leads with
	 * their versions and shows the stack version (`version`) in a badge beside them.
	 */
	mains: MainPackage[];
	/** Files with uncommitted changes (`git status`), shown beside the version; null when unknown (no git, no repo). */
	changes: number | null;
	/** Lines added and removed across those files (tracked changes against HEAD, plus the lines of new files); null when unknown. */
	changeLines: LineStats | null;
	color: string;
	logo: CardLogo | null;
	/** The codicon drawn in the logo's place while there is no logo image (`bgTone.icon`); '' = the name's first letter. */
	icon: string;
	agents: CardAgent[];
	/** The last commits (`git log`); only the Source Control card draws them, the Explorer card draws `agents`. */
	commits: CardCommit[];
	actions: CardActions;
	/** The versions list; only the Source Control card draws it, and only when `bgTone.versions` is `card`. */
	versions: VersionsState;
}

/** The parts known right now; `undefined` means "not loaded yet", so the cached value stands in. */
export interface FreshCard {
	name: string;
	version: string;
	/** Known with the version (workspace trust). Left out only by a caller that has not decided; that reads as false. */
	canBump?: boolean;
	mains: MainPackage[];
	changes: number | null | undefined;
	/** Loaded together with `changes`; left out where the count is. */
	changeLines?: LineStats | null;
	color: string;
	logo: CardLogo | null | undefined;
	/** Read from the repo config, so always known. */
	icon: string;
	agents: CardAgent[] | undefined;
	commits: CardCommit[] | undefined;
	actions: CardActions | undefined;
	versions: VersionsState | undefined;
}

export const NO_ACTIONS: CardActions = { buttons: [], canEdit: false, hint: '' };

export function composeSnapshot(fresh: FreshCard, cached: CardSnapshot | undefined): CardSnapshot {
	return {
		name: fresh.name,
		version: fresh.version,
		canBump: fresh.canBump === true,
		mains: fresh.mains,
		changes: fresh.changes !== undefined ? fresh.changes : cached?.changes ?? null,
		changeLines: fresh.changes !== undefined ? fresh.changeLines ?? null : cached?.changeLines ?? null,
		color: fresh.color,
		logo: fresh.logo !== undefined ? fresh.logo : cached?.logo ?? null,
		icon: fresh.icon,
		agents: fresh.agents ?? cached?.agents ?? [],
		commits: fresh.commits ?? cached?.commits ?? [],
		actions: fresh.actions ?? cached?.actions ?? NO_ACTIONS,
		versions: fresh.versions ?? cached?.versions ?? NO_VERSIONS,
	};
}

/** A package path a click may send. Control characters are refused; the bump still checks the path against the file. */
function parseMainTarget(value: unknown): string | undefined {
	if (typeof value !== 'string' || value.length === 0 || value.length > 300 || /[\u0000-\u001f]/.test(value)) {
		return undefined;
	}
	return value;
}

/** The well-formed entries of a list of main packages (a label and a version, both text). */
function parseMains(raw: unknown[]): MainPackage[] {
	const out: MainPackage[] = [];
	for (const item of raw) {
		const m = item as Partial<MainPackage> | null;
		if (m && typeof m.label === 'string' && m.label && typeof m.version === 'string' && m.version) {
			const target = parseMainTarget(m.target);
			out.push({ label: m.label, version: m.version, ...(target ? { target } : {}) });
		}
	}
	return out;
}

/** Accepts only a well-formed snapshot (workspaceState may hold one written by an older version). */
export function parseSnapshot(raw: unknown): CardSnapshot | undefined {
	if (!raw || typeof raw !== 'object') {
		return undefined;
	}
	const s = raw as Partial<CardSnapshot>;
	if (typeof s.name !== 'string' || typeof s.color !== 'string' || !Array.isArray(s.agents) || !s.actions || !Array.isArray(s.actions.buttons)) {
		return undefined;
	}
	// A snapshot from before fit and align existed has neither: it gets the defaults.
	const logo =
		s.logo && typeof s.logo.uri === 'string' && typeof s.logo.mtime === 'number'
			? { uri: s.logo.uri, mtime: s.logo.mtime, fit: normalizeLogoFit(s.logo.fit), align: normalizeLogoAlign(s.logo.align) }
			: null;
	const version = typeof s.version === 'string' ? s.version : '';
	const canBump = s.canBump === true;
	const changes = typeof s.changes === 'number' && Number.isInteger(s.changes) && s.changes >= 0 ? s.changes : null;
	const commits = Array.isArray(s.commits) ? s.commits : [];
	// A snapshot from before the main packages existed has none; one from before there could be several has `main`.
	const old = s as { main?: unknown; mains?: unknown };
	const mains = parseMains(Array.isArray(old.mains) ? old.mains : old.main ? [old.main] : []);
	const changeLines = parseLineStats(s.changeLines);
	// A snapshot from before the icon existed has none.
	const icon = normalizeIcon(s.icon);
	return {
		name: s.name,
		version,
		canBump,
		mains,
		changes,
		changeLines,
		color: s.color,
		logo,
		icon,
		agents: s.agents,
		commits,
		actions: { ...s.actions, buttons: parseActionButtons(s.actions.buttons) },
		versions: parseVersionsState(s.versions),
	};
}

/** One button of a cached card. A bad entry is dropped, and so is a menu whose children are all unusable. */
function parseActionButton(raw: unknown): CardActionButton | undefined {
	if (!raw || typeof raw !== 'object') {
		return undefined;
	}
	const b = raw as Partial<CardActionButton>;
	if (typeof b.id !== 'string' || !b.id || typeof b.label !== 'string' || typeof b.icon !== 'string') {
		return undefined;
	}
	const button: CardActionButton = { id: b.id, label: b.label, icon: b.icon, ...(typeof b.kind === 'string' ? { kind: b.kind } : {}) };
	if (!Array.isArray(b.items)) {
		return button;
	}
	const items: CardActionItem[] = [];
	for (const child of b.items) {
		if (!child || typeof child !== 'object') {
			continue;
		}
		const c = child as Partial<CardActionItem>;
		if (typeof c.id !== 'string' || !c.id || typeof c.label !== 'string' || typeof c.icon !== 'string') {
			continue;
		}
		items.push({ id: c.id, label: c.label, icon: c.icon, ...(typeof c.kind === 'string' ? { kind: c.kind } : {}) });
	}
	if (!items.length) {
		return undefined;
	}
	button.items = items;
	return button;
}

function parseActionButtons(raw: unknown): CardActionButton[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	return raw.flatMap(item => {
		const button = parseActionButton(item);
		return button ? [button] : [];
	});
}

/** Escapes a value for a double-quoted HTML attribute. */
export function escapeAttribute(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface Memento {
	get(key: string): unknown;
	update(key: string, value: unknown): Thenable<void>;
}

/** The last snapshot, in memory and in workspaceState, shared by every copy of the card. */
export class CardCache {
	private current: CardSnapshot | undefined;
	private json = '';

	constructor(private readonly memento: Memento) {
		this.current = parseSnapshot(memento.get(CARD_SNAPSHOT_KEY));
		this.json = this.current ? JSON.stringify(this.current) : '';
	}

	get snapshot(): CardSnapshot | undefined {
		return this.current;
	}

	set(snapshot: CardSnapshot): void {
		const json = JSON.stringify(snapshot);
		if (json === this.json) {
			return;
		}
		this.current = snapshot;
		this.json = json;
		void this.memento.update(CARD_SNAPSHOT_KEY, snapshot);
	}
}
