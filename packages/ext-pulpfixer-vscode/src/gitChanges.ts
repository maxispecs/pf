/**
 * Counts the files `git status --porcelain=v1 -z --untracked-files=all` lists (pure: the command lives in
 * `identityView.ts`). Each entry is `XY path`; a rename or copy is followed by one more entry holding the
 * old path, which is not another changed file.
 */
export function countChangedFiles(porcelainZ: string): number {
	const entries = porcelainZ.split('\0');
	let count = 0;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.length < 4) {
			continue;
		}
		count++;
		if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
			i++; // skip the old path
		}
	}
	return count;
}

/** Lines added and removed, as `git diff --numstat` counts them. */
export interface LineStats {
	added: number;
	removed: number;
}

export const NO_LINES: LineStats = { added: 0, removed: 0 };

/** `added<TAB>removed<TAB>path` (a binary file has `-` for both counts and adds nothing); null for any other line. */
export function parseNumstatLine(line: string): LineStats | null {
	const match = /^(\d+|-)\t(\d+|-)\t/.exec(line);
	if (!match) {
		return null;
	}
	return { added: match[1] === '-' ? 0 : Number(match[1]), removed: match[2] === '-' ? 0 : Number(match[2]) };
}

/** The total of a `git diff --numstat` output. */
export function parseNumstat(output: string): LineStats {
	const total = { added: 0, removed: 0 };
	for (const line of output.split('\n')) {
		const stats = parseNumstatLine(line);
		if (stats) {
			total.added += stats.added;
			total.removed += stats.removed;
		}
	}
	return total;
}

/** The paths `git status --porcelain=v1 -z` lists as untracked (`?? path`), which `git diff` does not count. */
export function untrackedPaths(porcelainZ: string): string[] {
	const paths: string[] = [];
	const entries = porcelainZ.split('\0');
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.length < 4) {
			continue;
		}
		if (entry.startsWith('?? ')) {
			paths.push(entry.slice(3));
		} else if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
			i++; // skip the old path
		}
	}
	return paths;
}

/** The lines of a new file's content: its newlines, plus a last line without one; null for a binary file (a NUL byte). */
export function countLines(content: Uint8Array): number | null {
	if (content.length === 0) {
		return 0;
	}
	let lines = 0;
	for (let i = 0; i < content.length; i++) {
		if (content[i] === 0) {
			return null;
		}
		if (content[i] === 10) {
			lines++;
		}
	}
	return content[content.length - 1] === 10 ? lines : lines + 1;
}

export function addStats(a: LineStats, b: LineStats): LineStats {
	return { added: a.added + b.added, removed: a.removed + b.removed };
}

/** A well-formed `LineStats` from untrusted data (the cached snapshot), else null. */
export function parseLineStats(raw: unknown): LineStats | null {
	if (!raw || typeof raw !== 'object') {
		return null;
	}
	const { added, removed } = raw as Partial<LineStats>;
	const ok = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
	return ok(added) && ok(removed) ? { added, removed } : null;
}
