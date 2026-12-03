import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { capture } from '@pulpfixer/kit/exec';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { compareVersions, interactive, readJson } from '@pulpfixer/kit/util';
import { chromeInstalled } from './chromefeature.js';
import { ensurePresetsDir, installArgv, npmError, presetsDir } from './presets.js';
import { featureRecorded, recordEnabled, suiteStatePath } from './suitestate.js';
import type { SuiteFeature } from './suitefile.js';

/**
 * The `likey` suite feature: Likey, the Chrome extension in `@pulpfixer/ext-chrome-likey`. A browser will not let
 * another program install an extension for you (a CRX needs the Web Store, an unpacked folder has to be picked in
 * `chrome://extensions`), so this feature does what pf can: it fetches the latest build into a stable folder
 * (`~/.pf/chrome/likey/extension`), records that you want it, keeps that folder current on `pf update`, and tells
 * you (and, in a terminal, shows you) the one step left: Load unpacked. Whether a Chrome profile has loaded it is
 * read from the browser's own preferences, read-only.
 */
export const LIKEY_FEATURE = 'likey';
export const LIKEY_PACKAGE = '@pulpfixer/ext-chrome-likey';
/** Where the build sits inside the package. A package says so in `pf.chromeExtension.dir`; only this value is accepted. */
export const LIKEY_BUILD_DIR = 'dist/extension';

const MAX_FILES = 200;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PREFS_BYTES = 30 * 1024 * 1024;

/** The folder to pick in Load unpacked. Stable across updates, so Chrome keeps pointing at it. */
export const likeyPaths = (): { root: string; extension: string } => {
  const root = path.join(pfHome(), 'chrome', 'likey');
  return { root, extension: path.join(root, 'extension') };
};

// ---- the build -------------------------------------------------------------------------------------------

export interface LikeyBuild {
  name: string;
  version: string;
}

/** Check a folder holds a Manifest V3 extension (and the service worker it names). Returns its name and version, or why not. */
export function checkBuild(dir: string): LikeyBuild | string {
  const manifest = readJson<{ manifest_version?: unknown; name?: unknown; version?: unknown; background?: { service_worker?: unknown } }>(dir, 'manifest.json');
  if (!manifest) return 'manifest.json is missing or not valid JSON';
  if (manifest.manifest_version !== 3) return 'manifest.json is not a Manifest V3 extension';
  if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') return 'manifest.json needs a name and a version';
  const worker = manifest.background?.service_worker;
  if (typeof worker === 'string') {
    const file = path.resolve(dir, worker);
    if (!file.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(file)) return `the service worker ${worker} is missing`;
  }
  return { name: manifest.name, version: manifest.version };
}

/** The version of the build staged for Chrome, or null when there is none (or it is damaged). */
export function stagedVersion(): string | null {
  const checked = checkBuild(likeyPaths().extension);
  return typeof checked === 'string' ? null : checked.version;
}

export interface FetchedLikey {
  dir: string;
  version: string;
  /** `registry` for a fresh install, `cache` for the copy on disk, `local` for `PF_LIKEY_SOURCE` (a checkout's build). */
  source: 'registry' | 'cache' | 'local';
  note?: string;
}

/** Where the package sits in the presets prefix, and its build inside. */
const packageDir = (): string => path.join(presetsDir(), 'node_modules', ...LIKEY_PACKAGE.split('/'));

function readPackageBuild(): { dir: string; version: string } | string | null {
  const root = packageDir();
  const pkg = readJson<{ version?: string; pf?: { chromeExtension?: { dir?: unknown } } }>(root, 'package.json');
  if (!pkg) return null;
  const declared = pkg.pf?.chromeExtension?.dir;
  if (declared !== LIKEY_BUILD_DIR) return `${LIKEY_PACKAGE} v${pkg.version ?? '?'} does not say where its build is ("pf.chromeExtension.dir": "${LIKEY_BUILD_DIR}")`;
  const dir = path.join(root, ...LIKEY_BUILD_DIR.split('/'));
  const checked = checkBuild(dir);
  if (typeof checked === 'string') return `${LIKEY_PACKAGE} v${pkg.version ?? '?'} is unusable: ${checked}`;
  return { dir, version: checked.version };
}

/**
 * Get the build: `PF_LIKEY_SOURCE` (a folder, for a checkout or tests) if set, else install `@latest` from the
 * registry into the presets prefix, or with `offline` (or no registry) use the copy fetched last time.
 */
export function fetchLikey(opts: { offline?: boolean } = {}): FetchedLikey | { error: string } {
  const local = process.env.PF_LIKEY_SOURCE;
  if (local) {
    const checked = checkBuild(local);
    return typeof checked === 'string' ? { error: `PF_LIKEY_SOURCE ${local}: ${checked}` } : { dir: path.resolve(local), version: checked.version, source: 'local' };
  }
  const useCache = (note?: string): FetchedLikey | { error: string } => {
    const have = readPackageBuild();
    if (have === null) return { error: note ? `${note}, and no copy of ${LIKEY_PACKAGE} is cached yet` : `${LIKEY_PACKAGE} is not cached yet: run without --offline once` };
    if (typeof have === 'string') return { error: have };
    return { ...have, source: 'cache', ...(note ? { note } : {}) };
  };
  if (opts.offline) return useCache();

  const r = capture(installArgv(LIKEY_PACKAGE), { cwd: ensurePresetsDir(), timeout: 120_000 });
  if (!r.ok) {
    const reason = npmError(r.stderr);
    if (/E404|404/.test(reason)) return { error: `no ${LIKEY_PACKAGE} on the registry (publish it first: pnpm release)` };
    return useCache(`could not reach the registry (${reason})`);
  }
  const now = readPackageBuild();
  if (now === null) return { error: `${LIKEY_PACKAGE} installed but holds no package.json` };
  if (typeof now === 'string') return { error: now };
  return { ...now, source: 'registry' };
}

// ---- staging ---------------------------------------------------------------------------------------------

/** Every file of a build as relative paths. Refuses a symlink or anything that is not a plain file or folder: Chrome would follow it. */
function listFiles(dir: string): string[] | string {
  const files: string[] = [];
  let bytes = 0;
  const walk = (rel: string): string | null => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        const bad = walk(next);
        if (bad) return bad;
      } else if (entry.isFile()) {
        files.push(next);
        bytes += fs.statSync(path.join(dir, next)).size;
        if (files.length > MAX_FILES || bytes > MAX_BYTES) return 'the build is much larger than expected';
      } else return `${next} is not a plain file`;
    }
    return null;
  };
  try {
    const bad = walk('');
    return bad ?? files;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Copy `source` to the stable folder: built next to it and swapped in, so Chrome never sees half a build. Returns an error message, or null. */
export function stageBuild(source: string): string | null {
  const { root, extension } = likeyPaths();
  const files = listFiles(source);
  if (typeof files === 'string') return `cannot copy the build: ${files}`;
  const fresh = `${extension}.new`;
  const old = `${extension}.old`;
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.rmSync(fresh, { recursive: true, force: true });
    for (const rel of files) {
      const to = path.join(fresh, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(source, rel), to);
    }
    const checked = checkBuild(fresh);
    if (typeof checked === 'string') throw new Error(checked);
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(extension)) fs.renameSync(extension, old);
    fs.renameSync(fresh, extension);
    fs.rmSync(old, { recursive: true, force: true });
    return null;
  } catch (e) {
    fs.rmSync(fresh, { recursive: true, force: true });
    if (!fs.existsSync(extension) && fs.existsSync(old)) {
      try {
        fs.renameSync(old, extension); // put the previous build back
      } catch {
        // leave it for the next run
      }
    }
    return `could not stage the build in ${extension}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---- is it loaded in a browser ---------------------------------------------------------------------------

/** User-data folders of the Chromium browsers that can load the extension. `PF_CHROME_DIR` (also read by the Chrome plugin) replaces the list. */
export function browserDataDirs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (env.PF_CHROME_DIR !== undefined) return env.PF_CHROME_DIR ? [env.PF_CHROME_DIR] : [];
  const home = os.homedir();
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return ['Google/Chrome', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge'].map((d) => path.join(base, d));
  }
  if (platform === 'linux') {
    const base = path.join(home, '.config');
    return ['google-chrome', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge'].map((d) => path.join(base, d));
  }
  return [];
}

export interface LoadedState {
  /** At least one browser profile folder exists, so there is something to look in. */
  checked: boolean;
  /** `Chrome: Default`, `Brave-Browser: Profile 2`: where the extension folder is loaded. */
  loadedIn: string[];
}

/** Does this preferences object list an unpacked extension (location 4) whose path is `dir`? */
export function listsUnpacked(prefs: unknown, dir: string): boolean {
  const settings = (prefs as { extensions?: { settings?: unknown } } | null)?.extensions?.settings;
  if (!settings || typeof settings !== 'object') return false;
  const want = realish(dir);
  return Object.values(settings as Record<string, unknown>).some((v) => {
    const e = v as { location?: unknown; path?: unknown } | null;
    return !!e && e.location === 4 && typeof e.path === 'string' && realish(e.path) === want;
  });
}

const realish = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Read-only look at each browser profile's `Secure Preferences` and `Preferences` for the staged folder. */
export function loadedInBrowsers(dirs: string[] = browserDataDirs(), extension: string = likeyPaths().extension): LoadedState {
  let checked = false;
  const loadedIn: string[] = [];
  for (const dir of dirs) {
    let profiles: string[];
    try {
      profiles = fs.readdirSync(dir).filter((n) => n === 'Default' || /^Profile \d+$/.test(n));
    } catch {
      continue;
    }
    const browser = path.basename(dir).replace(/^.*\//, '');
    for (const profile of profiles) {
      checked = true;
      for (const file of ['Secure Preferences', 'Preferences']) {
        const full = path.join(dir, profile, file);
        try {
          if (fs.statSync(full).size > MAX_PREFS_BYTES) continue;
          if (listsUnpacked(JSON.parse(fs.readFileSync(full, 'utf8')), extension)) {
            loadedIn.push(`${browser}: ${profile}`);
            break;
          }
        } catch {
          // no such file, or Chrome is writing it: try the next
        }
      }
    }
  }
  return { checked, loadedIn };
}

// ---- status, enable, update ------------------------------------------------------------------------------

export function likeyFeatureStatus(feature: SuiteFeature): { feature: SuiteFeature; state: 'on' | 'partial' | 'off' | 'unavailable'; detail: string } {
  const { extension } = likeyPaths();
  const recorded = featureRecorded(LIKEY_FEATURE);
  const where = shortHome(extension);
  if (!recorded) {
    const dirs = browserDataDirs();
    if (!dirs.some((d) => fs.existsSync(d)) && !chromeInstalled()) return { feature, state: 'unavailable', detail: 'Chrome (or another Chromium browser) not found here' };
    return { feature, state: 'off', detail: 'not set up: pf suite enable likey' };
  }
  const version = stagedVersion();
  if (!version) return { feature, state: 'partial', detail: `turned on, but ${where} holds no build: pf suite enable likey` };
  const loaded = loadedInBrowsers();
  if (loaded.loadedIn.length) return { feature, state: 'on', detail: `v${version} loaded in ${loaded.loadedIn.join(', ')}` };
  if (!loaded.checked) return { feature, state: 'on', detail: `v${version} ready in ${where} (no browser profile found to check)` };
  return { feature, state: 'partial', detail: `v${version} ready in ${where}, not loaded in a browser yet: chrome://extensions, Load unpacked` };
}

/** The steps left once the folder is staged. */
function nextSteps(c: ReturnType<typeof out>, extension: string): string[] {
  return [
    `  next      ${c.bold('load it once')}: open ${c.bold('chrome://extensions')}, turn on ${c.bold('Developer mode')}, choose ${c.bold('Load unpacked')} and pick`,
    `            ${c.bold(shortHome(extension))}`,
    `            after a pf update, press the reload arrow on the Likey card`,
  ];
}

/** Open the folder in Finder and Chrome's extensions page. Fixed argv, no shell; macOS only. */
function openForLoading(extension: string): void {
  if (process.platform !== 'darwin') return;
  capture(['open', extension], { timeout: 10_000 });
  if (chromeInstalled()) capture(['open', '-a', 'Google Chrome', 'chrome://extensions'], { timeout: 10_000 });
}

/** `pf suite enable likey`: show what it does, confirm, fetch and stage the build, record it. Returns the exit code. */
export async function enableLikey(feature: SuiteFeature, opts: { yes?: boolean; dryRun?: boolean; offline?: boolean } = {}): Promise<number> {
  const c = out();
  const say = (text: string): void => {
    process.stdout.write(text + '\n');
  };
  const fail = (message: string, hint?: string): number => {
    process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
    if (hint) process.stderr.write(`  ${c.dim(hint)}\n`);
    return 1;
  };
  const { extension } = likeyPaths();

  say(c.bold('Likey (Chrome extension)'));
  say(`  does      saves a page or a selection from any site; its page lists them newest first`);
  say(`  copies    the latest ${c.dim(LIKEY_PACKAGE)} build to ${c.bold(shortHome(extension))} ${c.dim('(kept current by pf update)')}`);
  say(`  records   ${c.dim('that it is on, in ' + shortHome(suiteStatePath()))}`);
  say(`  note      pf cannot install an extension into Chrome for you: loading it is one step in Chrome (below)`);
  if (opts.dryRun) {
    for (const line of nextSteps(c, extension)) say(line);
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return fail('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Set up Likey?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  const got = fetchLikey({ offline: opts.offline ?? false });
  if ('error' in got) return fail(got.error);
  if (got.note) process.stderr.write(`${badgeLabel('warning', err())} ${got.note}: using the cached copy\n`);
  const before = stagedVersion();
  const problem = stageBuild(got.dir);
  if (problem) return fail(problem);
  const saved = recordEnabled(feature.id, null, got.version);
  if (saved) return fail(saved);
  say(`${c.green('✔')} Likey v${got.version} is ready in ${shortHome(extension)}${before && before !== got.version ? c.dim(` (was v${before})`) : ''}`);

  const loaded = loadedInBrowsers();
  if (loaded.loadedIn.length) {
    say(`  ${c.dim(`already loaded in ${loaded.loadedIn.join(', ')}: press the reload arrow on its card at chrome://extensions`)}`);
    return 0;
  }
  for (const line of nextSteps(c, extension)) say(line);
  if (process.platform === 'darwin' && interactive() && !opts.yes && (await confirm('Open the folder and chrome://extensions now?', true))) openForLoading(extension);
  return 0;
}

/**
 * The Likey step of `pf update`: when the feature is on, bring the staged build up to the registry's version.
 * Never sets it up (that is `pf suite enable likey`). `check` only reports. Returns the exit code.
 */
export async function updateLikey(opts: { check?: boolean; dryRun?: boolean; offline?: boolean } = {}): Promise<number> {
  if (!featureRecorded(LIKEY_FEATURE)) return 0;
  const r = reporter(out());
  const have = stagedVersion();
  const got = fetchLikey({ offline: opts.offline ?? false });
  if ('error' in got) {
    r.warn(`Likey: ${got.error}`);
    return 0; // an optional addon: not reachable is a warning, not a failed update
  }
  if (got.note) r.warn(`${got.note}: using the cached Likey`);
  if (have && compareVersions(got.version, have) <= 0) {
    r.ok(`Likey is current (v${have})`);
    return 0;
  }
  const change = have ? `v${have} -> v${got.version}` : `v${got.version}`;
  if (opts.check) {
    r.info(`Likey ${change} is available: pf update stages it`);
    return 0;
  }
  if (opts.dryRun) {
    r.info(`would stage Likey ${change} in ${shortHome(likeyPaths().extension)}`);
    return 0;
  }
  const problem = stageBuild(got.dir);
  if (problem) {
    r.fail(problem);
    return 1;
  }
  const saved = recordEnabled(LIKEY_FEATURE, null, got.version);
  if (saved) r.warn(saved);
  r.ok(`updated Likey ${change} (press the reload arrow on its card at chrome://extensions)`);
  return 0;
}
