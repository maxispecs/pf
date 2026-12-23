import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { repoConfigPath } from '@pulpfixer/kit/config';
import { pfHome } from '@pulpfixer/kit/constants';
import type { SwitcherWindow } from './windows.js';

/**
 * The logo cache: `~/.pf/switcher/logos/<first 32 hex of sha256(folder)>.<ext>` (folder 0700, files 0600, atomic).
 * A logo lives in the repo (often an untracked or generated file, or one a branch switch removes) and its path comes
 * out of `pulpfixer.json`, which can be unreadable for a moment while a tool rewrites it. The panel is drawn from this
 * copy instead: a logo that resolved is copied here (again only when its size or time changed), and a folder whose logo
 * cannot be resolved right now keeps its last copy. Only a copy of a file `resolveLogo` accepted (inside the repo,
 * drawable, under `MAX_LOGO_BYTES`) is ever made. A repo whose readable config sets no logo loses its copy.
 */

const EXTENSIONS = ['.svg', '.png', '.webp', '.jpg', '.jpeg', '.gif'];

/** Past this many copies the ones of folders not listed now are removed. */
export const MAX_CACHED_LOGOS = 300;

export function logoCacheDir(): string {
  return path.join(pfHome(), 'switcher', 'logos');
}

/** The cache key of a folder (hashed, so a path is never a file name). */
export function logoKey(folder: string): string {
  return crypto.createHash('sha256').update(folder).digest('hex').slice(0, 32);
}

/** What the folder's config says about a logo: `set`, `none` (a readable config that sets none) or `unknown` (missing or unreadable). */
export function logoConfig(folder: string): 'set' | 'none' | 'unknown' {
  const dir = folder.endsWith('.code-workspace') ? path.dirname(folder) : folder;
  let root: unknown;
  try {
    root = JSON.parse(fs.readFileSync(repoConfigPath(dir), 'utf8'));
  } catch {
    return 'unknown';
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return 'unknown';
  const tone = (root as { bgTone?: unknown }).bgTone;
  const logo = tone && typeof tone === 'object' ? (tone as { logo?: unknown }).logo : undefined;
  return typeof logo === 'string' && logo.trim() !== '' ? 'set' : 'none';
}

function copiesOf(dir: string, key: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => EXTENSIONS.some((e) => n === key + e));
  } catch {
    return [];
  }
}

/** Makes `<key><ext>` a current copy of `source`; true when it exists afterwards. */
function storeCopy(dir: string, key: string, source: string): string | null {
  const ext = path.extname(source).toLowerCase();
  if (!EXTENSIONS.includes(ext)) return null;
  const target = path.join(dir, key + ext);
  try {
    const src = fs.statSync(source);
    if (!src.isFile()) return null;
    try {
      const have = fs.statSync(target);
      if (have.size === src.size && Math.abs(have.mtimeMs - src.mtimeMs) < 2) return target;
    } catch {
      // not copied yet
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      fs.copyFileSync(source, tmp);
      // a logo being written while we copy it would replace a good copy with a cut one: the copy must be the size the
      // source had before and still has after, else the old copy stays until the next list
      const copied = fs.statSync(tmp);
      const after = fs.statSync(source);
      if (copied.size !== src.size || after.size !== src.size || after.mtimeMs !== src.mtimeMs) {
        fs.rmSync(tmp, { force: true });
        return copiesOf(dir, key).length ? path.join(dir, copiesOf(dir, key)[0]!) : null;
      }
      fs.chmodSync(tmp, 0o600);
      fs.utimesSync(tmp, src.atime, src.mtime);
      fs.renameSync(tmp, target);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    for (const other of copiesOf(dir, key)) if (path.join(dir, other) !== target) fs.rmSync(path.join(dir, other), { force: true });
    return target;
  } catch {
    // an unreadable source is not a reason to fail the list: the old copy, if any, stays
    return copiesOf(dir, key).length ? path.join(dir, copiesOf(dir, key)[0]!) : null;
  }
}

/**
 * Points every window's `logo` at its cached copy, refreshing the copy from the repo and using the last copy when
 * the repo's logo cannot be resolved now. Never throws; a window with no logo and no copy stays as it was.
 */
export function cacheLogos(windows: SwitcherWindow[], dir: string = logoCacheDir()): void {
  const keys = new Set<string>();
  for (const w of windows) {
    const key = logoKey(w.path);
    keys.add(key);
    try {
      if (w.logo) {
        w.logo = storeCopy(dir, key, w.logo) ?? w.logo;
        continue;
      }
      const old = copiesOf(dir, key)[0];
      if (!old) continue;
      if (logoConfig(w.path) === 'none') {
        for (const name of copiesOf(dir, key)) fs.rmSync(path.join(dir, name), { force: true });
        continue;
      }
      w.logo = path.join(dir, old);
    } catch {
      // the cache is a convenience
    }
  }
  prune(dir, keys);
}

function prune(dir: string, keep: Set<string>): void {
  try {
    const names = fs.readdirSync(dir).filter((n) => EXTENSIONS.includes(path.extname(n)));
    if (names.length <= MAX_CACHED_LOGOS) return;
    for (const n of names) if (!keep.has(path.basename(n, path.extname(n)))) fs.rmSync(path.join(dir, n), { force: true });
  } catch {
    // nothing to prune
  }
}
