import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRepoConfig } from '@pulpfixer/kit/config';
import { capture } from '@pulpfixer/kit/exec';
import { normalizeLogoPath } from '@pulpfixer/kit/detect/logo';
import { NO_AGENTS, agentsFromChats, readAgentChats, readChatStates, chatsToLookUp, type AgentsInfo } from './agents.js';
import { codiconGlyph, normalizeIconName } from './codicons.js';
import { byLastUse, readActivity, type ActivityEntry } from './activity.js';

/**
 * The data side of the Cursor window switcher: which Cursor windows are open, and for each the project name,
 * the Background Tone color and the logo. Pure functions over text, plus one reader that takes the file
 * system as a parameter so tests need no Cursor. The native helper only draws what `pf switcher list --json`
 * prints here.
 */

/** Raise when a field of the JSON changes meaning (the helper refuses an unknown one). */
export const SWITCHER_SCHEMA = 1;

/** Used when a repo sets no tone color. */
export const NEUTRAL_COLOR = '#8a8f98';

/** A logo bigger than this is not handed to the helper (it is decoded on every hotkey press). */
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** Image types the helper can draw (NSImage); the repo logo list minus `.ico`. */
const DRAWABLE = new Set(['.svg', '.png', '.webp', '.jpg', '.jpeg', '.gif']);

export interface OpenFolder {
  /** Absolute path of the folder (or of the `.code-workspace` file). */
  path: string;
  /** The window that was last active. */
  active: boolean;
}

export type LogoFit = 'contain' | 'height';
export type LogoAlign = 'left' | 'center' | 'right';

export interface SwitcherWindow {
  /** Absolute folder path, what `cursor <path>` is given. */
  path: string;
  /** Project name: the repo's `id` without its random suffix, else the folder name. */
  name: string;
  /** `#rrggbb`. */
  color: string;
  /** Absolute path of the logo image inside the repo, or null. */
  logo: string | null;
  /** The repo's `bgTone.logoFit` (`contain` or `height`, else `contain`): how the logo is sized in its square (additive field of schema 1). */
  logoFit: LogoFit;
  /** The repo's `bgTone.logoAlign` (`left`, `center` or `right`, else `center`): where the logo sits in its square (additive field of schema 1). */
  logoAlign: LogoAlign;
  /** The repo's `bgTone.icon` (a codicon name), drawn in the logo's place while there is no logo image; null when unset or not a codicon name (additive field of schema 1). */
  icon: string | null;
  /** The code point of `icon` in the codicon font the service ships; null when the font has no such icon (additive field of schema 1). */
  iconGlyph: number | null;
  /** The window that was last active: the open one used last according to the use log, else Cursor's last active window. */
  active: boolean;
  /** When it was last focused or chosen in the switcher (ISO time from the use log), or null (additive field of schema 1). */
  lastUsed: string | null;
  /** Agents of this project: how many run now and the one added last (additive field of schema 1). */
  agents: AgentsInfo;
  /** A Cursor window has it open now. false: it is only in Cursor's history, choosing it opens a new window (additive field of schema 1). */
  open: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A `file:` URI as an absolute path; any other scheme (remote, vscode-vfs) or a relative result is not a local folder. */
export function localPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || uri.length > 4096 || uri.includes('\0')) return null;
  if (!/^file:\/\//i.test(uri)) return null;
  try {
    const p = fileURLToPath(uri);
    return path.isAbsolute(p) ? path.normalize(p).replace(/(.)[\\/]+$/, '$1') : null;
  } catch {
    return null;
  }
}

/**
 * The open windows out of Cursor's `storage.json`: `windowsState.openedWindows` with the last active window
 * first. A window shows a folder (`folder`) or a multi-root workspace (`workspaceIdentifier.configURIPath`);
 * an empty window and a remote one are left out. Returns null when the text is not a usable storage file.
 */
export function parseOpenFolders(text: string | null): OpenFolder[] | null {
  if (text === null) return null;
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  const state = isObject(root) && isObject(root.windowsState) ? root.windowsState : null;
  if (!state) return null;
  const pathOf = (w: unknown): string | null => {
    if (!isObject(w)) return null;
    if (typeof w.folder === 'string') return localPath(w.folder);
    const ws = isObject(w.workspaceIdentifier) ? w.workspaceIdentifier.configURIPath : undefined;
    return localPath(ws);
  };
  const last = pathOf(state.lastActiveWindow);
  const seen = new Set<string>();
  const out: OpenFolder[] = [];
  const list = Array.isArray(state.openedWindows) ? state.openedWindows : [];
  for (const w of [state.lastActiveWindow, ...list]) {
    const p = pathOf(w);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push({ path: p, active: p === last });
  }
  // the last active window leads, the others keep Cursor's order
  out.sort((a, b) => Number(b.active) - Number(a.active));
  return out;
}

/** Most folders taken from Cursor's history (it keeps up to a hundred or so). */
export const MAX_RECENT = 100;

/**
 * The folders and workspace files of Cursor's `history.recentlyOpenedPathsList` (the "Open Recent" list, most recent
 * first), as local paths. Files, remote entries and anything that is not a `file:` URI are left out.
 */
export function parseRecentPaths(text: string | null): string[] {
  if (!text) return [];
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  const entries = isObject(root) && Array.isArray(root.entries) ? root.entries : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of entries) {
    if (!isObject(e)) continue;
    const ws = isObject(e.workspace) ? e.workspace.configPath : undefined;
    const p = typeof e.folderUri === 'string' ? localPath(e.folderUri) : localPath(ws);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_RECENT) break;
  }
  return out;
}

/** Cursor's Open Recent list out of its state database (read only, by exact key, through the system `sqlite3`). Empty when unavailable. */
export function readRecentPaths(dbPath: string): string[] {
  if (!fs.existsSync(dbPath)) return [];
  const bin = fs.existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3';
  const r = capture([bin, '-readonly', dbPath, "select value from ItemTable where key = 'history.recentlyOpenedPathsList';"], { timeout: 3000 });
  return r.ok ? parseRecentPaths(r.stdout.trim()) : [];
}

/** `#rgb` or `#rrggbb` -> lowercase `#rrggbb`; anything else null. */
export function normalizeColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim());
  if (!m) return null;
  const h = m[1]!.toLowerCase();
  return '#' + (h.length === 3 ? [...h].map((c) => c + c).join('') : h);
}

/** `pulpfixer-monorepo-a8faa389` -> `pulpfixer-monorepo` (`pf rp` adds the 8 hex digits to make an id unique). */
export function projectName(id: string | undefined, folder: string): string {
  const stripped = id?.replace(/-[0-9a-f]{8}$/, '').trim();
  if (stripped) return stripped;
  const base = path.basename(folder);
  return base.replace(/\.code-workspace$/, '') || folder;
}

/** How long a `pulpfixer.json` `name` may be and still be shown. The Repo Identity card uses the same limit. */
const DISPLAY_NAME_MAX = 80;

/**
 * The name the switcher shows. A usable `pulpfixer.json` `name` (trimmed, no control characters, within the limit)
 * wins; otherwise the id without its suffix, then the folder name.
 */
export function displayName(name: unknown, id: string | undefined, folder: string): string {
  if (typeof name === 'string') {
    const trimmed = name.trim();
    if (trimmed && trimmed.length <= DISPLAY_NAME_MAX && !/[\u0000-\u001f\u007f]/.test(trimmed)) return trimmed;
  }
  return projectName(id, folder);
}

export interface FileSystem {
  readText(file: string): string | null;
  /** Real path with symlinks resolved, or null when it does not exist. */
  realpath(file: string): string | null;
  /** File size in bytes, or null when it is not a regular file. */
  fileSize(file: string): number | null;
  isDir(file: string): boolean;
}

export const nodeFs: FileSystem = {
  readText(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  realpath(file) {
    try {
      return fs.realpathSync(file);
    } catch {
      return null;
    }
  },
  fileSize(file) {
    try {
      const st = fs.statSync(file);
      return st.isFile() ? st.size : null;
    } catch {
      return null;
    }
  },
  isDir(file) {
    try {
      return fs.statSync(file).isDirectory();
    } catch {
      return false;
    }
  },
};

/** The logo as an absolute path, only when it is a drawable image of a sane size that really lies inside the repo (symlinks included). */
export function resolveLogo(repo: string, raw: unknown, files: FileSystem = nodeFs): string | null {
  if (typeof raw !== 'string') return null;
  const rel = normalizeLogoPath(raw);
  if (!rel || !DRAWABLE.has(path.posix.extname(rel).toLowerCase())) return null;
  const file = path.join(repo, ...rel.split('/'));
  const real = files.realpath(file);
  const root = files.realpath(repo);
  if (!real || !root) return null;
  const inside = path.relative(root, real);
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  const size = files.fileSize(real);
  if (size === null || size === 0 || size > MAX_LOGO_BYTES) return null;
  return real;
}

/** Where Cursor keeps `storage.json` (`PF_CURSOR_DIR` replaces Cursor's `User` folder, for tests). */
export function cursorStoragePath(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (env.PF_CURSOR_DIR) return path.join(env.PF_CURSOR_DIR, 'globalStorage', 'storage.json');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'storage.json');
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'storage.json');
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Cursor', 'User', 'globalStorage', 'storage.json');
}

/** Name, color and logo of one open folder, from its `pulpfixer.json`. A folder with no config still gets a name and a neutral color. */
export function describeFolder(open: OpenFolder, files: FileSystem = nodeFs, isOpen = true): SwitcherWindow {
  const isWorkspaceFile = open.path.endsWith('.code-workspace');
  const dir = isWorkspaceFile ? path.dirname(open.path) : open.path;
  // loadRepoConfig reads from disk; a folder that is gone simply has no config
  const cfg: { id?: string; name?: string; bgTone?: unknown } = files.isDir(dir) ? loadRepoConfig(dir) : {};
  const tone = isObject(cfg.bgTone) ? cfg.bgTone : {};
  const icon = normalizeIconName(tone.icon);
  return {
    path: open.path,
    name: displayName(cfg.name, cfg.id, open.path),
    color: normalizeColor(tone.color) ?? NEUTRAL_COLOR,
    logo: files.isDir(dir) ? resolveLogo(dir, tone.logo, files) : null,
    logoFit: tone.logoFit === 'height' ? 'height' : 'contain',
    logoAlign: tone.logoAlign === 'left' || tone.logoAlign === 'right' ? tone.logoAlign : 'center',
    icon,
    iconGlyph: codiconGlyph(icon),
    active: open.active,
    lastUsed: null,
    agents: NO_AGENTS,
    open: isOpen,
  };
}

export type WindowsResult = { windows: SwitcherWindow[] } | { error: string; hint?: string };

/**
 * The open windows, most recently used first by the use log (focus and switcher picks), then the folders from the
 * history in the same order. Without log entries Cursor's own order stays, its last active window first.
 */
export function orderByUse(windows: SwitcherWindow[], activity: Map<string, ActivityEntry>): SwitcherWindow[] {
  for (const w of windows) {
    const e = activity.get(w.path);
    w.lastUsed = e ? new Date(e.at).toISOString() : null;
  }
  const open = byLastUse(windows.filter((w) => w.open), activity);
  const closed = byLastUse(windows.filter((w) => !w.open), activity);
  if (open[0]?.lastUsed) open.forEach((w, i) => (w.active = i === 0));
  return [...open, ...closed];
}

/** The open Cursor windows with their tone and logo. */
export function listWindows(
  storageFile: string = cursorStoragePath(),
  files: FileSystem = nodeFs,
  opts: { agents?: boolean; home?: string; recent?: boolean; activity?: Map<string, ActivityEntry> } = {},
): WindowsResult {
  const text = files.readText(storageFile);
  if (text === null) return { error: `Cursor's window list was not found (${storageFile})`, hint: 'Cursor writes it once it has been started and quit or run for a while' };
  const open = parseOpenFolders(text);
  if (open === null) return { error: `${storageFile} has no windows state`, hint: 'it is written by Cursor; open Cursor and try again' };
  // a folder that was deleted since is not worth a row
  const present = open.filter((o) => files.isDir(o.path) || (o.path.endsWith('.code-workspace') && files.fileSize(o.path) !== null));
  let windows = present.map((o) => describeFolder(o, files));
  const dbPath = path.join(path.dirname(storageFile), 'state.vscdb');
  if (opts.recent !== false) {
    // folders Cursor remembers but has no window for: the helper offers them when searching, to open in a new window
    const open = new Set(windows.map((w) => w.path));
    for (const p of readRecentPaths(dbPath)) {
      if (open.has(p) || !(files.isDir(p) || (p.endsWith('.code-workspace') && files.fileSize(p) !== null))) continue;
      open.add(p);
      windows.push(describeFolder({ path: p, active: false }, files, false));
    }
  }
  windows = orderByUse(windows, opts.activity ?? readActivity());
  if (opts.agents !== false) addAgents(windows, dbPath, opts.home);
  return { windows };
}

/** Fill in `agents` of every window: chats from the transcripts, titles and unfinished runs from Cursor's state database in one lookup. */
function addAgents(windows: SwitcherWindow[], dbPath: string, home?: string): void {
  const opts = home ? { home } : {};
  const chats = windows.map((w) => readAgentChats(w.path.endsWith('.code-workspace') ? path.dirname(w.path) : w.path, opts));
  const states = readChatStates(dbPath, chats.flatMap((c) => chatsToLookUp(c)));
  windows.forEach((w, i) => {
    w.agents = agentsFromChats(w.path.endsWith('.code-workspace') ? path.dirname(w.path) : w.path, chats[i]!, { ...opts, states });
  });
}

/** The JSON `pf switcher list --json` prints and the helper reads. */
export function switcherJson(windows: SwitcherWindow[]): { schema: number; windows: SwitcherWindow[] } {
  return { schema: SWITCHER_SCHEMA, windows };
}
