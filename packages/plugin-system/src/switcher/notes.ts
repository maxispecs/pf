import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { listVaults, type Vault } from '../obsidian/vaults.js';
import { readSuiteState, type SuiteState } from '../suitestate.js';

/**
 * The Notes category of the window switcher: notes of the Obsidian vaults the suite's `obsidian` feature was applied
 * to, from three places: pf's own pins (`~/.pf/switcher/notes-pins.json`), Obsidian's Bookmarks (`.obsidian/bookmarks.json`,
 * read only) and the notes last open (`.obsidian/workspace.json` `lastOpenFiles`, the candidates to pin).
 *
 * Only titles and paths are read, never a note's content. pf builds the `obsidian://open` link for each note, and the
 * panel opens nothing else.
 */

/** Raise it when a field of the notes JSON changes meaning (new fields are additive). */
export const NOTES_SCHEMA = 1;

/** The most notes taken from one vault's last-open list. */
export const MAX_RECENT_NOTES = 15;
/** The most Bookmarks taken from one vault. */
export const MAX_BOOKMARKS = 200;
/** Past this the pins file is refused (it is not ours). */
const MAX_PINS_BYTES = 1024 * 1024;
const MAX_PINS = 500;

/** The most notes `findNotes` answers with, and the most files it looks at (a huge vault is cut, not slowed down). */
export const MAX_FOUND = 20;
export const MAX_SCAN = 20000;
const MAX_QUERY = 100;

/** `found`: a note of the vault that matched a search (any note can be pinned from there). */
export type NoteSource = 'pin' | 'bookmark' | 'recent' | 'found';

export interface NoteItem {
  /** The vault's folder name. */
  vault: string;
  vaultId: string;
  /** Path relative to the vault, with `/`. */
  path: string;
  /** File name without its extension. */
  title: string;
  /** Folder inside the vault, `` at the top. */
  folder: string;
  /** `pin` when pf pinned it, else `bookmark` when Obsidian has it, else `recent`. */
  source: NoteSource;
  /** pf pinned it (what `pf switcher notes unpin` removes). */
  pinned: boolean;
  /** Obsidian has it in its Bookmarks. */
  bookmarked: boolean;
  /** The Bookmarks group it sits in, when it does. */
  group?: string;
  /** `obsidian://open?vault=<id>&file=<path>`, built by pf. */
  url: string;
}

export interface NotesVault {
  id: string;
  name: string;
  path: string;
}

export interface NotesList {
  schema: number;
  vaults: NotesVault[];
  notes: NoteItem[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const NOTE_EXT = /\.(md|canvas|base)$/i;

/** A path inside a vault that names a note, canvas or base: relative, no `..`, no control characters. */
export function cleanNotePath(p: unknown): string | null {
  if (typeof p !== 'string' || !p || p.length > 1024 || /[\0-\x1f]/.test(p)) return null;
  const parts = p.replace(/\\/g, '/').split('/');
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return null;
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return null;
  // Obsidian keeps its own settings in a dot folder: never a note
  if (parts.some((s) => s.startsWith('.'))) return null;
  if (!NOTE_EXT.test(p)) return null;
  return parts.join('/');
}

/** `obsidian://open?vault=<id>&file=<path>`: an id is hex, the path is percent-encoded. */
export function noteUrl(vaultId: string, notePath: string): string {
  return `obsidian://open?vault=${encodeURIComponent(vaultId)}&file=${encodeURIComponent(notePath)}`;
}

export function noteTitle(notePath: string): string {
  const base = notePath.slice(notePath.lastIndexOf('/') + 1);
  return base.replace(NOTE_EXT, '');
}

const noteFolder = (notePath: string): string => (notePath.includes('/') ? notePath.slice(0, notePath.lastIndexOf('/')) : '');

/** The Bookmarks of a `bookmarks.json` text: file items in order, with the groups they sit in. Anything else is skipped. */
export function parseBookmarks(text: string | null): { path: string; title: string | null; group?: string }[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const found: { path: string; title: string | null; group?: string }[] = [];
  const walk = (items: unknown, groups: string[], depth: number): void => {
    if (!Array.isArray(items) || depth > 8) return;
    for (const it of items) {
      if (!isObject(it) || found.length >= MAX_BOOKMARKS) continue;
      if (it.type === 'group') {
        const title = typeof it.title === 'string' && it.title.trim() ? it.title.trim().slice(0, 80) : null;
        walk(it.items, title ? [...groups, title] : groups, depth + 1);
      } else if (it.type === 'file') {
        const p = cleanNotePath(it.path);
        if (!p) continue;
        const title = typeof it.title === 'string' && it.title.trim() ? it.title.trim().slice(0, 120) : null;
        found.push({ path: p, title, ...(groups.length ? { group: groups.join(' / ') } : {}) });
      }
    }
  };
  walk(isObject(raw) ? raw.items : null, [], 0);
  return found;
}

/** The notes last open, newest first, out of a `workspace.json` text. */
export function parseLastOpen(text: string | null, max: number = MAX_RECENT_NOTES): string[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const list = isObject(raw) ? raw.lastOpenFiles : null;
  if (!Array.isArray(list)) return [];
  const found: string[] = [];
  for (const f of list) {
    const p = cleanNotePath(f);
    if (p && !found.includes(p)) found.push(p);
    if (found.length >= max) break;
  }
  return found;
}

// MARK: pins

export interface Pin {
  /** The vault's folder as `obsidian.json` lists it. */
  vaultPath: string;
  path: string;
  /** Epoch ms. */
  pinnedAt: number;
}

export const pinsFile = (): string => path.join(pfHome(), 'switcher', 'notes-pins.json');

export type PinsResult = { pins: Pin[] } | { error: string };

/** The pins in a file text. A missing file is no pins; text that is not ours is an error (and is never replaced). */
export function parsePins(text: string | null): PinsResult {
  if (text === null || !text.trim()) return { pins: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: 'is not valid JSON' };
  }
  if (!isObject(raw) || !Array.isArray(raw.pins)) return { error: 'has no "pins" list' };
  const pins: Pin[] = [];
  for (const p of raw.pins) {
    if (!isObject(p)) return { error: 'has a pin that is not an object' };
    const notePath = cleanNotePath(p.path);
    const at = typeof p.pinnedAt === 'string' ? Date.parse(p.pinnedAt) : typeof p.pinnedAt === 'number' ? p.pinnedAt : NaN;
    if (typeof p.vaultPath !== 'string' || !path.isAbsolute(p.vaultPath) || !notePath || !Number.isFinite(at)) {
      return { error: 'has a pin with a bad vaultPath, path or pinnedAt' };
    }
    pins.push({ vaultPath: path.normalize(p.vaultPath), path: notePath, pinnedAt: at });
  }
  return { pins };
}

export function readPins(file: string = pinsFile()): PinsResult {
  let text: string;
  try {
    if (fs.statSync(file).size > MAX_PINS_BYTES) return { error: `${file} is too big to be a pins list` };
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { pins: [] };
  }
  const got = parsePins(text);
  return 'error' in got ? { error: `${file} ${got.error}` } : got;
}

/** Write the pins (folder 0700, file 0600, atomic). Returns an error message, or null. */
export function writePins(pins: Pin[], file: string = pinsFile()): string | null {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const body = { schema: NOTES_SCHEMA, pins: pins.map((p) => ({ vaultPath: p.vaultPath, path: p.path, pinnedAt: new Date(p.pinnedAt).toISOString() })) };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // nothing to clean
    }
    return `could not save ${file}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// MARK: vaults

export interface NotesOptions {
  /** Obsidian's folder (`obsidian.json`); `PF_OBSIDIAN_DIR` and the platform path by default. */
  obsidianDir?: string;
  state?: SuiteState;
  pins?: string;
  maxRecent?: number;
  /** pin / unpin: work out the change and write nothing. */
  dryRun?: boolean;
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** The vaults the `obsidian` feature was applied to that Obsidian still lists and that are still there. */
export function appliedVaults(opts: NotesOptions = {}): Vault[] {
  const targets = (opts.state ?? readSuiteState()).features.obsidian?.targets ?? [];
  if (!targets.length) return [];
  const wanted = new Set(targets.map(real));
  const list = listVaults(opts.obsidianDir);
  return list.vaults.filter((v) => v.exists && wanted.has(real(v.path)));
}

const toNotesVault = (v: Vault): NotesVault => ({ id: v.id, name: path.basename(v.path), path: v.path });

/** Is `rel` a file inside the vault, with no symlink leading out of it? */
export function noteExists(vaultPath: string, rel: string): boolean {
  try {
    const abs = path.join(vaultPath, ...rel.split('/'));
    if (!fs.statSync(abs).isFile()) return false;
    const root = real(vaultPath);
    const target = fs.realpathSync(abs);
    return target === root || target.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

/** Pins first (newest first), then Obsidian's Bookmarks in its order, then the notes last open. One row per note. */
export function listNotes(opts: NotesOptions = {}): NotesList | { error: string } {
  const vaults = appliedVaults(opts);
  const got = readPins(opts.pins);
  if ('error' in got) return { error: got.error };
  const items = new Map<string, NoteItem>();
  const put = (v: Vault, rel: string, patch: Partial<NoteItem> & { source: NoteSource }): void => {
    const key = `${v.id}\n${rel}`;
    const prev = items.get(key);
    if (prev) {
      if (patch.pinned) prev.pinned = true;
      if (patch.bookmarked) prev.bookmarked = true;
      if (patch.group && !prev.group) prev.group = patch.group;
      return;
    }
    items.set(key, {
      vault: path.basename(v.path),
      vaultId: v.id,
      path: rel,
      title: noteTitle(rel),
      folder: noteFolder(rel),
      pinned: false,
      bookmarked: false,
      url: noteUrl(v.id, rel),
      ...patch,
    });
  };

  const byPath = new Map(vaults.map((v) => [real(v.path), v]));
  const pins = [...got.pins].sort((a, b) => b.pinnedAt - a.pinnedAt);
  for (const pin of pins) {
    const v = byPath.get(real(pin.vaultPath));
    if (v && noteExists(v.path, pin.path)) put(v, pin.path, { source: 'pin', pinned: true });
  }
  const read = (v: Vault, name: string): string | null => {
    try {
      return fs.readFileSync(path.join(v.path, '.obsidian', name), 'utf8');
    } catch {
      return null;
    }
  };
  for (const v of vaults) {
    for (const b of parseBookmarks(read(v, 'bookmarks.json'))) {
      if (!noteExists(v.path, b.path)) continue;
      put(v, b.path, { source: 'bookmark', bookmarked: true, ...(b.group ? { group: b.group } : {}) });
    }
  }
  for (const v of vaults) {
    for (const p of parseLastOpen(read(v, 'workspace.json'), opts.maxRecent ?? MAX_RECENT_NOTES)) {
      if (noteExists(v.path, p)) put(v, p, { source: 'recent' });
    }
  }
  return { schema: NOTES_SCHEMA, vaults: vaults.map(toNotesVault), notes: [...items.values()] };
}

// MARK: search

/**
 * How well a note matches a search, lower is better, null for no match: title starts with it, title has it, its path
 * has it, the letters of it in order in the title (`rdmp` finds `Roadmap`).
 */
export function matchRank(title: string, notePath: string, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const t = title.toLowerCase();
  if (t === q) return 0;
  if (t.startsWith(q)) return 1;
  if (t.includes(q)) return 2;
  if (notePath.toLowerCase().includes(q)) return 3;
  if (q.length >= 2) {
    let i = 0;
    for (const ch of t) if (ch === q[i] && ++i === q.length) return 4;
  }
  return null;
}

/** The notes of the applied vaults whose name matches `query`, best first, at most `MAX_FOUND`; pinned and bookmarked ones are marked. */
export function findNotes(query: string, opts: NotesOptions = {}): NotesList | { error: string } {
  const vaults = appliedVaults(opts);
  const empty: NotesList = { schema: NOTES_SCHEMA, vaults: vaults.map(toNotesVault), notes: [] };
  const q = query.trim().slice(0, MAX_QUERY);
  if (!q || !vaults.length) return empty;
  const got = readPins(opts.pins);
  if ('error' in got) return { error: got.error };
  const pinned = new Set(got.pins.map((p) => `${real(p.vaultPath)}\n${p.path}`));
  const hits: { rank: number; pinned: boolean; item: NoteItem }[] = [];
  let seen = 0;
  for (const v of vaults) {
    let bookmarked: Set<string> | null = null;
    const root = real(v.path);
    const stack: string[] = [''];
    while (stack.length && seen < MAX_SCAN) {
      const rel = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(v.path, ...(rel ? rel.split('/') : [])), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (++seen > MAX_SCAN) break;
        // a dot folder (`.obsidian`, `.trash`, `.git`) holds no notes of the vault, a symlink may lead out of it
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          stack.push(child);
        } else if (e.isFile()) {
          const clean = cleanNotePath(child);
          if (!clean) continue;
          const title = noteTitle(clean);
          const rank = matchRank(title, clean, q);
          if (rank === null) continue;
          if (!bookmarked) {
            let text: string | null = null;
            try {
              text = fs.readFileSync(path.join(v.path, '.obsidian', 'bookmarks.json'), 'utf8');
            } catch {
              // no Bookmarks
            }
            bookmarked = new Set(parseBookmarks(text).map((b) => b.path));
          }
          const isPinned = pinned.has(`${root}\n${clean}`);
          hits.push({
            rank,
            pinned: isPinned,
            item: {
              vault: path.basename(v.path),
              vaultId: v.id,
              path: clean,
              title,
              folder: noteFolder(clean),
              source: 'found',
              pinned: isPinned,
              bookmarked: bookmarked.has(clean),
              url: noteUrl(v.id, clean),
            },
          });
        }
      }
    }
  }
  hits.sort((a, b) => a.rank - b.rank || Number(b.pinned) - Number(a.pinned) || a.item.title.localeCompare(b.item.title) || a.item.path.localeCompare(b.item.path));
  return { ...empty, notes: hits.slice(0, MAX_FOUND).map((h) => h.item) };
}

// MARK: pin and unpin

export type NoteChange = { ok: true; vault: NotesVault; path: string; changed: boolean } | { ok: false; error: string; code: 1 | 2 };

/** Which applied vault and which note a `pin` / `unpin` argument means: a vault-relative path, or an absolute one inside a vault. */
export function resolveNote(input: string, vaultHint: string | undefined, opts: NotesOptions = {}, mustExist = true): NoteChange {
  const vaults = appliedVaults(opts);
  if (!vaults.length) return { ok: false, error: 'no Obsidian vault is set up by the suite', code: 2 };
  let vault: Vault | undefined;
  if (vaultHint) {
    const hint = vaultHint.toLowerCase();
    const hits = vaults.filter((v) => path.basename(v.path).toLowerCase() === hint || v.id === vaultHint || real(v.path) === real(vaultHint));
    if (hits.length > 1) return { ok: false, error: `"${vaultHint}" matches more than one vault: pass the path`, code: 2 };
    vault = hits[0];
    if (!vault) return { ok: false, error: `"${vaultHint}" is not a vault of the suite (${vaults.map((v) => path.basename(v.path)).join(', ')})`, code: 2 };
  }
  let rel: string | null;
  if (path.isAbsolute(input)) {
    const abs = real(input);
    const inside = vault ? [vault] : vaults;
    const owner = inside.find((v) => abs.startsWith(real(v.path) + path.sep));
    if (!owner) return { ok: false, error: `${input} is not inside a vault of the suite`, code: 2 };
    vault = owner;
    rel = cleanNotePath(abs.slice(real(owner.path).length + 1).split(path.sep).join('/'));
  } else {
    if (!vault) {
      if (vaults.length > 1) return { ok: false, error: `which vault? pass --vault (${vaults.map((v) => path.basename(v.path)).join(', ')})`, code: 2 };
      vault = vaults[0];
    }
    rel = cleanNotePath(input);
  }
  if (!vault) return { ok: false, error: 'no vault', code: 2 };
  if (!rel) return { ok: false, error: `"${input}" is not a note path (a .md, .canvas or .base file inside the vault)`, code: 2 };
  if (mustExist && !noteExists(vault.path, rel)) return { ok: false, error: `${rel} was not found in ${path.basename(vault.path)}`, code: 2 };
  return { ok: true, vault: toNotesVault(vault), path: rel, changed: false };
}

function updatePins(input: string, vaultHint: string | undefined, pin: boolean, opts: NotesOptions): NoteChange {
  const got = resolveNote(input, vaultHint, opts, pin);
  if (!got.ok) return got;
  const read = readPins(opts.pins);
  if ('error' in read) return { ok: false, error: read.error, code: 1 };
  const same = (p: Pin): boolean => real(p.vaultPath) === real(got.vault.path) && p.path === got.path;
  const has = read.pins.some(same);
  if (pin === has) return { ...got, changed: false };
  let pins = read.pins;
  if (pin) {
    if (pins.length >= MAX_PINS) return { ok: false, error: `${MAX_PINS} pins is the most`, code: 1 };
    pins = [...pins, { vaultPath: got.vault.path, path: got.path, pinnedAt: Date.now() }];
  } else {
    pins = pins.filter((p) => !same(p));
  }
  const failed = opts.dryRun ? null : writePins(pins, opts.pins);
  if (failed) return { ok: false, error: failed, code: 1 };
  return { ...got, changed: true };
}

export const pinNote = (input: string, vaultHint?: string, opts: NotesOptions = {}): NoteChange => updatePins(input, vaultHint, true, opts);
export const unpinNote = (input: string, vaultHint?: string, opts: NotesOptions = {}): NoteChange => updatePins(input, vaultHint, false, opts);
