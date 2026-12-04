import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Appends to pf's window use log (`~/.pf/switcher/history.jsonl`) when this window gains focus, so the pulpfixer
 * window switcher lists windows in order of last use. One line `{ "at", "path", "via": "focus" }` per focus, the
 * format `pf switcher` reads (`plugin-system/src/switcher/activity.ts`, which this package cannot import); pf compacts
 * the file. Only the window's folder path is written. Deliberately free of `vscode` imports so it can be unit tested.
 */

/** pf's home (`PF_HOME`, else `~/.pf`). */
export function pfHome(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
	return env.PF_HOME || path.join(home, '.pf');
}

export function windowLogFile(pfDir: string): string {
	return path.join(pfDir, 'switcher', 'history.jsonl');
}

export function focusLine(folder: string, at: Date): string {
	return JSON.stringify({ at: at.toISOString(), path: folder, via: 'focus' }) + '\n';
}

/** A local absolute path worth logging, or null. */
export function loggablePath(fsPath: string | undefined): string | null {
	if (!fsPath || fsPath.length > 4096 || fsPath.includes('\0') || !path.isAbsolute(fsPath)) {
		return null;
	}
	return path.normalize(fsPath).replace(/(.)[\\/]+$/, '$1');
}

/** Appends one focus line; only when pf is set up on this machine (its home exists). Never throws. */
export function logFocus(folder: string, pfDir: string = pfHome(), at: Date = new Date()): boolean {
	const p = loggablePath(folder);
	if (!p) {
		return false;
	}
	try {
		if (!fs.statSync(pfDir).isDirectory()) {
			return false;
		}
		const file = windowLogFile(pfDir);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.appendFileSync(file, focusLine(p, at), { mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}
