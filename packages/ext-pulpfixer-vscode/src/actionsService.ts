import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ACTION_SLOT, ActionSuggestion, PfFeature, PfInfo, RepoAction, RepoMenu, buttonArgv, commandLine, isMenuId, isMissingInterpreter, mergePath, parseActions } from './actions.ts';
import { primaryFolder } from './store.ts';

/** Files whose change can add or remove an action (what pf's detection reads, plus its own config). */
const WATCHED = '{pulpfixer.json,pf.json,package.json,composer.json,Makefile,makefile,justfile,Justfile,a}';
const EXEC_TIMEOUT_MS = 15_000;
const DEBOUNCE_MS = 400;

export type ActionsStatus =
	/** The list is loaded (it may be empty). */
	| { type: 'ready' }
	| { type: 'loading' }
	/** Not a local folder, or the workspace is not trusted. */
	| { type: 'unavailable'; reason: string }
	| { type: 'no-pf' }
	/** pf runs but has no `actions` command yet. */
	| { type: 'old-pf' }
	| { type: 'error'; reason: string };

/** The configured pf command. Machine scope, so a repo's .vscode/settings.json cannot change what is run. */
export function pfCommand(): string {
	const value = vscode.workspace.getConfiguration('bgTone').get<string>('pfPath', 'pf');
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : 'pf';
}

/** `--label=` so a name that starts with a dash is not read as a flag; an icon name never does. */
function nameArgs(to: { label?: string | null; icon?: string | null }): string[] {
	const args: string[] = [];
	if (to.label === null) {
		args.push('--reset-label');
	} else if (to.label !== undefined) {
		args.push(`--label=${to.label}`);
	}
	if (to.icon === null) {
		args.push('--reset-icon');
	} else if (to.icon !== undefined) {
		args.push('--icon', to.icon);
	}
	return args;
}

/** Pause before a finished button terminal closes, so a last line of output is not lost to a flash. */
const CLOSE_DELAY_MS = 400;

/** `bgTone.closeActionTerminal`: close a button's terminal when its action exits 0 (needs shell integration). */
function closeOnSuccess(): boolean {
	return vscode.workspace.getConfiguration('bgTone').get<boolean>('closeActionTerminal', true) !== false;
}

/** The login shell's PATH, once known (a GUI-launched editor may not have node on its own). */
let shellPath: string | undefined;

/** Directories where node and pf usually live, for an editor started from the Dock with a short PATH. */
function extraBinDirs(): string[] {
	const home = os.homedir();
	return [
		'/opt/homebrew/bin',
		'/usr/local/bin',
		path.join(home, '.volta', 'bin'),
		path.join(home, '.local', 'bin'),
		path.join(home, '.npm-global', 'bin'),
		...(shellPath ? shellPath.split(path.delimiter) : []),
	].filter(dir => fs.existsSync(dir));
}

function run(file: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{
				cwd,
				timeout: EXEC_TIMEOUT_MS,
				maxBuffer: 4 * 1024 * 1024,
				env: {
					...process.env,
					PATH: mergePath(process.env.PATH, extraBinDirs(), path.delimiter),
					NO_COLOR: '1',
					PF_NO_UPDATE_CHECK: '1',
				},
			},
			(error, stdout, stderr) => {
				if (error) {
					reject(Object.assign(error, { stdout, stderr }));
				} else {
					resolve({ stdout, stderr });
				}
			},
		);
	});
}

/** Where a GUI-launched editor (a short PATH) can still find a globally installed pf. */
function fallbackPaths(): string[] {
	const home = os.homedir();
	return [
		'/opt/homebrew/bin/pf',
		'/usr/local/bin/pf',
		path.join(home, '.local', 'bin', 'pf'),
		path.join(home, '.npm-global', 'bin', 'pf'),
		path.join(home, '.volta', 'bin', 'pf'),
	].filter(p => fs.existsSync(p));
}

function loginShellLookup(): Promise<string | undefined> {
	if (process.platform === 'win32' || !process.env.SHELL) {
		return Promise.resolve(undefined);
	}
	return run(process.env.SHELL, ['-lc', 'command -v pf'], os.homedir())
		.then(r => r.stdout.trim().split('\n').pop()?.trim() || undefined)
		.catch(() => undefined);
}

/** `$PATH` as a login shell sees it ('' when it cannot be read, so the retry happens once). */
function loginShellPath(): Promise<string> {
	if (process.platform === 'win32' || !process.env.SHELL) {
		return Promise.resolve('');
	}
	return run(process.env.SHELL, ['-lc', 'printf %s "$PATH"'], os.homedir())
		.then(r => r.stdout.trim().split('\n').pop()?.trim() ?? '')
		.catch(() => '');
}

/**
 * The repo's actions from `pf actions --all --json`, and the terminal they run in. Nothing here runs a
 * string that came from the repo or the webview: a click names an action id, the argv is pf's own list
 * and the executable is the machine-scoped `bgTone.pfPath`.
 */
export class ActionsService implements vscode.Disposable {
	private all: RepoAction[] = [];
	private menuList: RepoMenu[] = [];
	private orderList: string[] = [];
	private suggestionList: ActionSuggestion[] = [];
	private supportList: PfFeature[] = [];
	/** The pf that printed the list (null: none, or an older pf that prints no `pf` block). */
	private pfInfo: PfInfo | null = null;
	private state: ActionsStatus = { type: 'loading' };
	private generation = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private resolvedPf: string | undefined;
	private writes: Promise<void> = Promise.resolve();
	private watcher: vscode.FileSystemWatcher | undefined;
	private readonly busy = new Set<vscode.Terminal>();
	/** The command line a button sent to each terminal, to tell its run from anything typed there later. */
	private readonly sent = new Map<vscode.Terminal, string>();
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.emitter.event;
	private readonly disposables: vscode.Disposable[] = [];

	constructor() {
		this.disposables.push(
			this.emitter,
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				this.rewatch();
				this.refreshSoon();
			}),
			vscode.workspace.onDidGrantWorkspaceTrust(() => this.refreshSoon()),
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('bgTone.pfPath')) {
					this.resolvedPf = undefined;
					this.refreshSoon();
				}
			}),
			vscode.window.onDidCloseTerminal(t => {
				this.busy.delete(t);
				this.sent.delete(t);
			}),
		);
		// Shell integration (VS Code 1.93+) tells us whether a terminal is still running an action.
		if (typeof vscode.window.onDidStartTerminalShellExecution === 'function') {
			this.disposables.push(
				vscode.window.onDidStartTerminalShellExecution(e => this.busy.add(e.terminal)),
				vscode.window.onDidEndTerminalShellExecution(e => {
					this.busy.delete(e.terminal);
					// A button's run that exited 0 closes its terminal; a failure (or a command the user typed
					// there afterwards) leaves it open so the output can be read.
					const sent = this.sent.get(e.terminal);
					if (sent !== undefined && e.execution.commandLine.value.trim() === sent) {
						this.sent.delete(e.terminal);
						if (e.exitCode === 0 && closeOnSuccess()) {
							setTimeout(() => e.terminal.dispose(), CLOSE_DELAY_MS);
						}
					}
					// A finished action can change what the buttons depend on (a push, a commit, `pf u` after the dev
					// cycle: the pf's stack), so re-read the pf and redraw instead of waiting for the next poll.
					if (e.terminal.name.startsWith('pf: ')) {
						this.refreshSoon();
					}
				}),
			);
		}
		this.rewatch();
	}

	get status(): ActionsStatus {
		return this.state;
	}

	/** Every action, featured or not. */
	get actions(): readonly RepoAction[] {
		return this.all;
	}

	/** Parent icons the repo defined (`menus` in the actions document). Empty when pf sent none. */
	get menus(): readonly RepoMenu[] {
		return this.menuList;
	}

	/** Stored top-level order (`buttonOrder`). Empty when the repo has not arranged its buttons. */
	get order(): readonly string[] {
		return this.orderList;
	}

	/** Groups pf still suggests. Empty when none apply, or when pf did not send them. */
	get suggestions(): readonly ActionSuggestion[] {
		return this.suggestionList;
	}

	/** The writes this pf has beyond the first ones (empty for an older pf). */
	get supports(): readonly PfFeature[] {
		return this.supportList;
	}

	get featured(): RepoAction[] {
		return this.all.filter(a => a.featured);
	}

	/** Re-reads the list soon; a burst of file changes is one run. */
	refreshSoon(): void {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.refresh();
		}, DEBOUNCE_MS);
	}

	async refresh(): Promise<void> {
		const generation = ++this.generation;
		const next = await this.load();
		if (generation !== this.generation) {
			return; // a newer refresh superseded this one
		}
		this.all = next.actions;
		this.menuList = next.menus;
		this.orderList = next.order;
		this.suggestionList = next.suggestions;
		this.supportList = next.supports ?? [];
		this.state = next.status;
		this.pfInfo = next.pf ?? null;
		this.emitter.fire();
	}

	/**
	 * The stack version the pf was built from: a version, null when pf has no stamp (older than the stamp),
	 * undefined when no pf answered (conditions on it then never hide a button).
	 */
	get pfStack(): string | null | undefined {
		return this.state.type === 'ready' ? this.pfInfo?.stack ?? null : undefined;
	}

	private async load(): Promise<{ status: ActionsStatus; actions: RepoAction[]; menus: RepoMenu[]; order: string[]; suggestions: ActionSuggestion[]; supports?: PfFeature[]; pf?: PfInfo | null }> {
		const folder = primaryFolder();
		if (!folder || folder.uri.scheme !== 'file') {
			return { status: { type: 'unavailable', reason: 'local folders only' }, actions: [], menus: [], order: [], suggestions: [] };
		}
		if (!vscode.workspace.isTrusted) {
			return { status: { type: 'unavailable', reason: 'workspace not trusted' }, actions: [], menus: [], order: [], suggestions: [] };
		}
		const args = ['actions', '--all', '--json'];
		const cwd = folder.uri.fsPath;
		try {
			const { stdout } = await this.runPf(args, cwd);
			const parsed = parseActions(stdout);
			return parsed.ok
				? { status: { type: 'ready' }, actions: parsed.actions, menus: parsed.menus, order: parsed.order, suggestions: parsed.suggestions, supports: parsed.supports, pf: parsed.pf }
				: { status: { type: 'error', reason: parsed.reason }, actions: [], menus: [], order: [], suggestions: [] };
		} catch (e) {
			const err = e as NodeJS.ErrnoException & { stderr?: string };
			if (err.code === 'ENOENT') {
				return { status: { type: 'no-pf' }, actions: [], menus: [], order: [], suggestions: [] };
			}
			if (/unknown command/i.test(err.stderr ?? '')) {
				return { status: { type: 'old-pf' }, actions: [], menus: [], order: [], suggestions: [] };
			}
			const detail = (err.stderr ?? '').trim().split('\n').pop() || err.message;
			return { status: { type: 'error', reason: detail }, actions: [], menus: [], order: [], suggestions: [] };
		}
	}

	/** Runs pf; when the configured `pf` is not on this process's PATH, tries the usual install places and a login shell once. */
	async runPf(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
		try {
			return await this.execPf(args, cwd);
		} catch (e) {
			const err = e as NodeJS.ErrnoException & { stderr?: string };
			if (shellPath !== undefined || !isMissingInterpreter(err.code, err.stderr ?? '')) {
				throw e;
			}
			// pf was found but its node was not: take the PATH of a login shell (nvm, fnm, asdf...) and retry once.
			shellPath = await loginShellPath();
			return this.execPf(args, cwd);
		}
	}

	private async execPf(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
		const configured = pfCommand();
		if (this.resolvedPf) {
			return run(this.resolvedPf, args, cwd);
		}
		try {
			return await run(configured, args, cwd);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || configured !== 'pf') {
				throw e;
			}
			for (const candidate of [...fallbackPaths(), await loginShellLookup()]) {
				if (!candidate) {
					continue;
				}
				try {
					const result = await run(candidate, args, cwd);
					this.resolvedPf = candidate;
					return result;
				} catch (inner) {
					if ((inner as NodeJS.ErrnoException).code !== 'ENOENT') {
						this.resolvedPf = candidate;
						throw inner;
					}
				}
			}
			throw e;
		}
	}

	/** Runs `pf actions feature|unfeature <ids>` (pf owns the pulpfixer.json section), then reloads. */
	setFeatured(ids: string[], featured: boolean): Promise<string | undefined> {
		// One write at a time: two pf processes editing pulpfixer.json together could drop a change.
		const result = this.writes.then(() => this.writeFeatured(ids, featured));
		this.writes = result.then(() => undefined);
		return result;
	}

	private async writeFeatured(ids: string[], featured: boolean): Promise<string | undefined> {
		const folder = primaryFolder();
		if (!folder || ids.length === 0) {
			return undefined;
		}
		if (!vscode.workspace.isTrusted) {
			return 'the workspace is not trusted';
		}
		try {
			await this.runPf(['actions', featured ? 'feature' : 'unfeature', ...ids], folder.uri.fsPath);
		} catch (e) {
			const err = e as Error & { stderr?: string };
			return (err.stderr ?? '').trim().split('\n').pop() || err.message;
		}
		await this.refresh();
		return undefined;
	}

	/**
	 * Puts an action in a menu, or takes it out (`menu` `''`). `pf actions move --menu` keeps the featured
	 * flag and updates the button order. Queued with the other pulpfixer.json writes.
	 */
	setActionMenu(id: string, menu: string): Promise<string | undefined> {
		const result = this.writes.then(() => this.writeActionMenu(id, menu));
		this.writes = result.then(() => undefined);
		return result;
	}

	private async writeActionMenu(id: string, menu: string): Promise<string | undefined> {
		const folder = primaryFolder();
		const action = this.all.find(a => a.id === id);
		if (!folder || !action) {
			return undefined;
		}
		if (menu !== '' && !isMenuId(menu)) {
			return `"${menu}" is not a menu name`;
		}
		if (!vscode.workspace.isTrusted) {
			return 'the workspace is not trusted';
		}
		try {
			await this.runPf(['actions', 'move', id, '--menu', menu], folder.uri.fsPath);
		} catch (e) {
			const err = e as Error & { stderr?: string };
			return (err.stderr ?? '').trim().split('\n').pop() || err.message;
		}
		await this.refresh();
		return undefined;
	}

	/** Moves a parent or an action up or down (`pf actions move`). */
	moveAction(id: string, dir: 'up' | 'down'): Promise<string | undefined> {
		const result = this.writes.then(() => this.runActionWrite(['actions', 'move', id, dir === 'up' ? '--up' : '--down'], id));
		this.writes = result.then(() => undefined);
		return result;
	}

	/** Drops a parent and leaves its actions as their own buttons (`pf actions menu remove --release`). */
	removeMenu(id: string): Promise<string | undefined> {
		const result = this.writes.then(() => this.runActionWrite(['actions', 'menu', 'remove', id, '--release'], id));
		this.writes = result.then(() => undefined);
		return result;
	}

	/** Applies one suggested group (`pf actions suggest apply`). */
	applySuggestion(id: string): Promise<string | undefined> {
		const result = this.writes.then(() => this.runActionWrite(['actions', 'suggest', 'apply', id], id));
		this.writes = result.then(() => undefined);
		return result;
	}

	/**
	 * A drag and drop: a parent (no `menu`) or an action (`menu` `''` is the top level) lands before `before`,
	 * or last. `feature` also makes it a button (dragged from Available).
	 */
	place(id: string, to: { menu?: string; before?: string; feature?: boolean }): Promise<string | undefined> {
		const args = [
			'actions', 'move', id,
			...(to.menu !== undefined ? ['--menu', to.menu] : []),
			...(to.before ? ['--before', to.before] : ['--last']),
			...(to.feature ? ['--feature'] : []),
		];
		return this.queue(args, id);
	}

	/** Takes an action off the card: out of its parent and not featured. */
	removeButton(id: string): Promise<string | undefined> {
		return this.queue(['actions', 'unfeature', id, '--menu', ''], id);
	}

	/** An action's own name and icon (`pf actions edit`). `null` goes back to pf's; absent leaves it. */
	editAction(id: string, to: { label?: string | null; icon?: string | null }): Promise<string | undefined> {
		return this.queue(['actions', 'edit', id, ...nameArgs(to)], id);
	}

	/** Creates or changes a parent. `null` goes back to the default; absent leaves it. */
	saveMenu(name: string, to: { label?: string | null; icon?: string | null; promoteSingle?: boolean }): Promise<string | undefined> {
		const args = ['actions', 'menu', name, ...nameArgs(to), ...(to.promoteSingle === undefined ? [] : [to.promoteSingle ? '--promote-single' : '--no-promote-single'])];
		return this.queue(args);
	}

	private queue(args: string[], id?: string): Promise<string | undefined> {
		const result = this.writes.then(() => this.runActionWrite(args, id));
		this.writes = result.then(() => undefined);
		return result;
	}

	/** Runs one pf write, then reloads. An `id` must be one the page already showed. */
	private async runActionWrite(args: string[], id?: string): Promise<string | undefined> {
		const folder = primaryFolder();
		const bare = id?.startsWith(ACTION_SLOT) ? id.slice(ACTION_SLOT.length) : id;
		const known =
			id === undefined ||
			this.all.some(action => action.id === bare || action.menu === id) ||
			this.menuList.some(menu => menu.id === id) ||
			this.suggestionList.some(suggestion => suggestion.id === id);
		if (!folder || !known) {
			return undefined;
		}
		if (!vscode.workspace.isTrusted) {
			return 'the workspace is not trusted';
		}
		try {
			await this.runPf(args, folder.uri.fsPath);
		} catch (e) {
			const err = e as Error & { stderr?: string };
			return (err.stderr ?? '').trim().split('\n').pop() || err.message;
		}
		await this.refresh();
		return undefined;
	}

	/** Runs an action in its own terminal (reused when idle). Returns false when the id is unknown. */
	runAction(id: string): boolean {
		const action = this.all.find(a => a.id === id);
		const folder = primaryFolder();
		if (!action || !folder) {
			return false;
		}
		if (!vscode.workspace.isTrusted) {
			void vscode.window.showWarningMessage('pulpfixer: trust this workspace to run repo actions.');
			return true;
		}
		const name = `pf: ${action.label}`;
		const existing = vscode.window.terminals.find(t => t.name === name && t.exitStatus === undefined);
		if (existing && this.busy.has(existing)) {
			// Still running: show it instead of typing into a running process.
			existing.show();
			return true;
		}
		// Without shell integration we cannot tell whether a terminal is idle, so only a known-idle one is reused.
		const reusable = existing?.shellIntegration !== undefined ? existing : undefined;
		const terminal = reusable ?? vscode.window.createTerminal({ name, cwd: folder.uri, env: { PF_BANNER_GRAY: '1' } });
		terminal.show();
		const line = commandLine(pfCommand(), buttonArgv(action));
		this.sent.set(terminal, line.trim());
		terminal.sendText(line);
		return true;
	}

	private rewatch(): void {
		this.watcher?.dispose();
		this.watcher = undefined;
		const folder = primaryFolder();
		if (!folder) {
			return;
		}
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, WATCHED));
		const changed = () => this.refreshSoon();
		watcher.onDidChange(changed);
		watcher.onDidCreate(changed);
		watcher.onDidDelete(changed);
		this.watcher = watcher;
	}

	dispose(): void {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.watcher?.dispose();
		this.disposables.forEach(d => d.dispose());
		this.disposables.length = 0;
	}
}
