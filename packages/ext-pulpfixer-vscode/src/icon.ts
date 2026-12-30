/**
 * The fallback icon of a repo: a codicon name (`bgTone.icon`) the Repo Identity card, the Explorer item and the
 * settings page draw while the repo has no logo image. Pure; `iconUi.ts` does the picking.
 */

/** A codicon class suffix: lowercase words joined by single dashes. It becomes a class name, so nothing else passes. */
const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_ICON_LENGTH = 40;

/** A usable codicon name, else ''. Does not check that the font has the glyph (an unknown name draws nothing). */
export function normalizeIcon(input: unknown): string {
	if (typeof input !== 'string') {
		return '';
	}
	const name = input.trim();
	return name.length <= MAX_ICON_LENGTH && ICON_NAME.test(name) ? name : '';
}

export interface CodiconChoice {
	/** The first name the font gives this glyph. */
	name: string;
	/** Other names for the same glyph (`account` / `git-pull-request-assignee`). */
	aliases: string[];
}

/**
 * The glyphs of codicon's stylesheet (`.codicon-add:before { content: "\ea60" }`), one choice per glyph in file order,
 * with the other names of the same glyph as aliases. Rules that are not an icon (modifiers, the font face) do not match.
 */
export function parseCodicons(css: string): CodiconChoice[] {
	const byGlyph = new Map<string, CodiconChoice>();
	for (const match of css.matchAll(/\.codicon-([a-z0-9-]+)::?before\s*\{\s*content:\s*"\\([0-9a-fA-F]+)"/g)) {
		const [, name, glyph] = match;
		const known = byGlyph.get(glyph.toLowerCase());
		if (known) {
			known.aliases.push(name);
		} else {
			byGlyph.set(glyph.toLowerCase(), { name, aliases: [] });
		}
	}
	return [...byGlyph.values()];
}
