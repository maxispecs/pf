import * as vscode from 'vscode';
import { ALL_SURFACES, colorFromName, defaultBaseFor } from './color.ts';
import { themeKindName } from './apply.ts';
import { mergePalette, normalizeHex, parsePalette } from './presets.ts';
import { LogoService, pickLogoPath, webviewLogoSrc } from './logoService.ts';
import { readConfig, repoName, resetBgTone, updateBgTone } from './settings.ts';
import { buttonLayout, isMenuId, statusNotice } from './actions.ts';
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
	| { type: 'pickIcon' }
	| { type: 'addPalette'; color: unknown; label: unknown }
	| { type: 'removePalette'; color: unknown }
	| { type: 'randomize' }
	| { type: 'clearTone' }
	| { type: 'reset' }
	| { type: 'setFeatured'; id: unknown; featured: unknown }
	| { type: 'editMenu'; id: unknown; menu?: unknown }
	| { type: 'moveAction'; id: unknown; dir: unknown }
	| { type: 'promoteMenu'; id: unknown; promote: unknown }
	| { type: 'removeMenu'; id: unknown }
	| { type: 'addMenu' }
	| { type: 'applySuggestion'; id: unknown }
	| { type: 'refreshActions' }
	| { type: 'categoryEdit'; edit: unknown }
	| { type: 'setCategory'; target: unknown; category: unknown }
	| { type: 'openSettingsJson' };

export type SettingsTab = 'tone' | 'logo' | 'actions' | 'versions';

/** What the menu picker chose. `create` means the name is new and still needs a label and an icon. */
interface MenuPick {
	menu: string;
	create?: boolean;
}

/** A menu label pf will store: plain text, at most 120 characters. Empty is the menu's name. */
function menuLabelProblem(value: string): string | undefined {
	if (value.trim().length > 120) {
		return 'At most 120 characters';
	}
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x1f || code === 0x7f) {
			return 'Plain text';
		}
	}
	return undefined;
}

const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Which menu an action sits under. The rows are the repo's menus; "New menu..." asks for a short name.
 * Returns undefined when cancelled.
 */
async function pickActionMenu(current: string, menus: readonly { id: string; label: string }[]): Promise<MenuPick | undefined> {
	type Item = vscode.QuickPickItem & { pick: MenuPick | 'new' };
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
	items.push({ label: '$(add) New menu...', pick: 'new' });
	const picked = await vscode.window.showQuickPick(items, { title: 'Menu', placeHolder: 'The parent icon this action sits under' });
	if (!picked) {
		return undefined;
	}
	if (picked.pick !== 'new') {
		return picked.pick;
	}
	const name = await vscode.window.showInputBox({
		title: 'New menu',
		prompt: 'A short name, such as services',
		placeHolder: 'services',
		validateInput: value => (isMenuId(value.trim()) ? undefined : 'A letter, then lowercase letters, digits and dashes'),
	});
	if (name === undefined) {
		return undefined;
	}
	const id = name.trim();
	if (menus.some(m => m.id === id)) {
		return { menu: id };
	}
	return { menu: id, create: true };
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
		const row = ({ id, group, label, icon, featured, when, argv, menu }: { id: string; group?: string; label: string; icon: string; featured: boolean; when: string[]; argv: string[]; menu?: string }) => ({
			id,
			group: group ?? '',
			label,
			icon,
			featured,
			when,
			menu: menu ?? '',
			command: `pf ${argv.join(' ')}`,
		});
		return {
			status: this.actions.status.type,
			notice: statusNotice(this.actions.status),
			canEdit: vscode.workspace.isTrusted && this.actions.status.type === 'ready',
			buttons: layout.buttons,
			available: layout.available.map(row),
			suggestions: this.actions.suggestions.map(({ id, label, icon, summary }) => ({ id, label, icon, summary })),
		};
	}

	/** Asks for a new parent's name, label and icon, then writes it with `pf actions menu`. */
	private async addMenu(): Promise<void> {
		const name = await vscode.window.showInputBox({
			title: 'New parent icon',
			prompt: 'A short name, such as services',
			placeHolder: 'services',
			validateInput: value => (isMenuId(value.trim()) ? undefined : 'A letter, then lowercase letters, digits and dashes'),
		});
		if (name === undefined) {
			return;
		}
		const id = name.trim();
		if (this.actions.menus.some(menu => menu.id === id) || this.actions.actions.some(action => action.menu === id)) {
			void vscode.window.showWarningMessage(`pulpfixer: ${id} is already a parent icon.`);
			return;
		}
		const defined = await this.defineNewMenu(id);
		if (!defined) {
			return;
		}
	}

	/** Asks for the new parent's label and icon, then writes it with `pf actions menu`. False when cancelled or the write failed. */
	private async defineNewMenu(name: string): Promise<boolean> {
		const label = await vscode.window.showInputBox({
			title: `Menu ${name}`,
			prompt: 'Label of the parent icon. Leave this empty to use the name.',
			placeHolder: name,
			validateInput: menuLabelProblem,
		});
		if (label === undefined) {
			return false;
		}
		const icon = await vscode.window.showInputBox({
			title: `Icon for ${name}`,
			prompt: 'A codicon name, such as server. Leave this empty for the default.',
			placeHolder: 'server',
			validateInput: value => (value.trim() === '' || ICON_NAME.test(value.trim()) ? undefined : 'Lowercase letters, digits and dashes'),
		});
		if (icon === undefined) {
			return false;
		}
		const failure = await this.actions.defineMenu(name, {
			...(label.trim() ? { label: label.trim() } : {}),
			...(icon.trim() ? { icon: icon.trim() } : {}),
		});
		if (failure) {
			void vscode.window.showErrorMessage(`pulpfixer: could not save the menu. ${failure}`);
			return false;
		}
		return true;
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
			case 'pickIcon':
				// No payload: the picker and the write are the extension's own (`bgTone.pickIcon`).
				await vscode.commands.executeCommand('bgTone.pickIcon');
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
			case 'promoteMenu': {
				const id = message.id;
				if (typeof id !== 'string' || typeof message.promote !== 'boolean') {
					this.postState();
					return;
				}
				const failure = await this.actions.setPromoteSingle(id, message.promote);
				if (failure) {
					void vscode.window.showErrorMessage(`pulpfixer: could not update the parent. ${failure}`);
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
			case 'addMenu':
				await this.addMenu();
				return;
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
				// Only an action id comes from the page. The menu, its label and its icon are chosen here.
				// `menu: ''` takes the action out without a picker (the "Not in a menu" button).
				const id = message.id;
				const action = typeof id === 'string' ? this.actions.actions.find(a => a.id === id) : undefined;
				if (action && message.menu === '') {
					const failure = await this.actions.setActionMenu(action.id, '');
					if (failure) {
						void vscode.window.showErrorMessage(`pulpfixer: could not save the menu. ${failure}`);
						this.postState();
					}
					return;
				}
				if (!action) {
					this.postState();
					return;
				}
				const known = new Map(this.actions.menus.map(m => [m.id, m.label]));
				for (const other of this.actions.actions) {
					if (other.menu && !known.has(other.menu)) {
						known.set(other.menu, other.menu);
					}
				}
				const choice = await pickActionMenu(action.menu ?? '', [...known.entries()].map(([menuId, label]) => ({ id: menuId, label })));
				if (!choice || choice.menu === (action.menu ?? '')) {
					return;
				}
				if (choice.create && !known.has(choice.menu)) {
					const defined = await this.defineNewMenu(choice.menu);
					if (!defined) {
						return;
					}
				}
				const failure = await this.actions.setActionMenu(action.id, choice.menu);
				if (failure) {
					void vscode.window.showErrorMessage(`pulpfixer: could not save the menu. ${failure}`);
					this.postState();
				}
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
