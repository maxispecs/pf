import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { interactive, readJson } from '@pulpfixer/kit/util';
import {
  BUILD_DIR,
  browserDataDirs,
  checkBuild,
  extensionPaths,
  fetchBuild,
  listFiles,
  loadedInBrowsersAt,
  stageExtension,
  stagedVersionOf,
  type ExtensionSpec,
  type FetchedBuild,
} from './chromeext.js';

/**
 * Custom Chrome extensions: a Chrome extension of your own (a standalone repo, or a `@pf-ext/<name>` package on the
 * registry) that pf stages, keeps current and shows, the way it does Likey and the Chrome bridge. The list is
 * `~/.pf/chrome/custom.json` (0600, atomic; a malformed file is an error and is never replaced):
 * `{ "schema": 1, "extensions": [{ "name", "source": { "dir" } | { "package" } }] }`.
 *
 * What pf does is what `chromeext.ts` does for every extension: copy the build into the stable folder
 * `~/.pf/chrome/<name>/extension` (the one to pick in Load unpacked), and read each browser profile's own
 * preferences, read-only, to see whether that folder is loaded. A browser cannot be told to install an extension,
 * so loading it stays one step in Chrome. pf never builds a `dir` source (it asks you to) and never registers a
 * native messaging host for a custom extension: it brings its own.
 *
 * An entry named `likey` takes over the folder of the built-in `likey` suite feature, which then steps aside
 * (`replacesLikey`): Chrome keeps pointing at the same folder, so a reload is all it takes.
 */
export const CUSTOM_SCHEMA = 1;
/** The only package scope a custom extension may come from. */
export const CUSTOM_SCOPE = '@pf-ext';
/** The custom extension that takes over the built-in `likey` feature's folder. */
export const LIKEY_NAME = 'likey';
/** Folders under `~/.pf/chrome` that belong to something else. */
const RESERVED_NAMES: readonly string[] = ['bridge', 'custom'];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PACKAGE_RE = /^@pf-ext\/[a-z0-9][a-z0-9._-]{0,99}$/;
const SRC_SCAN_LIMIT = 5000;

export type CustomSource = { dir: string } | { package: string };

export interface CustomExtension {
  name: string;
  source: CustomSource;
}

export const customFile = (): string => path.join(pfHome(), 'chrome', 'custom.json');

/** Why `name` cannot name a custom extension, or null. */
export function nameProblem(name: string): string | null {
  if (!NAME_RE.test(name)) return `"${name}" is not a name (lowercase letters, digits and dashes, starting with a letter or digit, at most 40 characters)`;
  if (RESERVED_NAMES.includes(name)) return `"${name}" is used by pf itself`;
  return null;
}

/** Why `pkg` is not a package a custom extension may come from, or null. */
export const packageProblem = (pkg: string): string | null => (PACKAGE_RE.test(pkg) ? null : `"${pkg}" is not an extension package (${CUSTOM_SCOPE}/<name>)`);

/** One entry from the file, checked. Returns the entry or why not. */
function parseEntry(raw: unknown): CustomExtension | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'an extension entry is not an object';
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== 'string') return 'an extension entry has no name';
  const bad = nameProblem(o.name);
  if (bad) return bad;
  const s = o.source;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return `${o.name}: "source" must be { "dir" } or { "package" }`;
  const src = s as Record<string, unknown>;
  const keys = Object.keys(src);
  if (keys.length !== 1) return `${o.name}: "source" must have exactly one of "dir" or "package"`;
  if (typeof src.dir === 'string') {
    if (!path.isAbsolute(src.dir)) return `${o.name}: "dir" must be an absolute path`;
    return { name: o.name, source: { dir: src.dir } };
  }
  if (typeof src.package === 'string') {
    const problem = packageProblem(src.package);
    return problem ? `${o.name}: ${problem}` : { name: o.name, source: { package: src.package } };
  }
  return `${o.name}: "source" must be { "dir" } or { "package" }`;
}

/** The registered extensions. A missing file is an empty list; a malformed one is an error (and is never replaced). */
export function readCustom(): { extensions: CustomExtension[] } | { error: string } {
  const file = customFile();
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { extensions: [] };
    return { error: `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { error: `${file} is not valid JSON (fix or remove it: pf will not overwrite it)` };
  }
  const o = doc as { schema?: unknown; extensions?: unknown } | null;
  if (!o || typeof o !== 'object' || o.schema !== CUSTOM_SCHEMA || !Array.isArray(o.extensions)) {
    return { error: `${file} is not a custom extensions file (expected { "schema": ${CUSTOM_SCHEMA}, "extensions": [...] })` };
  }
  const extensions: CustomExtension[] = [];
  for (const raw of o.extensions) {
    const got = parseEntry(raw);
    if (typeof got === 'string') return { error: `${file}: ${got}` };
    if (extensions.some((x) => x.name === got.name)) return { error: `${file}: "${got.name}" is listed twice` };
    extensions.push(got);
  }
  return { extensions };
}

/** Save the list (atomic, 0600). Returns an error message, or null. */
export function writeCustom(extensions: CustomExtension[]): string | null {
  const file = customFile();
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({ schema: CUSTOM_SCHEMA, extensions }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    return `could not save ${file}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** True when a custom extension named `likey` is registered: the built-in `likey` feature steps aside. */
export function replacesLikey(): boolean {
  const got = readCustom();
  return 'extensions' in got && got.extensions.some((x) => x.name === LIKEY_NAME);
}

// ---- spec and build ---------------------------------------------------------------------------------------

/** The `ExtensionSpec` of an entry: no host fields, the stable folder `~/.pf/chrome/<name>`. */
export function specOf(entry: CustomExtension): ExtensionSpec {
  return {
    label: entry.name,
    pkg: 'package' in entry.source ? entry.source.package : entry.source.dir,
    folder: entry.name,
    sourceEnv: `PF_EXT_${entry.name.toUpperCase().replace(/-/g, '_')}_SOURCE`,
  };
}

/** Where the entry's source comes from, for messages. */
export const describeSource = (entry: CustomExtension): string => ('package' in entry.source ? entry.source.package : shortHome(entry.source.dir));

/** The stable folder to pick in Load unpacked. */
export const customExtensionPath = (name: string): string => extensionPaths({ label: name, pkg: name, folder: name, sourceEnv: '' }).extension;

/** The newest modification time under each folder's `src`, or null when there is none (bounded, no symlinks followed). */
function newestSource(dirs: string[]): number | null {
  let newest: number | null = null;
  let seen = 0;
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (seen > SRC_SCAN_LIMIT) return;
      const full = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'node_modules') walk(full);
      else if (e.isFile()) {
        seen++;
        const t = fs.statSync(full).mtimeMs;
        if (newest === null || t > newest) newest = t;
      }
    }
  };
  for (const dir of dirs) walk(path.join(dir, 'src'));
  return newest;
}

/** Is `rel` a relative path of plain segments (`dist/extension`, `apps/chrome-ext/dist/extension`)? */
const isPlainRelative = (rel: string): boolean =>
  rel.length > 0 && rel.length <= 200 && !rel.includes('\\') && !path.posix.isAbsolute(rel) && rel.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** The folders between `build` and `root` (both included) that hold a `package.json`: whose `src` the build comes from. */
function packageFolders(root: string, build: string): string[] {
  const found: string[] = [];
  for (let d = path.dirname(build); d.startsWith(root); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'package.json'))) found.push(d);
    if (d === root) break;
  }
  return found;
}

/**
 * The build of a `dir` source: the folder its `package.json` names in `pf.chromeExtension.dir` (`dist/extension`, or
 * a path inside the repo such as `apps/chrome-ext/dist/extension` for a monorepo; it must stay inside it). pf never
 * builds it. `note` warns when a `src` of the repo or of the package that holds the build is newer.
 */
export function readDirBuild(dir: string): FetchedBuild | { error: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch {
    return { error: `${shortHome(dir)} does not exist` };
  }
  if (!stat.isDirectory()) return { error: `${shortHome(dir)} is not a folder` };
  const pkg = readJson<{ pf?: { chromeExtension?: { dir?: unknown } } }>(dir, 'package.json');
  if (!pkg) return { error: `${shortHome(dir)} has no package.json` };
  const declared = pkg.pf?.chromeExtension?.dir;
  if (typeof declared !== 'string') return { error: `${shortHome(dir)}/package.json does not say where its build is ("pf.chromeExtension.dir": "${BUILD_DIR}")` };
  if (!isPlainRelative(declared)) return { error: `${shortHome(dir)}/package.json: "pf.chromeExtension.dir" must be a relative path inside the folder (like "${BUILD_DIR}"), not "${declared}"` };
  const build = path.join(dir, ...declared.split('/'));
  if (!fs.existsSync(build)) return { error: `${shortHome(dir)} has no ${declared}: build it first (pnpm build)` };
  const realRoot = fs.realpathSync(dir);
  const realBuild = fs.realpathSync(build);
  if (!realBuild.startsWith(realRoot + path.sep)) return { error: `${shortHome(build)} leads outside ${shortHome(dir)}` };
  const checked = checkBuild(build);
  if (typeof checked === 'string') return { error: `${shortHome(build)} is unusable: ${checked}` };
  let note: string | undefined;
  const src = newestSource([...new Set([dir, ...packageFolders(dir, build)])]);
  const built = fs.statSync(path.join(build, 'manifest.json')).mtimeMs;
  if (src !== null && src > built) note = `the sources in ${shortHome(dir)} are newer than ${declared}: rebuild it (pnpm build)`;
  return { dir: build, version: checked.version, source: 'local', ...(note ? { note } : {}) };
}

/** The build of an entry: its folder's `dist/extension`, or the package from the registry (`offline`: the cached copy). */
export function fetchCustom(entry: CustomExtension, opts: { offline?: boolean } = {}): FetchedBuild | { error: string } {
  if ('dir' in entry.source) return readDirBuild(entry.source.dir);
  return fetchBuild(specOf(entry), opts);
}

/** A digest of every file's name and content: two builds with the same version can still differ (a `dir` source is rebuilt in place). */
export function buildDigest(dir: string): string | null {
  const files = listFiles(dir);
  if (typeof files === 'string') return null;
  const h = createHash('sha256');
  try {
    for (const rel of [...files].sort()) {
      h.update(rel).update('\0').update(fs.readFileSync(path.join(dir, rel))).update('\0');
    }
  } catch {
    return null;
  }
  return h.digest('hex');
}

/** Is the staged copy of `entry` the same as `build`? */
function staged(entry: CustomExtension, build: FetchedBuild): { have: string | null; same: boolean } {
  const spec = specOf(entry);
  const have = stagedVersionOf(spec);
  if (have === null) return { have, same: false };
  if (have !== build.version) return { have, same: false };
  const a = buildDigest(build.dir);
  const b = buildDigest(extensionPaths(spec).extension);
  return { have, same: a !== null && a === b };
}

// ---- status -----------------------------------------------------------------------------------------------

export interface CustomStatus {
  entry: CustomExtension;
  state: 'on' | 'partial' | 'off';
  version: string | null;
  loadedIn: string[];
  detail: string;
}

/** Where one custom extension stands. Reads files and the browsers' preferences; no network. */
export function customStatus(entry: CustomExtension, dirs: string[] = browserDataDirs()): CustomStatus {
  const spec = specOf(entry);
  const version = stagedVersionOf(spec);
  const where = describeSource(entry);
  const folder = shortHome(extensionPaths(spec).extension);
  if (!version) return { entry, state: 'off', version: null, loadedIn: [], detail: `from ${where}: nothing staged in ${folder} yet (pf suite ext update)` };
  const loaded = loadedInBrowsersAt(extensionPaths(spec).extension, dirs);
  if (loaded.loadedIn.length) return { entry, state: 'on', version, loadedIn: loaded.loadedIn, detail: `v${version} from ${where}, loaded in ${loaded.loadedIn.join(', ')}` };
  if (!loaded.checked) return { entry, state: 'on', version, loadedIn: [], detail: `v${version} from ${where}, ready in ${folder} (no browser profile found to check)` };
  return { entry, state: 'partial', version, loadedIn: [], detail: `v${version} from ${where}, ready in ${folder}, not loaded in a browser yet: chrome://extensions, Load unpacked` };
}

/** Every registered extension's status; an unreadable list is an error. */
export function customStatuses(dirs?: string[]): CustomStatus[] | { error: string } {
  const got = readCustom();
  if ('error' in got) return got;
  return got.extensions.map((e) => customStatus(e, dirs));
}

// ---- add, remove, update ----------------------------------------------------------------------------------

const say = (text: string): void => {
  process.stdout.write(text + '\n');
};
const fail = (message: string, hint?: string): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  if (hint) process.stderr.write(`  ${out().dim(hint)}\n`);
  return 1;
};

function nextSteps(name: string): string[] {
  const c = out();
  const extension = customExtensionPath(name);
  return [
    `  next      ${c.bold('load it once')}: open ${c.bold('chrome://extensions')}, turn on ${c.bold('Developer mode')}, choose ${c.bold('Load unpacked')} and pick`,
    `            ${c.bold(shortHome(extension))}`,
    `            after a pf update, press the reload arrow on its card`,
  ];
}

/** `pf suite ext add`: show what it does, confirm, stage the build, save the entry. Returns the exit code. */
export async function addCustom(entry: CustomExtension, opts: { yes?: boolean; dryRun?: boolean; offline?: boolean } = {}): Promise<number> {
  const c = out();
  const bad = nameProblem(entry.name) ?? ('package' in entry.source ? packageProblem(entry.source.package) : null);
  if (bad) return fail(bad);
  const list = readCustom();
  if ('error' in list) return fail(list.error);
  const spec = specOf(entry);
  const previous = list.extensions.find((x) => x.name === entry.name);
  const extension = extensionPaths(spec).extension;

  say(c.bold(`Custom Chrome extension ${entry.name}`));
  say(`  source    ${c.bold(describeSource(entry))}${'dir' in entry.source ? c.dim(' (the build its package.json names; pf does not build it)') : c.dim(' (the latest version on the registry)')}`);
  say(`  copies    the build to ${c.bold(shortHome(extension))} ${c.dim('(kept current by pf update)')}`);
  say(`  records   ${c.dim('the entry in ' + shortHome(customFile()))}`);
  say(`  note      pf registers no native messaging host for it: the extension brings its own. Chrome cannot be told to load it: that is one step in Chrome (below)`);
  if (previous) say(`  replaces  ${c.dim(`the entry ${entry.name} (was ${describeSource(previous)})`)}`);
  if (entry.name === LIKEY_NAME) say(`  likey     ${c.dim("takes over the built-in likey feature's folder: Chrome keeps pointing at it, so a reload is all it needs. The built-in registry copy stops updating")}`);

  const got = fetchCustom(entry, { offline: opts.offline ?? false });
  if ('error' in got) return fail(got.error);
  if (got.note) process.stderr.write(`${badgeLabel('warning', err())} ${got.note}\n`);
  say(`  build     ${c.bold(`v${got.version}`)} ${c.dim(`(${got.source})`)}`);
  if (opts.dryRun) {
    for (const line of nextSteps(entry.name)) say(line);
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return fail('no terminal to confirm in', 'pass --yes');
    if (!(await confirm(`Set up ${entry.name}?`, true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  const before = stagedVersionOf(spec);
  const problem = stageExtension(spec, got.dir);
  if (problem) return fail(problem);
  const saved = writeCustom([...list.extensions.filter((x) => x.name !== entry.name), entry]);
  if (saved) return fail(saved);
  say(`${c.green('✔')} ${entry.name} v${got.version} is ready in ${shortHome(extension)}${before && before !== got.version ? c.dim(` (was v${before})`) : ''}`);
  const loaded = loadedInBrowsersAt(extension);
  if (loaded.loadedIn.length) {
    say(`  ${c.dim(`already loaded in ${loaded.loadedIn.join(', ')}: press the reload arrow on its card at chrome://extensions`)}`);
    return 0;
  }
  for (const line of nextSteps(entry.name)) say(line);
  return 0;
}

/** `pf suite ext remove`: forget the entry. The staged copy stays (Chrome may have it loaded). Returns the exit code. */
export async function removeCustom(name: string, opts: { yes?: boolean; dryRun?: boolean } = {}): Promise<number> {
  const c = out();
  const list = readCustom();
  if ('error' in list) return fail(list.error);
  const entry = list.extensions.find((x) => x.name === name);
  if (!entry) return fail(`no custom extension "${name}"`, list.extensions.length ? `registered: ${list.extensions.map((x) => x.name).join(', ')}` : 'none registered: pf suite ext add');
  const where = shortHome(customExtensionPath(name));
  say(c.bold(`Remove custom extension ${name}`));
  say(`  forgets   ${c.dim(`the entry (${describeSource(entry)}) in ${shortHome(customFile())}; pf update stops refreshing it`)}`);
  say(`  keeps     ${c.dim(`the staged copy in ${where}: remove the extension in chrome://extensions, then delete the folder if you like`)}`);
  if (name === LIKEY_NAME) say(`  likey     ${c.dim('the built-in likey feature (if it is on) takes the folder back on the next pf update')}`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return fail('no terminal to confirm in', 'pass --yes');
    if (!(await confirm(`Forget ${name}?`, false))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  const saved = writeCustom(list.extensions.filter((x) => x.name !== name));
  if (saved) return fail(saved);
  say(`${c.green('✔')} ${name} forgotten`);
  return 0;
}

/**
 * What `updateLikey` does when the registry's `@pulpfixer/ext-chrome-likey` says it moved (`pf.chromeExtension.replacedBy`):
 * register the custom extension `likey` from the package it names and stage that build into the same folder, so the
 * next update (and every one after) comes from there. `done` = switched, `reported` = `check` / `dryRun` said what
 * would happen, `skipped` = nothing to do (no valid marker, or a `likey` entry already exists: `updateCustom` keeps
 * it), `failed` = the move could not be made (a warning says why; the caller carries on with the registry copy, and
 * no entry is written, so nothing is half switched). Only a `@pf-ext/<name>` package is accepted.
 */
export function handOverLikey(replacedBy: unknown, opts: { check?: boolean; dryRun?: boolean; offline?: boolean } = {}): 'done' | 'reported' | 'skipped' | 'failed' {
  if (typeof replacedBy !== 'string' || packageProblem(replacedBy)) return 'skipped';
  const r = reporter(out());
  const list = readCustom();
  if ('error' in list) {
    r.warn(`Likey moved to ${replacedBy}, but ${list.error}`);
    return 'failed';
  }
  if (list.extensions.some((x) => x.name === LIKEY_NAME)) return 'skipped';
  const entry: CustomExtension = { name: LIKEY_NAME, source: { package: replacedBy } };
  const got = fetchCustom(entry, { offline: opts.offline ?? false });
  if ('error' in got) {
    r.warn(`Likey moved to ${replacedBy}, but ${got.error}: keeping the current build`);
    return 'failed';
  }
  if (got.note) r.warn(`${replacedBy}: ${got.note}`);
  const have = stagedVersionOf(specOf(entry));
  const change = `${replacedBy} v${got.version}${have ? ` (was v${have})` : ''}`;
  if (opts.check) {
    r.info(`Likey moved: pf update switches it to ${change}`);
    return 'reported';
  }
  if (opts.dryRun) {
    r.info(`would switch Likey to ${change} and register it as the custom extension likey`);
    return 'reported';
  }
  const problem = stageExtension(specOf(entry), got.dir);
  if (problem) {
    r.warn(`Likey moved to ${replacedBy}, but ${problem}: keeping the current build`);
    return 'failed';
  }
  const saved = writeCustom([...list.extensions, entry]);
  if (saved) {
    r.warn(`Likey moved to ${replacedBy}, but ${saved}: keeping the current build`);
    return 'failed';
  }
  r.ok(`Likey now comes from ${change} (press the reload arrow on its card at chrome://extensions; pf suite ext remove likey undoes this)`);
  return 'done';
}

/**
 * The custom extensions step of `pf update` (and `pf suite ext update`): stage a build that differs from the staged
 * one (a `dir` source is compared by content too, because it is rebuilt in place). Never registers anything new.
 * An unreachable registry or an unbuilt checkout is a warning, not a failed update. `check` only reports.
 */
export async function updateCustom(opts: { check?: boolean; dryRun?: boolean; offline?: boolean } = {}): Promise<number> {
  const list = readCustom();
  if ('error' in list) {
    reporter(out()).warn(`custom extensions: ${list.error}`);
    return 0;
  }
  if (!list.extensions.length) return 0;
  const r = reporter(out());
  let fails = 0;
  for (const entry of list.extensions) {
    const got = fetchCustom(entry, { offline: opts.offline ?? false });
    if ('error' in got) {
      r.warn(`${entry.name}: ${got.error}`);
      continue;
    }
    if (got.note) r.warn(`${entry.name}: ${got.note}`);
    const { have, same } = staged(entry, got);
    if (same) {
      r.ok(`${entry.name} is current (v${got.version})`);
      continue;
    }
    const change = have && have !== got.version ? `v${have} -> v${got.version}` : have ? `v${got.version} (rebuilt)` : `v${got.version}`;
    if (opts.check) {
      r.info(`${entry.name} ${change} is available: pf update stages it`);
      continue;
    }
    if (opts.dryRun) {
      r.info(`would stage ${entry.name} ${change} in ${shortHome(customExtensionPath(entry.name))}`);
      continue;
    }
    const problem = stageExtension(specOf(entry), got.dir);
    if (problem) {
      r.fail(`${entry.name}: ${problem}`);
      fails++;
    } else r.ok(`updated ${entry.name} ${change} (press the reload arrow on its card at chrome://extensions)`);
  }
  return fails ? 1 : 0;
}
