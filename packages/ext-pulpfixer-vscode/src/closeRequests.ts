import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Close requests from the pulpfixer window switcher (the Delete key in its Active list). Cursor cannot be told to close a
 * window from outside without the Accessibility permission, so pf leaves a note, `~/.pf/switcher/close/<sha256 of the
 * folder>.json` holding `{ "at": ISO time, "path": folder }` (written by `pf switcher close`, `plugin-system/src/switcher/close.ts`,
 * which this package cannot import), and the extension in the window whose folder it is closes that window.
 * A request older than `CLOSE_MAX_AGE_MS` is stale and dropped without closing anything. Deliberately free of `vscode`
 * imports so it can be unit tested.
 */

export const CLOSE_MAX_AGE_MS = 30_000;

export function closeDir(pfDir: string): string {
	return path.join(pfDir, 'switcher', 'close');
}

/** Same name pf gives the request (the first 32 hex digits of the folder's SHA-256). */
export function closeFileName(folder: string): string {
	return crypto.createHash('sha256').update(folder).digest('hex').slice(0, 32) + '.json';
}

/**
 * Takes this window's close request: true when there was a fresh one for `folder` (the file is removed either way once
 * it was read, so a request is never served twice). Never throws.
 */
export function takeCloseRequest(folder: string, pfDir: string, now: number = Date.now()): boolean {
	const file = path.join(closeDir(pfDir), closeFileName(folder));
	let text: string;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch {
		return false;
	}
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// not removable: still serve it once, the age check ends it
	}
	try {
		const o: unknown = JSON.parse(text);
		if (!o || typeof o !== 'object') {
			return false;
		}
		const { at, path: p } = o as { at?: unknown; path?: unknown };
		const when = typeof at === 'string' ? Date.parse(at) : NaN;
		return p === folder && Number.isFinite(when) && now - when <= CLOSE_MAX_AGE_MS && when - now < 5000;
	} catch {
		return false;
	}
}

/**
 * Watches the close folder (only where pf is set up: its home exists) and calls `onClose` when this window's folder is
 * asked to close; also looks once at start, for a request that came while the window was starting. Returns a disposer.
 */
export function watchCloseRequests(folder: string, pfDir: string, onClose: () => void): () => void {
	const dir = closeDir(pfDir);
	try {
		if (!fs.statSync(pfDir).isDirectory()) {
			return () => {};
		}
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch {
		return () => {};
	}
	const mine = closeFileName(folder);
	const check = () => {
		if (takeCloseRequest(folder, pfDir)) {
			onClose();
		}
	};
	let watcher: fs.FSWatcher | undefined;
	try {
		watcher = fs.watch(dir, (_event, name) => {
			if (!name || name === mine) {
				check();
			}
		});
		watcher.on('error', () => watcher?.close());
	} catch {
		// no watcher: only the check at start
	}
	check();
	return () => watcher?.close();
}
