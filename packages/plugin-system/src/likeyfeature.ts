import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { capture } from '@pulpfixer/kit/exec';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { compareVersions, interactive } from '@pulpfixer/kit/util';
import {
  BUILD_DIR,
  browserDataDirs,
  buildExtensionId,
  checkBuild,
  extensionIdFromKey,
  extensionPaths,
  fetchBuild,
  helperRegisteredFor,
  listsUnpacked,
  loadedInBrowsersAt,
  manifestFor,
  registerHostFor,
  setupHelperFor,
  shellQuote,
  stageExtension,
  stageHostFor,
  stagedVersionOf,
  wrapperText,
  type ExtensionBuild,
  type FetchedBuild,
  type HostedSpec,
  type LoadedState,
} from './chromeext.js';
import { chromeInstalled } from './chromefeature.js';
import { LIKEY_NAME, customStatus, handOverLikey, readCustom, replacesLikey } from './customext.js';
import { featureRecorded, recordEnabled, suiteStatePath } from './suitestate.js';
import type { SuiteFeature } from './suitefile.js';

/**
 * The `likey` suite feature: Likey, the Chrome extension in `@pulpfixer/ext-chrome-likey`. A browser will not let
 * another program install an extension for you (a CRX needs the Web Store, an unpacked folder has to be picked in
 * `chrome://extensions`), so this feature does what pf can: it fetches the latest build into a stable folder
 * (`~/.pf/chrome/likey/extension`), records that you want it, keeps that folder current on `pf update`, and tells
 * you (and, in a terminal, shows you) the one step left: Load unpacked. Whether a Chrome profile has loaded it is
 * read from the browser's own preferences, read-only. The staging, the host registration and the preferences read
 * are shared with the Chrome bridge (`chromeext.ts`); this file holds what is Likey's.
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
export const LIKEY_BUILD_DIR = BUILD_DIR;
/** The name the host is registered under; the extension asks for the same one (`HOST_NAME` in its `remote.ts`). */
export const HOST_NAME = 'com.pulpfixer.likey';

const LIKEY: HostedSpec = {
  label: 'Likey',
  pkg: LIKEY_PACKAGE,
  folder: 'likey',
  sourceEnv: 'PF_LIKEY_SOURCE',
  hostName: HOST_NAME,
  hostFile: 'likey-host.mjs',
  wrapperName: 'likey-host',
  hostDescription: 'Likey saves into pf (pf suite enable likey)',
  wrapperNote: "Written by pf (pf suite enable likey): Chrome starts this so Likey can save into pf's state folder.",
};

/** The folder to pick in Load unpacked. Stable across updates, so Chrome keeps pointing at it. */
export const likeyPaths = (): { root: string; extension: string; host: string; hostScript: string; hostWrapper: string } => extensionPaths(LIKEY);

/** Where Likey's saves land for pf (`items/<key>.json`, one file per saved thing; see the extension's `host/state.ts`). */
export const likeyStateDir = (): string => path.join(pfHome(), 'likey');

// ---- shared pieces, bound to Likey ---------------------------------------------------------------------------

export type LikeyBuild = ExtensionBuild;
export type FetchedLikey = FetchedBuild;
export type { LoadedState };
export { browserDataDirs, buildExtensionId, checkBuild, extensionIdFromKey, listsUnpacked, shellQuote };

/** The version of the build staged for Chrome, or null when there is none (or it is damaged). */
export const stagedVersion = (): string | null => stagedVersionOf(LIKEY);

/** `PF_LIKEY_SOURCE` (a folder, for a checkout or tests) if set, else the registry's `@latest`, or with `offline` the copy fetched last time. */
export const fetchLikey = (opts: { offline?: boolean } = {}): FetchedLikey | { error: string } => fetchBuild(LIKEY, opts);

/** Copy `source` to the stable folder: built next to it and swapped in, so Chrome never sees half a build. Returns an error message, or null. */
export const stageBuild = (source: string): string | null => stageExtension(LIKEY, source);

/** Read-only look at each browser profile's `Secure Preferences` and `Preferences` for the staged folder. */
export const loadedInBrowsers = (dirs: string[] = browserDataDirs(), extension: string = likeyPaths().extension): LoadedState => loadedInBrowsersAt(extension, dirs);

/** The script Chrome starts as the host: pf's own node first (it ran this), then the usual places, then the PATH. */
export const hostWrapperText = (node: string, script: string, stateDir: string): string => wrapperText(LIKEY.wrapperNote, node, script, stateDir);

/** The manifest a browser reads to find the host: only Likey's own extension id may start it. */
export const hostManifest = (extensionId: string, wrapper: string): Record<string, unknown> => manifestFor(LIKEY, extensionId, wrapper);

/** Copy the host script next to a wrapper that runs it. Returns an error message, or null. */
export const stageHost = (hostSource: string, node: string = process.execPath): string | null => stageHostFor(LIKEY, hostSource, likeyStateDir(), node);

/** Register the host in every browser data folder that exists (macOS and Linux; Windows would need the registry). Returns the browsers. */
export const registerHost = (extensionId: string, dirs: string[] = browserDataDirs()): string[] => registerHostFor(LIKEY, extensionId, dirs);

/** Browsers whose NativeMessagingHosts folder holds our manifest, with the wrapper in place. */
export const helperRegistered = (dirs: string[] = browserDataDirs()): string[] => helperRegisteredFor(LIKEY, dirs);

/**
 * Stage and register the helper that "Save to pf" uses, from the `host` folder next to the build (`dist/host`).
 * A build without it (an older one) or without a manifest key is a warning, not a failure.
 */
export const setupHelper = (buildDir: string): { registered: string[]; extensionId: string } | { warning: string } => setupHelperFor(LIKEY, buildDir, likeyStateDir());

// ---- status, enable, update ------------------------------------------------------------------------------

export function likeyFeatureStatus(feature: SuiteFeature): { feature: SuiteFeature; state: 'on' | 'partial' | 'off' | 'unavailable'; detail: string } {
  const custom = replacedBy();
  if (custom) return { feature, state: custom.state, detail: `replaced by the custom extension likey (pf suite ext): ${custom.detail}` };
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

/** The custom extension named `likey` (`customext.ts`), which owns this feature's folder; null when there is none. */
function replacedBy(): { state: 'on' | 'partial' | 'off'; detail: string } | null {
  const got = readCustom();
  const entry = 'extensions' in got ? got.extensions.find((x) => x.name === LIKEY_NAME) : undefined;
  return entry ? customStatus(entry) : null;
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
  if (replacesLikey()) return fail('Likey is replaced by a custom extension named likey', 'pf suite ext list shows it; pf suite ext remove likey gives this feature the folder back');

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
  if (replacesLikey()) {
    r.info('Likey is replaced by the custom extension likey: its own update step keeps it current');
    return 0;
  }
  const have = stagedVersion();
  const got = fetchLikey({ offline: opts.offline ?? false });
  if ('error' in got) {
    r.warn(`Likey: ${got.error}`);
    return 0; // an optional addon: not reachable is a warning, not a failed update
  }
  if (got.note) r.warn(`${got.note}: using the cached Likey`);
  // the registry's package says Likey moved to its own package: switch to the custom extension (a local build never does)
  if (got.source !== 'local' && got.replacedBy !== undefined) {
    const moved = handOverLikey(got.replacedBy, opts);
    if (moved === 'done' || moved === 'reported') return 0;
  }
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
