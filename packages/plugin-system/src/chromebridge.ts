import fs from 'node:fs';
import path from 'node:path';
import { capture } from '@pulpfixer/kit/exec';
import { pluginSettings } from '@pulpfixer/kit/plugin-settings';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { compareVersions, interactive } from '@pulpfixer/kit/util';
import {
  browserDataDirs,
  extensionPaths,
  fetchBuild,
  helperRegisteredFor,
  loadedInBrowsersAt,
  setupHelperFor,
  stageExtension,
  stagedVersionOf,
  type ExtensionSpec,
  type LoadedState,
} from './chromeext.js';
import { featureRecorded } from './suitestate.js';

/**
 * The Chrome bridge (`@pulpfixer/ext-chrome-bridge`): an extension that answers pf's questions about Chrome windows
 * and tabs through a native messaging host and a local socket, so `pf chrome` and the switcher's Chrome category need
 * no macOS Automation. It belongs to the `chrome` suite feature (`pf suite enable chrome` sets it up; with no
 * extension loaded the category keeps working through AppleScript). The staging, host registration and preferences
 * read are `chromeext.ts`'s; this file holds what is the bridge's: its spec, the socket folder, the status and the
 * enable and update steps. plugin-system never imports plugin-chrome, which owns the client side of the socket
 * (`run` below must stay the folder its `bridgeRunDir` reads).
 */
export const BRIDGE_PACKAGE = '@pulpfixer/ext-chrome-bridge';
/** The name the host is registered under; the extension asks for the same one (`HOST_NAME` in its `background.ts`). */
export const BRIDGE_HOST_NAME = 'com.pulpfixer.chrome';

const BRIDGE: ExtensionSpec = {
  label: 'the Chrome bridge',
  pkg: BRIDGE_PACKAGE,
  folder: 'bridge',
  sourceEnv: 'PF_CHROME_BRIDGE_SOURCE',
  hostName: BRIDGE_HOST_NAME,
  hostFile: 'chrome-bridge-host.mjs',
  wrapperName: 'chrome-bridge-host',
  hostDescription: 'pulpfixer Chrome bridge: lets pf list and focus Chrome tabs (pf suite enable chrome)',
  wrapperNote: 'Written by pf (pf suite enable chrome): Chrome starts this when the pulpfixer Chrome bridge extension connects.',
};

export interface BridgePaths {
  root: string;
  extension: string;
  host: string;
  hostScript: string;
  hostWrapper: string;
  /** Where each connected host listens (`<token>.sock`, folder 0700, sockets 0600). */
  run: string;
}

export const bridgePaths = (): BridgePaths => {
  const p = extensionPaths(BRIDGE);
  return { ...p, run: path.join(p.root, 'run') };
};

/** The version of the bridge build staged for Chrome, or null when there is none. */
export const bridgeStagedVersion = (): string | null => stagedVersionOf(BRIDGE);

/** Browsers whose NativeMessagingHosts folder holds the bridge's host manifest, with the wrapper in place. */
export const bridgeHelperRegistered = (dirs: string[] = browserDataDirs()): string[] => helperRegisteredFor(BRIDGE, dirs);

/** Read-only look at each browser profile for the staged bridge folder. */
export const bridgeLoadedIn = (dirs: string[] = browserDataDirs()): LoadedState => loadedInBrowsersAt(bridgePaths().extension, dirs);

/** Stage and register the bridge's host from the `host` folder next to the build. A warning, not a failure, when the build lacks it. */
export const setupBridgeHelper = (buildDir: string): { registered: string[]; extensionId: string } | { warning: string } => setupHelperFor(BRIDGE, buildDir, bridgePaths().run);

/** Sockets of hosts that are running: a socket file of ours in the run folder. (A crashed host's file may linger until `pf chrome` finds it dead and removes it.) */
export function bridgeConnections(run: string = bridgePaths().run): number {
  let names: string[];
  try {
    names = fs.readdirSync(run);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{12}\.sock$/.test(name)) continue;
    try {
      const st = fs.lstatSync(path.join(run, name));
      if (st.isSocket() && (typeof process.getuid !== 'function' || st.uid === process.getuid())) count++;
    } catch {
      // gone meanwhile
    }
  }
  return count;
}

export type ChromeDriver = 'bridge' | 'applescript';

export interface ChromeDriverInfo {
  /** What `pf chrome` uses right now: the bridge when a host is connected, else AppleScript. */
  driver: ChromeDriver;
  /** The `driver` setting (`pf chrome driver`): `auto` unless changed. */
  setting: string;
  /** The staged bridge version, or null when it was never set up. */
  staged: string | null;
  /** Running bridge hosts (one per Chrome profile with the extension loaded). */
  connected: number;
  /** Browser profiles that list the staged folder as loaded. */
  loadedIn: string[];
}

export function chromeDriverInfo(): ChromeDriverInfo {
  const raw = pluginSettings('chrome').driver;
  const setting = raw === 'bridge' || raw === 'applescript' ? raw : 'auto';
  const connected = bridgeConnections();
  const staged = bridgeStagedVersion();
  const loadedIn = staged ? bridgeLoadedIn().loadedIn : [];
  const driver: ChromeDriver = setting === 'applescript' ? 'applescript' : connected > 0 ? 'bridge' : 'applescript';
  return { driver, setting, staged, connected, loadedIn };
}

/** One line for status output: which way pf reads Chrome, and what is missing for the bridge. */
export function driverDetail(info: ChromeDriverInfo = chromeDriverInfo()): string {
  if (info.setting === 'applescript') return 'reads Chrome through AppleScript (the driver setting says so)';
  if (info.driver === 'bridge') return `reads Chrome through the bridge extension (${info.connected} connected, no Automation prompt)`;
  if (!info.staged) return 'reads Chrome through AppleScript (macOS asks for Automation once); pf suite enable chrome sets up the bridge extension';
  if (!info.loadedIn.length) return `Chrome bridge v${info.staged} ready, not loaded in Chrome yet (chrome://extensions, Load unpacked); AppleScript until then`;
  return `Chrome bridge v${info.staged} loaded, not connected (is Chrome running? is the extension on?); AppleScript until then`;
}

// ---- enable and update -----------------------------------------------------------------------------------

/** The steps left once the folder is staged. */
export function bridgeNextSteps(c: ReturnType<typeof out>, extension: string): string[] {
  return [
    `  next      ${c.bold('load it once per Chrome profile')}: open ${c.bold('chrome://extensions')}, turn on ${c.bold('Developer mode')}, choose ${c.bold('Load unpacked')} and pick`,
    `            ${c.bold(shortHome(extension))}`,
    `            after a pf update, press the reload arrow on its card`,
  ];
}

/** Open the folder in Finder and Chrome's extensions page. Fixed argv, no shell; macOS only. */
function openForLoading(extension: string, chromeThere: boolean): void {
  if (process.platform !== 'darwin') return;
  capture(['open', extension], { timeout: 10_000 });
  if (chromeThere) capture(['open', '-a', 'Google Chrome', 'chrome://extensions'], { timeout: 10_000 });
}

/** What the plan shows before anything is done. */
export function bridgePlanLines(c: ReturnType<typeof out>): string[] {
  const { extension, run } = bridgePaths();
  return [
    `  bridge      also copies the latest ${c.dim(BRIDGE_PACKAGE)} extension to ${c.bold(shortHome(extension))} ${c.dim('(kept current by pf update)')} and registers its helper (${c.dim(BRIDGE_HOST_NAME)}, only for that extension; it listens on a socket in ${c.bold(shortHome(run))}, readable by you only)`,
    `  permission  with the extension loaded macOS never asks about Automation; until then (or without it) macOS asks once whether the pulpfixer app may control Google Chrome, and you say yes`,
  ];
}

/**
 * Set up the bridge: fetch and stage the build, register its helper, say what is left (Load unpacked). A failure is a
 * warning, never an error: the Chrome category works through AppleScript without it. Returns whether it was staged.
 */
export async function enableBridge(opts: { yes?: boolean; offline?: boolean; chromeInstalled?: boolean } = {}): Promise<boolean> {
  const c = out();
  const say = (text: string): void => {
    process.stdout.write(text + '\n');
  };
  const warn = (text: string): void => {
    process.stderr.write(`${badgeLabel('warning', err())} ${text}\n`);
  };
  const { extension, run } = bridgePaths();
  const got = fetchBuild(BRIDGE, { offline: opts.offline ?? false });
  if ('error' in got) {
    warn(`Chrome bridge not set up: ${got.error}. The Chrome category reads Chrome through AppleScript instead (macOS asks for Automation once).`);
    return false;
  }
  if (got.note) warn(`${got.note}: using the cached Chrome bridge`);
  const before = bridgeStagedVersion();
  const problem = stageExtension(BRIDGE, got.dir);
  if (problem) {
    warn(`Chrome bridge not set up: ${problem}`);
    return false;
  }
  say(`${c.green('✔')} Chrome bridge v${got.version} is ready in ${shortHome(extension)}${before && before !== got.version ? c.dim(` (was v${before})`) : ''}`);
  const helper = setupBridgeHelper(got.dir);
  if ('warning' in helper) warn(helper.warning);
  else say(`${c.green('✔')} pf helper registered for ${helper.registered.join(', ')} ${c.dim(`(sockets in ${shortHome(run)})`)}`);

  const loaded = bridgeLoadedIn();
  if (loaded.loadedIn.length) {
    say(`  ${c.dim(`already loaded in ${loaded.loadedIn.join(', ')}: press the reload arrow on its card at chrome://extensions`)}`);
    return true;
  }
  for (const line of bridgeNextSteps(c, extension)) say(line);
  if (process.platform === 'darwin' && interactive() && !opts.yes && (await confirm('Open the folder and chrome://extensions now?', true))) openForLoading(extension, opts.chromeInstalled ?? false);
  return true;
}

/**
 * The bridge step of `pf update`: when the bridge was set up (the `chrome` feature is on and a build is staged), bring
 * the staged build up to the registry's version and refresh its helper. Never sets it up, and says nothing when it was
 * never set up. `check` only reports. Returns the exit code.
 */
export async function updateBridge(opts: { check?: boolean; dryRun?: boolean; offline?: boolean } = {}): Promise<number> {
  if (!featureRecorded('chrome')) return 0;
  const have = bridgeStagedVersion();
  if (!have) return 0;
  const r = reporter(out());
  const got = fetchBuild(BRIDGE, { offline: opts.offline ?? false });
  if ('error' in got) {
    r.warn(`Chrome bridge: ${got.error}`);
    return 0; // an optional addon: not reachable is a warning, not a failed update
  }
  if (got.note) r.warn(`${got.note}: using the cached Chrome bridge`);
  if (compareVersions(got.version, have) <= 0) {
    r.ok(`Chrome bridge is current (v${have})`);
    if (!opts.check && !opts.dryRun) {
      const helper = setupBridgeHelper(got.dir); // the helper follows pf's node, so it is refreshed even when the build is current
      if ('warning' in helper) r.warn(`Chrome bridge: ${helper.warning}`);
    }
    return 0;
  }
  const change = `v${have} -> v${got.version}`;
  if (opts.check) {
    r.info(`Chrome bridge ${change} is available: pf update stages it`);
    return 0;
  }
  if (opts.dryRun) {
    r.info(`would stage Chrome bridge ${change} in ${shortHome(bridgePaths().extension)}`);
    return 0;
  }
  const problem = stageExtension(BRIDGE, got.dir);
  if (problem) {
    r.fail(problem);
    return 1;
  }
  const helper = setupBridgeHelper(got.dir);
  if ('warning' in helper) r.warn(`Chrome bridge: ${helper.warning}`);
  r.ok(`updated Chrome bridge ${change} (press the reload arrow on its card at chrome://extensions)`);
  return 0;
}
