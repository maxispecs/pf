/**
 * Keeps a view from blinking out. The views exist through `when` context keys that are computed from files read
 * fresh (`pulpfixer.json`, `versions.json`, the logo). While one of those is being rewritten the read can come back
 * empty for a moment, the key flips to false, the view is removed and added again, and Cursor re-divides the
 * sidebar heights ("the panes resize by themselves"). A view that is shown therefore stays shown until its key has
 * been wanted off for `graceMs` in a row; showing is immediate.
 */
export interface HoldDecision {
	/** The value the context key should have now. */
	value: boolean;
	/** Whether the key differs from what was last applied, so the caller sets it. */
	changed: boolean;
	/** Whether a hide is pending: the caller must evaluate again after the grace period. */
	recheck: boolean;
}

export class ContextHold {
	private readonly applied = new Map<string, boolean>();
	private readonly offSince = new Map<string, number>();

	constructor(
		readonly graceMs: number,
		private readonly now: () => number = Date.now,
	) {}

	decide(key: string, wanted: boolean): HoldDecision {
		const before = this.applied.get(key);
		if (wanted) {
			this.offSince.delete(key);
			this.applied.set(key, true);
			return { value: true, changed: before !== true, recheck: false };
		}
		if (before !== true) {
			// Never shown (or already hidden): hiding is the plain answer, set it once.
			this.offSince.delete(key);
			this.applied.set(key, false);
			return { value: false, changed: before === undefined, recheck: false };
		}
		const since = this.offSince.get(key) ?? this.now();
		this.offSince.set(key, since);
		if (this.now() - since >= this.graceMs) {
			this.offSince.delete(key);
			this.applied.set(key, false);
			return { value: false, changed: true, recheck: false };
		}
		return { value: true, changed: false, recheck: true };
	}
}
