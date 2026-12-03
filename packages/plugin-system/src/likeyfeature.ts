import { createHash } from 'node:crypto';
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
 *
 * **Save to pf** (the extension's setting) needs a native messaging host, because an extension cannot write to
 * `~/.pf` itself: pf stages the build's `host/likey-host.mjs` and a small wrapper script in `~/.pf/chrome/likey/host`
 * and registers `com.pulpfixer.likey` in each browser's `NativeMessagingHosts` folder, allowing only Likey's own
 * extension id (derived from the `key` in the build's manifest, so it is the same in every browser profile).
 * The host writes `~/.pf/likey/items/*.json`; `pf likey` reads them.
 */
export const LIKEY_FEATURE = 'likey';
export const LIKEY_PACKAGE = '@pulpfixer/ext-chrome-likey';
/** Where the build sits inside the package. A package says so in `pf.chromeExtension.dir`; only this value is accepted. */
export const LIKEY_BUILD_DIR = 'dist/extension';

const MAX_FILES = 200;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PREFS_BYTES = 30 * 1024 * 1024;

/** The folder to pick in Load unpacked. Stable across updates, so Chrome keeps pointing at it. */
export const likeyPaths = (): { root: string; extension: string; host: string; hostScript: string; hostWrapper: string } => {
  const root = path.join(pfHome(), 'chrome', 'likey');
  const host = path.join(root, 'host');
  return { root, extension: path.join(root, 'extension'), host, hostScript: path.join(host, 'likey-host.mjs'), hostWrapper: path.join(host, 'likey-host') };
};

/** Where Likey's saves land for pf (`items/<key>.json`, one file per saved thing; see the extension's `host/state.ts`). */
export const likeyStateDir = (): string => path.join(pfHome(), 'likey');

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

// ---- the native messaging host ---------------------------------------------------------------------------

/** The name the host is registered under; the extension asks for the same one (`HOST_NAME` in its `remote.ts`). */
export const HOST_NAME = 'com.pulpfixer.likey';

/** Chrome's extension id for a manifest `key` (base64 of the DER public key): the first 16 bytes of its SHA-256, each nibble as a letter a to p. */
export function extensionIdFromKey(key: string): string | null {
  if (!/^[A-Za-z0-9+/]+=*$/.test(key) || key.length < 100) return null;
  const hex = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
}

/** The id of the build in `dir`, from its manifest `key`; null when the build has no key (then it has no stable id). */
export function buildExtensionId(dir: string): string | null {
  const key = readJson<{ key?: unknown }>(dir, 'manifest.json')?.key;
  return typeof key === 'string' ? extensionIdFromKey(key) : null;
}

/** A path as one single-quoted shell word. Throws on a character that cannot be quoted safely. */
export function shellQuote(value: string): string {
  if (/[\n\r\0]/.test(value)) throw new Error(`cannot use ${JSON.stringify(value)} in a script`);
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The script Chrome starts as the host: pf's own node first (it ran this), then the usual places, then the PATH. */
export function hostWrapperText(node: string, script: string, stateDir: string): string {
  return [
    '#!/bin/sh',
    '# Written by pf (pf suite enable likey): Chrome starts this so Likey can save into pf\'s state folder.',
    `for n in ${shellQuote(node)} /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null)"; do`,
    `  if [ -n "$n" ] && [ -x "$n" ]; then exec "$n" ${shellQuote(script)} ${shellQuote(stateDir)}; fi`,
    'done',
    'echo "pf: node was not found" >&2',
    'exit 1',
    '',
  ].join('\n');
}

/** The manifest a browser reads to find the host: only Likey's own extension id may start it. */
export function hostManifest(extensionId: string, wrapper: string): Record<string, unknown> {
  return {
    name: HOST_NAME,
    description: 'Likey saves into pf (pf suite enable likey)',
    path: wrapper,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
}

/** Copy the host script next to a wrapper that runs it. Returns an error message, or null. */
export function stageHost(hostSource: string, node: string = process.execPath): string | null {
  const { host, hostScript, hostWrapper } = likeyPaths();
  try {
    if (!fs.statSync(hostSource).isFile()) return `${hostSource} is not a file`;
    fs.mkdirSync(host, { recursive: true, mode: 0o700 });
    fs.copyFileSync(hostSource, hostScript);
    fs.chmodSync(hostScript, 0o644);
    const wrapper = `${hostWrapper}.tmp`;
    fs.writeFileSync(wrapper, hostWrapperText(node, hostScript, likeyStateDir()), { mode: 0o755 });
    fs.renameSync(wrapper, hostWrapper);
    fs.mkdirSync(likeyStateDir(), { recursive: true, mode: 0o700 });
    return null;
  } catch (e) {
    return `could not stage the helper in ${host}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** Register the host in every browser data folder that exists (macOS and Linux; Windows would need the registry). Returns the browsers. */
export function registerHost(extensionId: string, dirs: string[] = browserDataDirs()): string[] {
  const done: string[] = [];
  const body = JSON.stringify(hostManifest(extensionId, likeyPaths().hostWrapper), null, 2) + '\n';
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const folder = path.join(dir, 'NativeMessagingHosts');
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${HOST_NAME}.json`);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, body, { mode: 0o644 });
      fs.renameSync(tmp, file);
      done.push(path.basename(dir));
    } catch {
      // this browser's folder is not writable: the others still get it
    }
  }
  return done;
}

/** Browsers whose NativeMessagingHosts folder holds our manifest, with the wrapper in place. */
export function helperRegistered(dirs: string[] = browserDataDirs()): string[] {
  if (!fs.existsSync(likeyPaths().hostWrapper)) return [];
  return dirs.filter((d) => fs.existsSync(path.join(d, 'NativeMessagingHosts', `${HOST_NAME}.json`))).map((d) => path.basename(d));
}

/**
 * Stage and register the helper that "Save to pf" uses, from the `host` folder next to the build (`dist/host`).
 * A build without it (an older one) or without a manifest key is a warning, not a failure.
 */
export function setupHelper(buildDir: string): { registered: string[]; extensionId: string } | { warning: string } {
  const id = buildExtensionId(likeyPaths().extension);
  if (!id) return { warning: 'this Likey build has no stable extension id, so Save to pf is not available yet' };
  const source = path.join(path.dirname(buildDir), 'host', 'likey-host.mjs');
  if (!fs.existsSync(source)) return { warning: 'this Likey build has no pf helper, so Save to pf is not available yet' };
  const problem = stageHost(source);
  if (problem) return { warning: problem };
  const registered = registerHost(id);
  if (!registered.length) return { warning: 'no browser data folder to register the pf helper in' };
  return { registered, extensionId: id };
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
  const helper = helperRegistered().length ? '; Save to pf ready' : '';
  if (loaded.loadedIn.length) return { feature, state: 'on', detail: `v${version} loaded in ${loaded.loadedIn.join(', ')}${helper}` };
  if (!loaded.checked) return { feature, state: 'on', detail: `v${version} ready in ${where} (no browser profile found to check)${helper}` };
  return { feature, state: 'partial', detail: `v${version} ready in ${where}, not loaded in a browser yet: chrome://extensions, Load unpacked${helper}` };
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
  say(`  registers a small helper for Chrome's native messaging (${c.dim('com.pulpfixer.likey')}, only for Likey) so the extension can save into ${c.bold(shortHome(likeyStateDir()))}`);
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
  const helper = setupHelper(got.dir);
  if ('warning' in helper) process.stderr.write(`${badgeLabel('warning', err())} ${helper.warning}\n`);
  else say(`${c.green('✔')} pf helper registered for ${helper.registered.join(', ')} ${c.dim(`(Likey's Save to pf writes to ${shortHome(likeyStateDir())})`)}`);

  const loaded = loadedInBrowsers();
  if (loaded.loadedIn.length) {
    say(`  ${c.dim(`already loaded in ${loaded.loadedIn.join(', ')}: press the reload arrow on its card at chrome://extensions, then Likey > Settings > Also save to pf`)}`);
    return 0;
  }
  for (const line of nextSteps(c, extension)) say(line);
  say(`            then, in each browser profile, ${c.bold('Likey > Settings > Also save to pf')} puts every profile's saves in one place`);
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
    if (!opts.check && !opts.dryRun) {
      const helper = setupHelper(got.dir); // the helper follows pf's node, so it is refreshed even when the build is current
      if ('warning' in helper) r.warn(`Likey: ${helper.warning}`);
    }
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
  const helper = setupHelper(got.dir);
  if ('warning' in helper) r.warn(`Likey: ${helper.warning}`);
  r.ok(`updated Likey ${change} (press the reload arrow on its card at chrome://extensions)`);
  return 0;
}
