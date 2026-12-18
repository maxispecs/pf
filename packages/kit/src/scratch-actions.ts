import fs from 'node:fs';
import path from 'node:path';
import { ACTION_CONDITIONS, ICON_NAME, MAX_TOOLSET_DEPTH, SHORT_NAME, parseWhen } from './config.js';
import { pfHome } from './constants.js';
import { LOCAL_DIR } from './local-state.js';
import { readJson } from './util.js';

/**
 * Scratch actions: small custom actions kept outside a repo's committed files.
 *
 *   <repo>/.pf/actions/<name>/action.json   repo scope (machine-local, git-ignored)
 *   ~/.pf/actions/<name>/action.json        global scope
 *
 * The folder name is the action's name and the command `pf <name>`. An action either runs a script
 * (`run`), is a bundle (`package`) of pipes and/or queries (a module that default-exports a Plugin made
 * with `definePipes` / `defineQueries`), or is a **toolset** (`"toolset": true`): a folder whose subfolders are
 * actions again (`pf <set> <tool>`), nested at most `MAX_TOOLSET_DEPTH` toolsets deep.
 * Reading a manifest never runs or imports anything.
 */

export const ACTION_FILE = 'action.json';
export const ACTION_SCHEMA = 1;

export type ActionScope = 'repo' | 'global';
export type ActionKind = 'script' | 'pipes' | 'queries' | 'pipes+queries' | 'toolset';
export type Contained = 'pipes' | 'queries';

export interface ActionManifest {
  schema: number;
  summary: string;
  /** Names `pf <short>` runs this action by, besides its own. */
  shortcuts: string[];
  /** Codicon name for an editor button. */
  icon?: string;
  featured?: boolean;
  when?: string[];
  group?: string;
  /** A script: a shell line run in the action's folder. */
  run?: string;
  /**
   * A script that reads the keyboard: it keeps the terminal to itself (no progress view, output not captured).
   * Without this a script runs inside the run view with its standard input closed.
   */
  interactive?: boolean;
  /** A bundle: the module (relative to the folder) that default-exports a Plugin. */
  package?: { entry: string };
  /** A toolset: no script and no module, the subfolders are its tools (actions). */
  toolset?: boolean;
  /** What a bundle holds; both when not said. */
  contains: Contained[];
}

export interface ScratchAction {
  name: string;
  /** Real folder of the action. */
  dir: string;
  scope: ActionScope;
  kind: ActionKind;
  manifest: ActionManifest;
  /** The names from the top: `['etl']`, or `['etl', 'fetch']` for a tool of the toolset `etl`. `name` is the last. */
  path: string[];
  /** The tools of a toolset (`kind` is `toolset`); empty for anything else. */
  children: ScratchAction[];
}

/** A folder that looked like an action but could not be used, and why. */
export interface ActionProblem {
  dir: string;
  error: string;
}

const KEYS = new Set(['schema', 'summary', 'shortcuts', 'icon', 'featured', 'when', 'group', 'run', 'package', 'contains', 'interactive', 'toolset']);

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The folder holding the actions of one scope. Repo scope needs the repo root. */
export function actionsDir(scope: ActionScope, repoRoot?: string): string | null {
  if (scope === 'global') return path.join(pfHome(), 'actions');
  return repoRoot ? path.join(repoRoot, LOCAL_DIR, 'actions') : null;
}

/** Why `entry` cannot be a bundle's module path, or null: it must be a relative path that stays inside the folder. */
export function entryProblem(entry: string): string | null {
  if (!entry.trim()) return 'package.entry is empty';
  if (path.isAbsolute(entry) || /^[a-zA-Z]:/.test(entry)) return 'package.entry must be relative to the action folder';
  if (entry.split(/[\\/]/).includes('..')) return 'package.entry must stay inside the action folder';
  if (!/\.(m?js|cjs)$/.test(entry)) return 'package.entry must be a built .js or .mjs file';
  return null;
}

/** Check a parsed `action.json`. Strict: an unknown key, a bad icon or a script that is also a bundle is an error. */
export function parseActionManifest(raw: unknown): { ok: true; manifest: ActionManifest } | { ok: false; error: string } {
  if (!isObj(raw)) return { ok: false, error: `${ACTION_FILE} is not a JSON object` };
  for (const k of Object.keys(raw)) if (!KEYS.has(k)) return { ok: false, error: `unknown key "${k}" in ${ACTION_FILE}` };
  if (raw.schema !== undefined && raw.schema !== ACTION_SCHEMA) return { ok: false, error: `schema ${String(raw.schema)} is not supported (this pf reads schema ${ACTION_SCHEMA})` };
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) return { ok: false, error: '"summary" is required (one line saying what it does)' };
  if (raw.toolset !== undefined && typeof raw.toolset !== 'boolean') return { ok: false, error: '"toolset" must be true or false' };
  const toolset = raw.toolset === true;
  const hasRun = raw.run !== undefined;
  const hasPkg = raw.package !== undefined;
  if (toolset && (hasRun || hasPkg || raw.interactive !== undefined || raw.contains !== undefined)) return { ok: false, error: 'a toolset holds other actions in its subfolders: it has no "run", "package", "interactive" or "contains"' };
  if (!toolset && hasRun === hasPkg) return { ok: false, error: 'give exactly one of "run" (a script), "package" (a bundle of pipes and queries) or "toolset": true (a folder of actions)' };
  let run: string | undefined;
  let pkg: { entry: string } | undefined;
  if (hasRun) {
    if (typeof raw.run !== 'string' || !raw.run.trim()) return { ok: false, error: '"run" must be a non-empty command line' };
    run = raw.run.trim();
  } else if (!toolset) {
    const entry = isObj(raw.package) && typeof raw.package.entry === 'string' ? raw.package.entry.trim() : '';
    const bad = entryProblem(entry);
    if (bad) return { ok: false, error: bad };
    pkg = { entry };
  }
  let contains: Contained[] = ['pipes', 'queries'];
  if (raw.contains !== undefined) {
    if (!pkg) return { ok: false, error: '"contains" only goes with "package"' };
    const list = Array.isArray(raw.contains) ? raw.contains : null;
    if (!list || !list.length || list.some((c) => c !== 'pipes' && c !== 'queries')) return { ok: false, error: '"contains" must be a list of "pipes" and/or "queries"' };
    contains = [...new Set(list as Contained[])];
  }
  let shortcuts: string[] = [];
  if (raw.shortcuts !== undefined) {
    const list = Array.isArray(raw.shortcuts) ? raw.shortcuts : null;
    const bad = !list || list.find((s) => typeof s !== 'string' || !SHORT_NAME.test(s));
    if (bad !== false && bad !== undefined) return { ok: false, error: `"shortcuts" must be names of lowercase letters, digits and dashes${typeof bad === 'string' ? ` ("${bad}" is not)` : ''}` };
    shortcuts = [...new Set(list as string[])];
  }
  if (raw.icon !== undefined && (typeof raw.icon !== 'string' || !ICON_NAME.test(raw.icon))) return { ok: false, error: '"icon" must be a codicon name (lowercase letters, digits and dashes)' };
  if (raw.featured !== undefined && typeof raw.featured !== 'boolean') return { ok: false, error: '"featured" must be true or false' };
  if (raw.interactive !== undefined && typeof raw.interactive !== 'boolean') return { ok: false, error: '"interactive" must be true or false' };
  if (raw.interactive !== undefined && !run) return { ok: false, error: '"interactive" only goes with "run" (a script)' };
  if (raw.group !== undefined && (typeof raw.group !== 'string' || !raw.group.trim())) return { ok: false, error: '"group" must be a non-empty string' };
  let when: string[] | undefined;
  if (raw.when !== undefined) {
    const list = typeof raw.when === 'string' ? [raw.when] : Array.isArray(raw.when) ? raw.when : null;
    const known = new Set<string>(ACTION_CONDITIONS);
    if (!list || list.some((w) => typeof w !== 'string' || !known.has(w.trim()))) return { ok: false, error: `"when" must be a condition (${ACTION_CONDITIONS.join(', ')}) or a list of them` };
    when = parseWhen(list);
  }
  return {
    ok: true,
    manifest: {
      schema: ACTION_SCHEMA,
      summary: raw.summary.trim(),
      shortcuts,
      ...(typeof raw.icon === 'string' ? { icon: raw.icon } : {}),
      ...(typeof raw.featured === 'boolean' ? { featured: raw.featured } : {}),
      ...(typeof raw.interactive === 'boolean' ? { interactive: raw.interactive } : {}),
      ...(when ? { when } : {}),
      ...(typeof raw.group === 'string' ? { group: raw.group.trim() } : {}),
      ...(run ? { run } : {}),
      ...(pkg ? { package: pkg } : {}),
      ...(toolset ? { toolset: true } : {}),
      contains: pkg ? contains : [],
    },
  };
}

/** `script`, or what a bundle holds. */
export function kindOf(m: ActionManifest): ActionKind {
  if (m.toolset) return 'toolset';
  if (!m.package) return 'script';
  const p = m.contains.includes('pipes');
  const q = m.contains.includes('queries');
  return p && q ? 'pipes+queries' : q ? 'queries' : 'pipes';
}

/** How a menu or list describes an action: `scratch · global · script`. */
export function actionLabel(a: Pick<ScratchAction, 'scope' | 'kind'>): string {
  return `scratch · ${a.scope} · ${a.kind}`;
}

function readFolder(base: string, scope: ActionScope, parent: string[], found: ScratchAction[], problems: ActionProblem[]): void {
  let names: string[];
  try {
    names = fs.readdirSync(base).sort();
  } catch {
    return;
  }
  for (const name of names) {
    // Inside a toolset, dot folders (.git, .DS_Store) and node_modules are not tools and not worth a complaint.
    if (parent.length && (name.startsWith('.') || name === 'node_modules')) continue;
    const dir = path.join(base, name);
    try {
      // A symlinked folder could point anywhere; actions are real folders under the actions dir.
      if (!fs.lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!SHORT_NAME.test(name)) {
      problems.push({ dir, error: `"${name}" is not a usable action name (lowercase letters, digits and dashes, starting with a letter)` });
      continue;
    }
    const raw = readJson<unknown>(dir, ACTION_FILE);
    if (raw === null) {
      if (fs.existsSync(path.join(dir, ACTION_FILE))) problems.push({ dir, error: `${ACTION_FILE} is not valid JSON` });
      else if (parent.length) problems.push({ dir, error: `${ACTION_FILE} is missing (a folder in a toolset is a tool and needs one)` });
      continue;
    }
    const parsed = parseActionManifest(raw);
    if (!parsed.ok) {
      problems.push({ dir, error: parsed.error });
      continue;
    }
    const at = [...parent, name];
    // `parent.length + 1` toolsets deep is this one: refuse the one that would nest too far.
    if (parsed.manifest.toolset && at.length > MAX_TOOLSET_DEPTH) {
      problems.push({ dir, error: `toolsets nest at most ${MAX_TOOLSET_DEPTH} deep` });
      continue;
    }
    const real = fs.realpathSync(dir);
    const action: ScratchAction = { name, dir: real, scope, kind: kindOf(parsed.manifest), manifest: parsed.manifest, path: at, children: [] };
    if (parsed.manifest.toolset) readFolder(real, scope, at, action.children, problems);
    found.push(action);
  }
}

/**
 * Every scratch action: the repo's first, then the global ones whose name the repo does not use.
 * `problems` lists folders that were skipped. Nothing here imports or runs an action.
 */
export function scanScratchActions(repoRoot?: string): { actions: ScratchAction[]; problems: ActionProblem[] } {
  const repoList: ScratchAction[] = [];
  const globalList: ScratchAction[] = [];
  const problems: ActionProblem[] = [];
  const repoBase = actionsDir('repo', repoRoot);
  if (repoBase) readFolder(repoBase, 'repo', [], repoList, problems);
  readFolder(actionsDir('global')!, 'global', [], globalList, problems);
  const taken = new Set(repoList.map((a) => a.name));
  return { actions: [...repoList, ...globalList.filter((a) => !taken.has(a.name))], problems };
}

export function listScratchActions(repoRoot?: string): ScratchAction[] {
  return scanScratchActions(repoRoot).actions;
}

/** Every action in the list and, below each toolset, its tools, depth first. */
export function flattenActions(list: readonly ScratchAction[]): ScratchAction[] {
  const out: ScratchAction[] = [];
  const walk = (items: readonly ScratchAction[]): void => {
    for (const a of items) {
      out.push(a);
      walk(a.children);
    }
  };
  walk(list);
  return out;
}

/** The action at `path` (`['etl', 'fetch']`), or undefined. The first name is a top-level action's own name. */
export function findScratchPath(path: readonly string[], repoRoot?: string): ScratchAction | undefined {
  let level: readonly ScratchAction[] = listScratchActions(repoRoot);
  let found: ScratchAction | undefined;
  for (const name of path) {
    found = level.find((a) => a.name === name);
    if (!found) return undefined;
    level = found.children;
  }
  return found;
}

/**
 * An action by its name or one of its shortcut names (its own name wins over another action's shortcut). A
 * name is a top-level action; a shortcut may belong to a tool inside a toolset, and gives that tool.
 */
export function findScratchAction(name: string, repoRoot?: string): ScratchAction | undefined {
  const list = listScratchActions(repoRoot);
  return list.find((a) => a.name === name) ?? flattenActions(list).find((a) => a.manifest.shortcuts.includes(name));
}

/** `etl/fetch` or `etl` as a path of names, or null when a part is not a name. */
export function parseActionRef(ref: string): string[] | null {
  const parts = ref.split('/');
  return parts.length > 0 && parts.length <= MAX_TOOLSET_DEPTH + 1 && parts.every((p) => SHORT_NAME.test(p)) ? parts : null;
}

/** Write `action.json` atomically (temp file, then rename). Creates the folder. */
export function writeActionManifest(dir: string, manifest: ActionManifest): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ACTION_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  const { schema: _schema, contains, ...rest } = manifest;
  const doc = { schema: ACTION_SCHEMA, ...rest, ...(manifest.package ? { contains } : {}), ...(manifest.shortcuts.length ? {} : { shortcuts: undefined }) };
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
