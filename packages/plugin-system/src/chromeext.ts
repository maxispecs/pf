import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { capture } from '@pulpfixer/kit/exec';
import { readJson } from '@pulpfixer/kit/util';
import { ensurePresetsDir, installArgv, npmError, presetsDir } from './presets.js';

/**
 * What every Chrome extension package of pf's has in common (Likey, the Chrome bridge): a browser will not let
 * another program install an extension for you, so pf does what it can. It fetches the package's latest build from
 * the registry into the presets prefix, copies it into a stable folder under `~/.pf/chrome/<folder>/extension` (the one
 * you pick in Load unpacked), registers a native messaging host for it, and reads each browser profile's own
 * preferences (read-only) to see whether the folder was loaded.
 *
 * An extension is described by an `ExtensionSpec`; `likeyfeature.ts` and `chromebridge.ts` each hold one. Nothing
 * here knows about either, and nothing here installs into a browser.
 */

export interface ExtensionSpec {
  /** For messages: `Likey`, `the Chrome bridge`. */
  label: string;
  /** The npm package that holds the build (`pf.chromeExtension.dir` says where). */
  pkg: string;
  /** The folder under `~/.pf/chrome/` it is staged in. */
  folder: string;
  /** An environment variable naming a local build folder instead of the registry (a checkout, tests). */
  sourceEnv: string;
  /**
   * The host fields below are all or none. An extension with none (a custom one, see `customext.ts`) brings its
   * own host and pf stages and registers nothing for it.
   */
  /** The native messaging host name the extension asks for. */
  hostName?: string;
  /** The built host script, inside the `host` folder next to the build (`dist/host`). */
  hostFile?: string;
  /** The wrapper script's name. */
  wrapperName?: string;
  /** The `description` of the host manifest. */
  hostDescription?: string;
  /** The comment that tells a reader who wrote the wrapper. */
  wrapperNote?: string;
}

/** An `ExtensionSpec` that has a pf-managed native messaging host. */
export type HostedSpec = ExtensionSpec & Required<Pick<ExtensionSpec, 'hostName' | 'hostFile' | 'wrapperName' | 'hostDescription' | 'wrapperNote'>>;

/** Does pf manage a host for this extension? (Narrows the spec.) */
export const hasHost = (spec: ExtensionSpec): spec is HostedSpec =>
  spec.hostName !== undefined && spec.hostFile !== undefined && spec.wrapperName !== undefined && spec.hostDescription !== undefined && spec.wrapperNote !== undefined;

/** Where the build sits inside the package. A package says so in `pf.chromeExtension.dir`; only this value is accepted. */
export const BUILD_DIR = 'dist/extension';

const MAX_FILES = 200;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PREFS_BYTES = 30 * 1024 * 1024;

export interface ExtensionPaths {
  root: string;
  /** The folder to pick in Load unpacked. Stable across updates, so Chrome keeps pointing at it. */
  extension: string;
  host: string;
  hostScript: string;
  hostWrapper: string;
}

export const extensionPaths = (spec: ExtensionSpec): ExtensionPaths => {
  const root = path.join(pfHome(), 'chrome', spec.folder);
  const host = path.join(root, 'host');
  // for an extension with no pf host, `hostScript` and `hostWrapper` name nothing real and are never used
  return { root, extension: path.join(root, 'extension'), host, hostScript: path.join(host, spec.hostFile ?? 'host.mjs'), hostWrapper: path.join(host, spec.wrapperName ?? 'host') };
};

// ---- the build -------------------------------------------------------------------------------------------

export interface ExtensionBuild {
  name: string;
  version: string;
}

/** Check a folder holds a Manifest V3 extension (and the service worker it names). Returns its name and version, or why not. */
export function checkBuild(dir: string): ExtensionBuild | string {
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
export function stagedVersionOf(spec: ExtensionSpec): string | null {
  const checked = checkBuild(extensionPaths(spec).extension);
  return typeof checked === 'string' ? null : checked.version;
}

export interface FetchedBuild {
  dir: string;
  version: string;
  /** `registry` for a fresh install, `cache` for the copy on disk, `local` for the spec's `sourceEnv` (a checkout's build). */
  source: 'registry' | 'cache' | 'local';
  note?: string;
  /** The package says it moved: `pf.chromeExtension.replacedBy` (not checked here; `customext.ts` accepts only `@pf-ext/<name>`). */
  replacedBy?: string;
}

/** Where the package sits in the presets prefix. */
const packageDir = (spec: ExtensionSpec): string => path.join(presetsDir(), 'node_modules', ...spec.pkg.split('/'));

function readPackageBuild(spec: ExtensionSpec): { dir: string; version: string; replacedBy?: string } | string | null {
  const root = packageDir(spec);
  const pkg = readJson<{ version?: string; pf?: { chromeExtension?: { dir?: unknown; replacedBy?: unknown } } }>(root, 'package.json');
  if (!pkg) return null;
  const declared = pkg.pf?.chromeExtension?.dir;
  if (declared !== BUILD_DIR) return `${spec.pkg} v${pkg.version ?? '?'} does not say where its build is ("pf.chromeExtension.dir": "${BUILD_DIR}")`;
  const dir = path.join(root, ...BUILD_DIR.split('/'));
  const checked = checkBuild(dir);
  if (typeof checked === 'string') return `${spec.pkg} v${pkg.version ?? '?'} is unusable: ${checked}`;
  const replacedBy = pkg.pf?.chromeExtension?.replacedBy;
  return { dir, version: checked.version, ...(typeof replacedBy === 'string' ? { replacedBy } : {}) };
}

/**
 * Get the build: the spec's `sourceEnv` (a folder, for a checkout or tests) if set, else install `@latest` from the
 * registry into the presets prefix, or with `offline` (or no registry) use the copy fetched last time.
 */
export function fetchBuild(spec: ExtensionSpec, opts: { offline?: boolean } = {}): FetchedBuild | { error: string } {
  const local = process.env[spec.sourceEnv];
  if (local) {
    const checked = checkBuild(local);
    return typeof checked === 'string' ? { error: `${spec.sourceEnv} ${local}: ${checked}` } : { dir: path.resolve(local), version: checked.version, source: 'local' };
  }
  const useCache = (note?: string): FetchedBuild | { error: string } => {
    const have = readPackageBuild(spec);
    if (have === null) return { error: note ? `${note}, and no copy of ${spec.pkg} is cached yet` : `${spec.pkg} is not cached yet: run without --offline once` };
    if (typeof have === 'string') return { error: have };
    return { ...have, source: 'cache', ...(note ? { note } : {}) };
  };
  if (opts.offline) return useCache();

  const r = capture(installArgv(spec.pkg), { cwd: ensurePresetsDir(), timeout: 120_000 });
  if (!r.ok) {
    const reason = npmError(r.stderr);
    if (/E404|404/.test(reason)) return { error: `no ${spec.pkg} on the registry (publish it first: pnpm release)` };
    return useCache(`could not reach the registry (${reason})`);
  }
  const now = readPackageBuild(spec);
  if (now === null) return { error: `${spec.pkg} installed but holds no package.json` };
  if (typeof now === 'string') return { error: now };
  return { ...now, source: 'registry' };
}

// ---- staging ---------------------------------------------------------------------------------------------

/** Every file of a build as relative paths. Refuses a symlink or anything that is not a plain file or folder: Chrome would follow it. */
export function listFiles(dir: string): string[] | string {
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
export function stageExtension(spec: ExtensionSpec, source: string): string | null {
  const { root, extension } = extensionPaths(spec);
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
export function loadedInBrowsersAt(extension: string, dirs: string[] = browserDataDirs()): LoadedState {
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

/** The script Chrome starts as the host: pf's own node first (it ran this), then the usual places, then the PATH. `arg` is the one argument the host script takes. */
export function wrapperText(note: string, node: string, script: string, arg: string): string {
  return [
    '#!/bin/sh',
    `# ${note}`,
    `for n in ${shellQuote(node)} /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null)"; do`,
    `  if [ -n "$n" ] && [ -x "$n" ]; then exec "$n" ${shellQuote(script)} ${shellQuote(arg)}; fi`,
    'done',
    'echo "pf: node was not found" >&2',
    'exit 1',
    '',
  ].join('\n');
}

/** The manifest a browser reads to find the host: only the extension's own id may start it. */
export function manifestFor(spec: HostedSpec, extensionId: string, wrapper: string): Record<string, unknown> {
  return {
    name: spec.hostName,
    description: spec.hostDescription,
    path: wrapper,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
}

/** Copy the host script next to a wrapper that runs it with `arg`. Returns an error message, or null. */
export function stageHostFor(spec: HostedSpec, hostSource: string, arg: string, node: string = process.execPath): string | null {
  const { host, hostScript, hostWrapper } = extensionPaths(spec);
  try {
    if (!fs.statSync(hostSource).isFile()) return `${hostSource} is not a file`;
    fs.mkdirSync(host, { recursive: true, mode: 0o700 });
    fs.copyFileSync(hostSource, hostScript);
    fs.chmodSync(hostScript, 0o644);
    const wrapper = `${hostWrapper}.tmp`;
    fs.writeFileSync(wrapper, wrapperText(spec.wrapperNote, node, hostScript, arg), { mode: 0o755 });
    fs.renameSync(wrapper, hostWrapper);
    fs.mkdirSync(arg, { recursive: true, mode: 0o700 });
    return null;
  } catch (e) {
    return `could not stage the helper in ${host}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** Register the host in every browser data folder that exists (macOS and Linux; Windows would need the registry). Returns the browsers. */
export function registerHostFor(spec: HostedSpec, extensionId: string, dirs: string[] = browserDataDirs()): string[] {
  const done: string[] = [];
  const body = JSON.stringify(manifestFor(spec, extensionId, extensionPaths(spec).hostWrapper), null, 2) + '\n';
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const folder = path.join(dir, 'NativeMessagingHosts');
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${spec.hostName}.json`);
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
export function helperRegisteredFor(spec: ExtensionSpec, dirs: string[] = browserDataDirs()): string[] {
  if (!hasHost(spec)) return [];
  if (!fs.existsSync(extensionPaths(spec).hostWrapper)) return [];
  return dirs.filter((d) => fs.existsSync(path.join(d, 'NativeMessagingHosts', `${spec.hostName}.json`))).map((d) => path.basename(d));
}

/**
 * Stage and register the helper, from the `host` folder next to the build (`dist/host`). A build without it (an
 * older one) or without a manifest key is a warning, not a failure. `arg` is the host script's one argument.
 */
export function setupHelperFor(spec: ExtensionSpec, buildDir: string, arg: string): { registered: string[]; extensionId: string } | { warning: string } {
  if (!hasHost(spec)) return { warning: `${spec.label} has no pf helper (it brings its own host)` };
  const id = buildExtensionId(extensionPaths(spec).extension);
  if (!id) return { warning: `this ${spec.label} build has no stable extension id, so its pf helper is not available yet` };
  const source = path.join(path.dirname(buildDir), 'host', spec.hostFile);
  if (!fs.existsSync(source)) return { warning: `this ${spec.label} build has no pf helper yet` };
  const problem = stageHostFor(spec, source, arg);
  if (problem) return { warning: problem };
  const registered = registerHostFor(spec, id);
  if (!registered.length) return { warning: 'no browser data folder to register the pf helper in' };
  return { registered, extensionId: id };
}
