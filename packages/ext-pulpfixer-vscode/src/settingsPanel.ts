import * as vscode from 'vscode';
import { ALL_SURFACES, colorFromName, defaultBaseFor } from './color.ts';
import { themeKindName } from './apply.ts';
import { mergePalette, normalizeHex, parsePalette } from './presets.ts';
import { LogoService, pickLogoPath, webviewLogoSrc } from './logoService.ts';
import { readConfig, repoName, resetBgTone, updateBgTone } from './settings.ts';
import { ACTION_SLOT, buttonLayout, isActionLabel, isMenuId, statusNotice } from './actions.ts';
import { codicons } from './iconUi.ts';
import { CodiconChoice, normalizeIcon } from './icon.ts';
import type { RepoAction } from './actions.ts';
import type { ActionsService } from './actionsService.ts';
import { configFilePath, onDidChangeRepoConfig, primaryFolder } from './store.ts';
import { CATEGORY_PALETTE, categoriesPage, categoryEditFromMessage } from './categories.ts';
import { VERSIONS_FILE } from './stackVersion.ts';
import type { VersionsService } from './versionsService.ts';
import { SURFACE_LABELS, computePreview, isWritableKey, sanitizeSetting } from './settingsModel.ts';
import type { PreviewInput } from './settingsModel.ts';

export const SETTINGS_PANEL_TYPE = 'bgTone.settings';

type InboundMessage =
	| { type: 'ready' }
	| { type: 'set'; key: unknown; value: unknown }
	| { type: 'preview'; input: Partial<PreviewInput> }
	| { type: 'pickLogo' }
	| { type: 'clearLogo' }
	| { type: 'addPalette'; color: unknown; label: unknown }
	| { type: 'removePalette'; color: unknown }
	| { type: 'randomize' }
	| { type: 'clearTone' }
	| { type: 'reset' }
	| { type: 'setFeatured'; id: unknown; featured: unknown }
	| { type: 'editMenu'; id: unknown }
	| { type: 'moveAction'; id: unknown; dir: unknown }
	| { type: 'removeMenu'; id: unknown }
	| { type: 'placeAction'; id: unknown; menu?: unknown; before?: unknown; feature?: unknown }
	| { type: 'removeButton'; id: unknown }
	| { type: 'saveAction'; id: unknown; label?: unknown; icon?: unknown }
	| { type: 'saveMenu'; id: unknown; create?: unknown; label?: unknown; icon?: unknown; promoteSingle?: unknown; move?: unknown }
	| { type: 'applySuggestion'; id: unknown }
	| { type: 'refreshActions' }
	| { type: 'categoryEdit'; edit: unknown }
	| { type: 'setCategory'; target: unknown; category: unknown }
	| { type: 'openSettingsJson' };

export type SettingsTab = 'tone' | 'logo' | 'actions' | 'versions';

/** What the menu picker chose. `create` opens the page's new parent dialog. */
type MenuPick = { menu: string } | { create: true };

/**
 * Which menu an action sits under, for use without a mouse. The rows are the repo's menus and "New menu...".
 * Returns undefined when cancelled.
 */
async function pickActionMenu(current: string, menus: readonly { id: string; label: string }[]): Promise<MenuPick | undefined> {
	type Item = vscode.QuickPickItem & { pick: MenuPick };
	const items: Item[] = [];
	if (current) {
		items.push({ label: '$(circle-slash) Not in a menu', description: 'Its own button', pick: { menu: '' } });
	}
	for (const menu of menus) {
		items.push({
			label: menu.label && menu.label !== menu.id ? menu.label : menu.id,
			description: menu.id === current ? `${menu.id} (current)` : menu.id,
			pick: { menu: menu.id },
		});
	}
	items.push({ label: '$(add) New menu...', pick: { create: true } });
	const picked = await vscode.window.showQuickPick(items, { title: 'Menu', placeHolder: 'The parent icon this action sits under' });
	return picked?.pick;
}

/** A name or icon field from the page: absent leaves it, `null` resets it, and anything invalid is refused. */
function nameFields(label: unknown, icon: unknown): { label?: string | null; icon?: string | null } | undefined {
	const out: { label?: string | null; icon?: string | null } = {};
	if (label === null) {
		out.label = null;
	} else if (label !== undefined) {
		if (typeof label !== 'string' || !isActionLabel(label)) {
			return undefined;
		}
		out.label = label.trim();
	}
	if (icon === null) {
		out.icon = null;
	} else if (icon !== undefined) {
		if (typeof icon !== 'string' || !normalizeIcon(icon)) {
			return undefined;
		}
		out.icon = normalizeIcon(icon);
	}
	return out;
}

function nonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let out = '';
	for (let i = 0; i < 32; i++) {
		out += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return out;
}

/** The "Repo Settings" page: a webview in an editor tab, with the repo logo as the tab icon. */
export class SettingsPanel implements vscode.Disposable {
	private static instance: SettingsPanel | undefined;

	private readonly disposables: vscode.Disposable[] = [];
	/** A tab the page should switch to with its next state (set before the page has loaded, too). */
	private requestedTab: SettingsTab | undefined;
	private ready = false;
	/** The bundled font's glyphs, for the page's icon grid. */
	private glyphs: CodiconChoice[] = [];

	static show(context: vscode.ExtensionContext, logos: LogoService, actions: ActionsService, versions: VersionsService, tab?: SettingsTab): void {
		if (SettingsPanel.instance) {
			SettingsPanel.instance.panel.reveal(undefined, false);
			if (tab) {
				SettingsPanel.instance.showTab(tab);
			}
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			SETTINGS_PANEL_TYPE,
			'Repo Settings',
			vscode.ViewColumn.Active,
			SettingsPanel.options(context),
		);
		SettingsPanel.instance = new SettingsPanel(panel, context, logos, actions, versions);
		if (tab) {
			SettingsPanel.instance.showTab(tab);
		}
	}

	/** Re-attaches a panel restored by VS Code after a reload. */
	static restore(panel: vscode.WebviewPanel, context: vscode.ExtensionContext, logos: LogoService, actions: ActionsService, versions: VersionsService): void {
		if (SettingsPanel.instance) {
			panel.dispose();
			return;
		}
		SettingsPanel.instance = new SettingsPanel(panel, context, logos, actions, versions);
	}

	private static options(context: vscode.ExtensionContext): vscode.WebviewPanelOptions & vscode.WebviewOptions {
		return {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(context.extensionUri, 'media'),
				...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri),
			],
		};
	}

	private constructor(
		private readonly panel: vscode.WebviewPanel,
		private readonly context: vscode.ExtensionContext,
		private readonly logos: LogoService,
		private readonly actions: ActionsService,
		private readonly versions: VersionsService,
	) {
		panel.webview.options = SettingsPanel.options(context);
		panel.webview.html = this.html();
		this.updateChrome();

		this.disposables.push(...this.watchVersions());
		this.disposables.push(
			panel.onDidDispose(() => this.dispose()),
			panel.webview.onDidReceiveMessage((m: InboundMessage) => {
				void this.onMessage(m).catch(err => {
					console.error('[bgTone] settings page message failed', err);
				});
			}),
			onDidChangeRepoConfig(() => {
				this.updateChrome();
				this.postState();
			}),
			actions.onDidChange(() => this.postState()),
			vscode.window.onDidChangeActiveColorTheme(() => this.postState()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.postState()),
			logos.onDidChange(() => {
				this.updateChrome();
				this.postState();
			}),
		);
	}

	/** The Versions tab follows `versions.json`: a bump, a terminal edit or the other category pickers all redraw it. */
	private watchVersions(): vscode.Disposable[] {
		const folder = primaryFolder();
		if (!folder) {
			return [];
		}
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, VERSIONS_FILE));
		const post = () => this.postState();
		return [watcher, watcher.onDidChange(post), watcher.onDidCreate(post), watcher.onDidDelete(post)];
	}

	private html(): string {
		const webview = this.panel.webview;
		const media = (file: string) =>
			webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', file));
		const n = nonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('codicon.css')}">
<link rel="stylesheet" href="${media('settings.css')}">
<title>Repo Settings</title>
</head>
<body>
<div id="app"><p class="muted">Loading...</p></div>
<script nonce="${n}" src="${media('dom.js')}"></script>
<script nonce="${n}" src="${media('icon-picker.js')}"></script>
<script nonce="${n}" src="${media('actions-editor.js')}"></script>
<script nonce="${n}" src="${media('settings.js')}"></script>
</body>
</html>`;
	}

	/** Tab title and tab icon (the repo logo when there is one). */
	private updateChrome(): void {
		this.panel.title = `Repo Settings: ${repoName()}`;
		const logo = this.logos.logo;
		this.panel.iconPath = logo?.uri ?? vscode.Uri.joinPath(this.context.extensionUri, 'media', 'logo.svg');
	}

	private state(): unknown {
		const config = readConfig();
		const kind = themeKindName(vscode.window.activeColorTheme.kind);
		const status = this.logos.current;
		let logo: { status: string; relPath: string; src?: string; message?: string };
		if (status.type === 'ok') {
			logo = { status: 'ok', relPath: status.logo.relPath, src: webviewLogoSrc(this.panel.webview, status.logo) };
		} else if (status.type === 'error') {
			logo = { status: 'error', relPath: config.logo, message: status.message };
		} else {
			logo = { status: 'none', relPath: '' };
		}
		return {
			requestTab: this.requestedTab,
			repoName: repoName(),
			hasWorkspace: !!vscode.workspace.workspaceFolders?.length,
			kind,
			config: {
				enabled: config.enabled,
				color: config.color,
				strength: config.strength,
				surfaces: config.surfaces,
				baseColors: config.baseColors,
				accentBorder: config.accentBorder,
				logoFit: config.logoFit,
				logoAlign: config.logoAlign,
				logoLocations: config.logoLocations,
				titleEmoji: config.titleEmoji,
				icon: config.icon,
			},
			palette: mergePalette(config.palette),
			surfaceMeta: ALL_SURFACES.map(id => ({ id, ...SURFACE_LABELS[id], defaultBase: defaultBaseFor(kind, id) ?? '#808080' })),
			logo,
			preview: computePreview(config, kind),
			versions: {
				page: categoriesPage(this.versions.current()) ?? null,
				canEdit: vscode.workspace.isTrusted,
				palette: CATEGORY_PALETTE,
			},
			actions: this.actionsState(),
		};
	}

	/** What the Actions tab draws: the ordered buttons, the unticked actions, and the groups pf suggests. */
	private actionsState() {
		const layout = buttonLayout(this.actions.actions, this.actions.menus, this.actions.order);
		const row = ({ id, group, label, defaultLabel, icon, defaultIcon, featured, when, argv }: RepoAction) => ({
			id,
			group: group ?? '',
			label,
			defaultLabel: defaultLabel ?? '',
			icon,
			defaultIcon: defaultIcon ?? '',
			featured,
			when,
			command: `pf ${argv.join(' ')}`,
		});
		return {
			status: this.actions.status.type,
			notice: statusNotice(this.actions.status),
			canEdit: vscode.workspace.isTrusted && this.actions.status.type === 'ready',
			buttons: layout.buttons,
			available: layout.available.map(row),
			suggestions: this.actions.suggestions.map(({ id, label, icon, summary }) => ({ id, label, icon, summary })),
			canPlace: this.actions.supports.includes('place'),
			canName: this.actions.supports.includes('edit'),
		};
	}

	/** Every parent the repo has, defined or only named by an action. */
	private menuNames(): Map<string, string> {
		const names = new Map(this.actions.menus.map(m => [m.id, m.label]));
		for (const action of this.actions.actions) {
			if (action.menu && !names.has(action.menu)) {
				names.set(action.menu, action.menu);
			}
		}
		return names;
	}

	/** True for something `pf actions move --before` can name: an action, a parent, or the `action:` slot beside one. */
	private isSlot(value: string): boolean {
		const menus = this.menuNames();
		return menus.has(value)
			|| this.actions.actions.some(a => a.id === value)
			|| (value.startsWith(ACTION_SLOT) && menus.has(value.slice(ACTION_SLOT.length)));
	}

	/** Puts an action in a parent ('' takes it out). One that was not a button becomes one, as a drag does. */
	private async moveToMenu(action: RepoAction, menu: string): Promise<void> {
		const adding = menu !== '' && !action.menu && !action.featured;
		const moved = await this.report(this.actions.setActionMenu(action.id, menu), 'move the action');
		if (moved && adding) {
			await this.report(this.actions.setFeatured([action.id], true), 'show the action');
		}
	}

	/** Reports a failed write and redraws from what is stored. */
	private async report(write: Promise<string | undefined>, what: string): Promise<boolean> {
		const failure = await write;
		if (failure) {
			void vscode.window.showErrorMessage(`pulpfixer: could not ${what}. ${failure}`);
		}
		this.postState();
		return !failure;
	}

	/** Switches the page to a tab (the Repo Identity card's edit button opens the actions one). */
	showTab(tab: SettingsTab): void {
		this.requestedTab = tab;
		this.postState();
	}

	private postState(): void {
		void this.panel.webview.postMessage({ type: 'state', state: this.state() });
		if (this.ready) {
			this.requestedTab = undefined; // delivered; before the page loads it waits for the first state
		}
	}

	private async onMessage(message: InboundMessage): Promise<void> {
		switch (message.type) {
			case 'ready':
				this.ready = true;
				this.glyphs = await codicons(this.context.extensionUri).catch(() => []);
				void this.panel.webview.postMessage({ type: 'icons', icons: this.glyphs });
				this.postState();
				return;
			case 'preview': {
				const config = readConfig();
				const input: PreviewInput = { ...config, ...sanitizePreview(message.input) };
				void this.panel.webview.postMessage({
					type: 'preview',
					preview: computePreview(input, themeKindName(vscode.window.activeColorTheme.kind)),
				});
				return;
			}
			case 'set': {
				if (!isWritableKey(message.key)) {
					return;
				}
				const result = sanitizeSetting(message.key, message.value);
				if (!result.ok) {
					void vscode.window.showWarningMessage(`pulpfixer: ${result.reason}`);
					this.postState(); // snap the form back to the stored value
					return;
				}
				await updateBgTone(this.context, message.key, result.value);
				this.postState();
				return;
			}
			case 'pickLogo': {
				const rel = await pickLogoPath();
				if (rel) {
					await updateBgTone(this.context, 'logo', rel);
				}
				return;
			}
			case 'clearLogo':
				await updateBgTone(this.context, 'logo', undefined);
				return;
			case 'addPalette': {
				const color = normalizeHex(message.color);
				if (!color) {
					void vscode.window.showWarningMessage('pulpfixer: enter a valid hex color first.');
					return;
				}
				const label = typeof message.label === 'string' && message.label.trim() !== '' ? message.label.trim() : color;
				const existing = parsePalette(workspacePalette()).filter(p => p.color !== color);
				await updateBgTone(this.context, 'palette', [...existing, { label, color }].map(({ label, color }) => ({ label, color })));
				return;
			}
			case 'removePalette': {
				const color = normalizeHex(message.color);
				const remaining = parsePalette(workspacePalette()).filter(p => p.color !== color);
				await updateBgTone(
					this.context,
					'palette',
					remaining.length > 0 ? remaining.map(({ label, color }) => ({ label, color })) : undefined,
				);
				return;
			}
			case 'setFeatured': {
				// Only an id and a flag come from the page; pf's own list decides whether the id exists.
				// The tick does not send a menu: pf keeps the one the action already has.
				const id = message.id;
				if (typeof id !== 'string' || typeof message.featured !== 'boolean' || !this.actions.actions.some(a => a.id === id)) {
					this.postState();
					return;
				}
				const failure = await this.actions.setFeatured([id], message.featured);
				if (failure) {
					void vscode.window.showErrorMessage(`pulpfixer: could not save the featured actions. ${failure}`);
					this.postState(); // snap the checkbox back
				}
				return;
			}
			case 'moveAction': {
				const id = message.id;
				const dir = message.dir;
				if (typeof id !== 'string' || (dir !== 'up' && dir !== 'down')) {
					this.postState();
					return;
				}
				const failure = await this.actions.moveAction(id, dir);
				if (failure) {
					void vscode.window.showErrorMessage(`pulpfixer: could not move the action. ${failure}`);
					this.postState();
				}
				return;
			}
			case 'removeMenu': {
				const id = message.id;
				if (typeof id !== 'string') {
					this.postState();
					return;
				}
				const failure = await this.actions.removeMenu(id);
				if (failure) {
					void vscode.window.showErrorMessage(`pulpfixer: could not remove the parent. ${failure}`);
					this.postState();
				}
				return;
			}
			case 'placeAction': {
				// The page names ids only: each is checked against pf's own list before it reaches pf.
				const { id, menu, before, feature } = message;
				const menus = this.menuNames();
				const action = typeof id === 'string' ? this.actions.actions.find(a => a.id === id) : undefined;
				const okMenu = menu === undefined || menu === '' || (typeof menu === 'string' && isMenuId(menu) && menus.has(menu));
				const okId = menu === undefined ? typeof id === 'string' && this.isSlot(id) : !!action;
				const okBefore = before === undefined || (typeof before === 'string' && this.isSlot(before));
				if (typeof id !== 'string' || !okId || !okMenu || !okBefore) {
					this.postState();
					return;
				}
				await this.report(this.actions.place(id, {
					...(typeof menu === 'string' ? { menu } : {}),
					...(typeof before === 'string' ? { before } : {}),
					...(feature === true && typeof menu === 'string' ? { feature: true } : {}),
				}), 'move it');
				return;
			}
			case 'removeButton': {
				const id = message.id;
				if (typeof id !== 'string' || !this.actions.actions.some(a => a.id === id)) {
					this.postState();
					return;
				}
				await this.report(this.actions.removeButton(id), 'remove the button');
				return;
			}
			case 'saveAction': {
				const id = message.id;
				const fields = nameFields(message.label, message.icon);
				if (typeof id !== 'string' || !fields || !this.actions.actions.some(a => a.id === id)) {
					this.postState();
					return;
				}
				await this.report(this.actions.editAction(id, fields), 'save the action');
				return;
			}
			case 'saveMenu': {
				const { id, create, promoteSingle, move } = message;
				const fields = nameFields(message.label, message.icon);
				const exists = typeof id === 'string' && this.menuNames().has(id);
				if (typeof id !== 'string' || !isMenuId(id) || !fields || (create === true ? exists : !exists)) {
					if (create === true && exists) {
						void vscode.window.showWarningMessage(`pulpfixer: ${String(id)} is already a parent icon.`);
					}
					this.postState();
					return;
				}
				const saved = await this.report(this.actions.saveMenu(id, {
					...fields,
					...(typeof promoteSingle === 'boolean' ? { promoteSingle } : {}),
				}), 'save the parent');
				const moved = typeof move === 'string' ? this.actions.actions.find(a => a.id === move) : undefined;
				if (saved && moved) {
					await this.moveToMenu(moved, id);
				}
				return;
			}
			case 'applySuggestion': {
				const id = message.id;
				if (typeof id !== 'string' || !this.actions.suggestions.some(suggestion => suggestion.id === id)) {
					this.postState();
					return;
				}
				const failure = await this.actions.applySuggestion(id);
				if (failure) {
					void vscode.window.showErrorMessage(`pulpfixer: could not group the actions. ${failure}`);
					this.postState();
				}
				return;
			}
			case 'editMenu': {
				// Only an action id comes from the page; the parent is picked here.
				const id = message.id;
				const action = typeof id === 'string' ? this.actions.actions.find(a => a.id === id) : undefined;
				if (!action) {
					this.postState();
					return;
				}
				const choice = await pickActionMenu(action.menu ?? '', [...this.menuNames()].map(([menuId, label]) => ({ id: menuId, label })));
				if (!choice) {
					return;
				}
				if ('create' in choice) {
					void this.panel.webview.postMessage({ type: 'newMenu', action: action.id });
					return;
				}
				if (choice.menu === (action.menu ?? '')) {
					return;
				}
				await this.moveToMenu(action, choice.menu);
				return;
			}
			case 'refreshActions':
				await this.actions.refresh();
				return;
			case 'categoryEdit': {
				// Only the shape is taken from the page; the planner checks the names and the file just read.
				const edit = categoryEditFromMessage(message.edit);
				if (!edit) {
					this.postState();
					return;
				}
				if (edit.kind === 'remove') {
					const count = categoriesPage(this.versions.current())?.categories.find(c => c.name === edit.name)?.count ?? 0;
					const answer = await vscode.window.showWarningMessage(
						`Remove the category "${edit.name}"? Its ${count} package${count === 1 ? '' : 's'} stay in the list without a category.`,
						{ modal: true },
						'Remove',
					);
					if (answer !== 'Remove') {
						return;
					}
				}
				await this.versions.editCategories(edit);
				this.postState(); // also snaps a refused input back to the stored value
				return;
			}
			case 'setCategory':
				await this.versions.setCategory(message.target, message.category === '' ? null : message.category);
				this.postState();
				return;
			case 'randomize':
				await updateBgTone(this.context, 'color', colorFromName(repoName()));
				return;
			case 'clearTone':
				await updateBgTone(this.context, 'color', undefined);
				return;
			case 'reset': {
				const answer = await vscode.window.showWarningMessage(
					'Reset all Background Tone settings for this repo?',
					{ modal: true, detail: 'Removes the bgTone section from the pulpfixer.json of this repo. Your logo image file is not touched.' },
					'Reset',
				);
				if (answer === 'Reset') {
					await resetBgTone(this.context);
				}
				return;
			}
			case 'openSettingsJson':
				{
					const file = configFilePath();
					if (file) {
						await vscode.window.showTextDocument(vscode.Uri.file(file));
					} else {
						await vscode.commands.executeCommand('workbench.action.openWorkspaceSettingsFile');
					}
				}
				return;
		}
	}

	dispose(): void {
		if (SettingsPanel.instance === this) {
			SettingsPanel.instance = undefined;
		}
		this.disposables.forEach(d => d.dispose());
		this.disposables.length = 0;
		this.panel.dispose();
	}
}

function workspacePalette(): unknown {
	return readConfig().palette;
}

/** Only accepts well-typed preview overrides; anything else is ignored. */
function sanitizePreview(input: Partial<PreviewInput> | undefined): Partial<PreviewInput> {
	const out: Partial<PreviewInput> = {};
	if (!input || typeof input !== 'object') {
		return out;
	}
	for (const key of ['enabled', 'color', 'strength', 'surfaces', 'baseColors', 'accentBorder'] as const) {
		if (!(key in input)) {
			continue;
		}
		const result = sanitizeSetting(key, (input as Record<string, unknown>)[key]);
		if (!result.ok) {
			continue;
		}
		// `undefined` from the sanitizer means "unset": an empty color or no base overrides.
		(out as Record<string, unknown>)[key] = result.value ?? (key === 'baseColors' ? {} : '');
	}
	return out;
}
