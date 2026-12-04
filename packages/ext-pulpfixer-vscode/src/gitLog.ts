/**
 * Parses the recent-commits listing for the Source Control card (pure: the git call lives in `identityView.ts`).
 * The format is `git log --format=%H%x1f%ct%x1f%s --numstat -n <n>`: one commit per line, fields split by the unit
 * separator, each followed by its `--numstat` lines (`added<TAB>removed<TAB>path`).
 */

import { type LineStats, parseNumstatLine } from './gitChanges.ts';

export interface RecentCommit {
	/** Full hash (the card shows the first 7 characters). */
	hash: string;
	/** First line of the message. */
	title: string;
	/** Commit time, epoch ms. */
	updatedAt: number;
	/** True when a remote has the commit, false when it is only local; absent when that is unknown (no git answer). */
	pushed?: boolean;
	/** Lines added and removed; absent when the log had no numstat for it (a merge commit, or git was not asked). */
	lines?: LineStats;
}

export const LOG_ARGS_FORMAT = '--format=%H%x1f%ct%x1f%s';

const MAX_TITLE = 80;

/** The hashes in a `git rev-list` output (one per line); lines that are not a hash are skipped. */
export function parseHashSet(output: string): Set<string> {
	const hashes = new Set<string>();
	for (const line of output.split('\n')) {
		const hash = line.trim().toLowerCase();
		if (/^[0-9a-f]{4,64}$/.test(hash)) {
			hashes.add(hash);
		}
	}
	return hashes;
}

/**
 * `unpushed` is the set of local-only commits (`git rev-list @{upstream}..HEAD`, or `HEAD --not --remotes` without an
 * upstream); with it each commit gets `pushed`, without it the field is left out.
 */
export function parseRecentCommits(output: string, limit = 3, unpushed?: Set<string>): RecentCommit[] {
	const commits: RecentCommit[] = [];
	let current: RecentCommit | undefined;
	for (const line of output.split('\n')) {
		const stats = parseNumstatLine(line);
		if (stats) {
			if (current) {
				current.lines = { added: (current.lines?.added ?? 0) + stats.added, removed: (current.lines?.removed ?? 0) + stats.removed };
			}
			continue;
		}
		const [hash, seconds, ...rest] = line.split('\x1f');
		const time = Number(seconds);
		if (!hash || !/^[0-9a-f]{4,64}$/i.test(hash) || !Number.isFinite(time)) {
			continue;
		}
		if (commits.length >= limit) {
			break;
		}
		let title = rest.join('\x1f').replace(/\s+/g, ' ').trim();
		if (title.length > MAX_TITLE) {
			title = title.slice(0, MAX_TITLE - 1).trimEnd() + '\u2026';
		}
		const commit: RecentCommit = { hash, title: title || '(no message)', updatedAt: time * 1000 };
		if (unpushed) {
			commit.pushed = !unpushed.has(hash.toLowerCase());
		}
		commits.push(commit);
		current = commit;
	}
	return commits;
}
