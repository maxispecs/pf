import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A repo's `bgTone.icon` is a codicon name (`rocket`, `git-branch`) the pulpfixer extension draws where the repo has no
 * logo image. The panel draws it too, from the codicon font the service ships (`assets/service/codicon.ttf`); this is
 * the name -> code point table (`assets/codicons.json`, made by `scripts/codicons.mjs`). The helper is only ever given
 * a validated name and a code point, never a font or a path from the repo.
 */

/** A codicon class suffix: lowercase words joined by single dashes (the extension's own rule). */
const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_ICON_LENGTH = 40;

/** A usable codicon name, else null. */
export function normalizeIconName(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const name = input.trim();
  return name.length > 0 && name.length <= MAX_ICON_LENGTH && ICON_NAME.test(name) ? name : null;
}

export function codiconTablePath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'codicons.json');
}

let table: Map<string, number> | null = null;

/** The table, read once; empty when the file is missing or damaged. */
export function codiconTable(file: string = codiconTablePath()): Map<string, number> {
  if (file === codiconTablePath() && table) return table;
  const out = new Map<string, number>();
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [name, code] of Object.entries(raw)) {
        if (Number.isInteger(code) && (code as number) > 0 && (code as number) <= 0xffff) out.set(name, code as number);
      }
    }
  } catch {
    // no table: no icon is drawn, the first letter stays
  }
  if (file === codiconTablePath()) table = out;
  return out;
}

/** The code point of a codicon, or null for a name the font does not have. */
export function codiconGlyph(name: string | null, glyphs: Map<string, number> = codiconTable()): number | null {
  return name ? (glyphs.get(name) ?? null) : null;
}
