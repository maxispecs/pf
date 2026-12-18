import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture } from '@pulpfixer/kit/exec';
import { pfHome } from '@pulpfixer/kit/constants';
import { shortHome, suiteSetting } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { interactive, which } from '@pulpfixer/kit/util';
import { legacyLeftovers, removeLegacy, stopLegacy } from './legacy.js';
import { featureRecorded } from '../suitestate.js';
import { SERVICE_MODULES, SETTINGS_LINKS, modulesConfig, type ServiceModuleDef } from './modules.js';
import {
  SIGN_SCHEME,
  codesignArgv,
  createIdentity,
  findIdentity,
  planSigning,
  requirementHasCertificate,
  shouldAskAutomation,
  shouldResetPermissions,
  signRequirement,
  tccResetArgv,
  clearSigningFailure,
  recentSigningFailure,
  recordSigningFailure,
  withSigningKeychain,
  type Signing,
  type SigningKind,
} from './signing.js';

/**
 * Installing the pulpfixer service: a small native macOS menu bar app (`assets/service/*.swift`) that pf compiles
 * with the system `swiftc` into `~/.pf/service/pulpfixer.app` and starts at login through a LaunchAgent. The
 * process is called `pulpfixer`. It holds no repo logic: each module (the window switcher is the first) runs pf
 * commands and draws the result. What the app needs to know (how to run pf and cursor, the modules and their
 * options) is in `service.json`, which pf writes, so a change of the hotkey is `pf switcher config set` and a restart
 * of the app, no rebuild.
 */

export const LABEL = 'com.pulpfixer.service';
export const SERVICE_SCHEMA = 2;
export const EXECUTABLE = 'pulpfixer';

/** `lsregister`, so `tccutil` can resolve the bundle id of an app that does not live in `/Applications`. */
export const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/** One-shot file next to the app: the helper binary was replaced and should re-check Chrome Automation. */
export const AUTOMATION_ASK_NAME = 'automation-ask';

/** What `pf update` and `pf service repair` tell the user when the new app may ask to control Chrome. */
export const AUTOMATION_ASK_NOTE =
  'macOS may ask to let pulpfixer control Google Chrome. Allow it: that is what makes the Chrome category work for this build. System Settings can still show an older copy as allowed.';

/**
 * The designated requirement of the **ad hoc** fallback signature (no certificate found and none could be made, see
 * `signing.ts`). macOS keeps a permission (Automation for Chrome) against the signature, and an ad hoc one cannot be
 * matched across two compiles, so with this one every rebuild resets the grant (pf clears the stale entry with
 * `tccutil`); `pf service sign` makes the stable one. Part of `binaryStamp`: changing it rebuilds.
 */
export const SIGN_REQUIREMENT = `designated => identifier "${LABEL}"`;

export interface ServicePaths {
  dir: string;
  app: string;
  binary: string;
  /** The images and font the app draws with, kept outside the signed app so a new icon is a file copy, not a rebuild. */
  resources: string;
  infoPlist: string;
  serviceJson: string;
  /** The script the menu's "Update pf" opens in Terminal (`updateCommandText`). */
  updateCommand: string;
  log: string;
  launchAgent: string;
}

/** Where everything goes. `PF_LAUNCH_AGENTS_DIR` replaces `~/Library/LaunchAgents` (tests). */
export function servicePaths(): ServicePaths {
  const dir = path.join(pfHome(), 'service');
  const app = path.join(dir, 'pulpfixer.app');
  const agents = process.env.PF_LAUNCH_AGENTS_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents');
  return {
    dir,
    app,
    binary: path.join(app, 'Contents', 'MacOS', EXECUTABLE),
    resources: path.join(dir, 'resources'),
    infoPlist: path.join(app, 'Contents', 'Info.plist'),
    serviceJson: path.join(dir, 'service.json'),
    updateCommand: path.join(dir, 'update.command'),
    log: path.join(dir, 'service.log'),
    launchAgent: path.join(agents, `${LABEL}.plist`),
  };
}

/** The folder with the Swift sources shipped in this package (`assets/service`, next to `src` and `dist`). */
export function serviceSourceDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'service');
}

/** Every Swift file of the service, sorted. `main.swift` is the only one with top-level code. */
export function serviceSources(dir: string = serviceSourceDir()): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.swift'))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/**
 * The resource files of the service (`assets/service/*.png`: the menu bar icon, `menubar.png` and `menubar@2x.png`,
 * made by `scripts/menubar-icon.mjs`; `codicon.ttf`, the icon font of the window switcher, copied by `scripts/codicons.mjs`), sorted.
 * They are copied into `~/.pf/service/resources` (`writeServiceResources`), not into the app: the app is signed, and a
 * change to them must not mean a rebuild.
 */
export function serviceResources(dir: string = serviceSourceDir()): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.png') || f.endsWith('.ttf'))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** `Info.plist` of the app: no Dock icon (`LSUIElement`); it lives in the menu bar and answers its modules' hotkeys. */
export function infoPlist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${LABEL}</string>
  <key>CFBundleName</key><string>${EXECUTABLE}</string>
  <key>CFBundleExecutable</key><string>${EXECUTABLE}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xml(version)}</string>
  <key>CFBundleVersion</key><string>${xml(version)}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppleEventsUsageDescription</key><string>The window switcher asks Google Chrome for its windows and tabs (pf chrome) so you can switch between them. Only the Chrome category of the switcher does this, and only when it is turned on (pf suite enable chrome).</string>
</dict>
</plist>
`;
}

/** The LaunchAgent: start the service at login, start it again if it crashes (not when it quits on purpose). */
export function launchAgentPlist(binary: string, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(binary)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

export interface ServiceConfig {
  schema: number;
  /** argv that runs pf (`['/usr/local/bin/pf']`, or node and the script). Modules append their own arguments. */
  pf: string[];
  /** The `cursor` command, or null: the switcher then uses `open -a Cursor`. */
  cursor: string | null;
  /** PATH the service gives pf and cursor (a LaunchAgent starts with a bare one). */
  path: string;
  /** Stamp of the code this app was compiled from (`binaryStamp`): `pf update` rebuilds only when it differs. */
  build: string;
  /** Stamp of the resources next to it (`dataStamp`): when it differs they are copied and the service restarted, no rebuild. */
  data: string;
  /** System Settings panes the app may open to ask for a permission (`SETTINGS_LINKS`). */
  links: Record<string, string>;
  /** Every module this pf knows and its options. */
  modules: Record<string, Record<string, unknown>>;
}

/** How to run this pf again: the `pf` on PATH, else the node binary with the script that is running now. */
export function pfArgv(): string[] {
  const onPath = which('pf');
  if (onPath) return [onPath];
  const script = process.argv[1];
  return script ? [process.execPath, path.resolve(script)] : [process.execPath];
}

export function serviceConfig(env: NodeJS.ProcessEnv = process.env, modules: ServiceModuleDef[] = SERVICE_MODULES): ServiceConfig {
  return {
    schema: SERVICE_SCHEMA,
    pf: pfArgv(),
    cursor: which('cursor'),
    path: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    build: binaryStamp(),
    data: dataStamp(),
    links: { ...SETTINGS_LINKS },
    modules: modulesConfig(modules),
  };
}

const configText = (): string => JSON.stringify(serviceConfig(), null, 2) + '\n';

/** A word for a POSIX shell: single quotes, with an embedded quote closed, escaped and reopened. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * `update.command`, next to `service.json`: what the menu's "Update pf" opens in Terminal. A plain `pf update` (it asks
 * its usual questions) with the PATH and the pf the service was configured with. It is a script of its own, and
 * opened by Terminal, so the update is not a child of the service it may rebuild and restart. The app never
 * builds a shell line; pf writes this one, from the same values as `service.json`.
 */
export function updateCommandText(pf: string[], pathEnv: string): string {
  return `#!/bin/sh
# Written by pf (pf service install / pf update): the "Update pf" item of the pulpfixer menu bar icon runs this in Terminal.
PATH=${shellQuote(pathEnv)}
export PATH
${[...pf, 'update'].map(shellQuote).join(' ')}
code=$?
printf '\\n'
if [ "$code" -eq 0 ]; then printf 'Done. You can close this window.\\n'; else printf 'pf update exited with %s.\\n' "$code"; fi
exit "$code"
`;
}

/** Is every resource of this pf in `~/.pf/service/resources`, byte for byte, and nothing else there? */
export function resourcesCurrent(paths: ServicePaths, dir: string = serviceSourceDir()): boolean {
  try {
    const wanted = serviceResources(dir);
    const have = fs.readdirSync(paths.resources).filter((f) => !f.endsWith('.tmp')).sort();
    if (have.join('\0') !== wanted.map((f) => path.basename(f)).join('\0')) return false;
    return wanted.every((f) => fs.readFileSync(f).equals(fs.readFileSync(path.join(paths.resources, path.basename(f)))));
  } catch {
    return false;
  }
}

/** Copy the resources next to the app (a file at a time, atomically, 0600) and drop what this pf no longer ships. Never touches the signed app. */
export function writeServiceResources(paths: ServicePaths, dir: string = serviceSourceDir()): void {
  fs.mkdirSync(paths.resources, { recursive: true, mode: 0o700 });
  const wanted = serviceResources(dir);
  for (const f of wanted) {
    const target = path.join(paths.resources, path.basename(f));
    const bytes = fs.readFileSync(f);
    try {
      if (fs.readFileSync(target).equals(bytes)) continue;
    } catch {
      // missing: written below
    }
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, target);
  }
  const keep = new Set(wanted.map((f) => path.basename(f)));
  for (const f of fs.readdirSync(paths.resources)) if (!keep.has(f)) fs.rmSync(path.join(paths.resources, f), { force: true });
}

/** Write `service.json`, `update.command` and the resources (all from the same facts, so they never disagree). */
export function writeServiceConfig(paths: ServicePaths): void {
  writeServiceResources(paths);
  const cfg = serviceConfig();
  writeAtomic(paths.serviceJson, JSON.stringify(cfg, null, 2) + '\n', 0o600);
  writeAtomic(paths.updateCommand, updateCommandText(cfg.pf, cfg.path), 0o700);
}

/**
 * Identifies the executable this pf ships: every Swift file (name and content), the plists, the signing requirement
 * and the config schema. `pf update` compiles the app again only when this differs: a rebuild makes a new binary, and
 * macOS asks again for the permissions it had. Images and the font are not in it (`dataStamp`), nor is anything in
 * `service.json`. Empty when the sources are missing.
 */
export function binaryStamp(dir: string = serviceSourceDir()): string {
  try {
    const files = serviceSources(dir);
    if (!files.length) return '';
    const h = createHash('sha256');
    for (const f of files) {
      h.update(path.basename(f));
      h.update('\0');
      h.update(fs.readFileSync(f));
      h.update('\0');
    }
    h.update(infoPlist('x'));
    h.update(launchAgentPlist('x', 'x'));
    h.update(SIGN_REQUIREMENT);
    h.update(SIGN_SCHEME);
    h.update(String(SERVICE_SCHEMA));
    return h.digest('hex').slice(0, 12);
  } catch {
    return '';
  }
}

/** Identifies the images and the font (name and content): a change is copied next to the app, no rebuild. Empty when there are none. */
export function dataStamp(dir: string = serviceSourceDir()): string {
  try {
    const files = serviceResources(dir);
    if (!files.length) return '';
    const h = createHash('sha256');
    for (const f of files) {
      h.update(path.basename(f));
      h.update('\0');
      h.update(fs.readFileSync(f));
      h.update('\0');
    }
    return h.digest('hex').slice(0, 12);
  } catch {
    return '';
  }
}

/** Register `app` with Launch Services (`lsregister -f`) so a later `tccutil` finds its bundle id. */
export function lsregisterArgv(app: string): string[] {
  return [LSREGISTER, '-f', app];
}

/** `~/.pf/service/automation-ask` (or that file in `dir`). */
export function automationAskPath(dir: string = path.join(pfHome(), 'service')): string {
  return path.join(dir, AUTOMATION_ASK_NAME);
}

/** Write the one-shot ask flag (folder 0700, file 0600, atomic). The new app deletes it after one attempt. */
export function writeAutomationAsk(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(path.join(dir, AUTOMATION_ASK_NAME), JSON.stringify({ at: new Date().toISOString() }) + '\n', 0o600);
}

/** The designated requirement of the signed app, or '' when it cannot be read. */
export function designatedRequirement(app: string): string {
  const r = capture(['codesign', '-d', '-r-', app], { timeout: 15_000 });
  const line = `${r.stdout}\n${r.stderr}`.split('\n').find((l) => l.startsWith('designated =>'));
  return line?.trim() ?? '';
}

const uid = (): number => (typeof process.getuid === 'function' ? process.getuid() : 0);
const domain = (): string => `gui/${uid()}`;

/** Is the LaunchAgent loaded in launchd? */
export function isLoaded(): boolean {
  return capture(['launchctl', 'print', `${domain()}/${LABEL}`], { timeout: 10_000 }).ok;
}

/** Is the service process running (launchd says `state = running`)? */
export function isRunning(): boolean {
  const r = capture(['launchctl', 'print', `${domain()}/${LABEL}`], { timeout: 10_000 });
  return r.ok && /^\s*state = running\s*$/m.test(r.stdout);
}

export interface ServiceStatus {
  supported: boolean;
  installed: boolean;
  running: boolean;
  /** The modules this pf knows (what the service runs once built from this pf). */
  modules: { id: string; summary: string }[];
  /** An old window switcher helper is still installed: `pf service install` or `pf update` replaces it. */
  legacy: string[];
  hotkey: string;
  paths: ServicePaths;
  /** How the installed app is signed: `local` (pf's certificate) and `custom` keep macOS permissions across rebuilds, `adhoc` does not. */
  signing: SigningKind | 'none';
}

export function serviceStatus(): ServiceStatus {
  const paths = servicePaths();
  const supported = process.platform === 'darwin';
  const installed = fs.existsSync(paths.binary) && fs.existsSync(paths.launchAgent);
  return {
    supported,
    installed,
    running: supported && installed && isRunning(),
    modules: SERVICE_MODULES.map((m) => ({ id: m.id, summary: m.summary })),
    legacy: supported ? legacyLeftovers() : [],
    hotkey: suiteSetting('switcherHotkey')!.value,
    paths,
    signing: supported && installed ? installedSigning(paths.app) : 'none',
  };
}

function say(text: string): void {
  process.stdout.write(text + '\n');
}

function problem(message: string, hint?: string): number {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  if (hint) process.stderr.write(`  ${out().dim(hint)}\n`);
  return 1;
}

/** Write a file in place through a temp file next to it. */
function writeAtomic(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode === undefined ? {} : { mode });
  fs.renameSync(tmp, file);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Stop and unload the service (no error when it was not loaded). `bootout` returns before launchd has finished, so wait for it. */
async function unload(): Promise<void> {
  capture(['launchctl', 'bootout', `${domain()}/${LABEL}`], { timeout: 10_000 });
  for (let i = 0; i < 25 && isLoaded(); i++) await sleep(200);
}

/**
 * Load the LaunchAgent. A `bootstrap` right after a `bootout` (or while launchd still knows the label) fails with
 * "Input/output error", so it is retried; `launchctl load -w` is the last resort. Returns null, or why it failed.
 */
async function load(paths: ServicePaths): Promise<string | null> {
  capture(['launchctl', 'enable', `${domain()}/${LABEL}`], { timeout: 10_000 });
  let last = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = capture(['launchctl', 'bootstrap', domain(), paths.launchAgent], { timeout: 10_000 });
    if (r.ok || isLoaded()) return null;
    last = (r.stderr || r.stdout).trim();
    await sleep(400 * (attempt + 1));
  }
  const legacy = capture(['launchctl', 'load', '-w', paths.launchAgent], { timeout: 10_000 });
  if (legacy.ok && isLoaded()) return null;
  return last || (legacy.stderr || legacy.stdout).trim() || 'launchctl gave no reason';
}

/** What to try when launchd has the service loaded but never runs it (macOS can block an unidentified background item). */
export const NOT_RUNNING_HINT =
  `launchd has it loaded but it is not running. macOS may be blocking it: System Settings > General > Login Items & Extensions > "Allow in the Background", turn pulpfixer on, then pf service restart. Open the pane: open '${SETTINGS_LINKS.loginItems}'. The log is ~/.pf/service/service.log`;

/** Wait until launchd reports the process running (it is spawned shortly after a bootstrap or kickstart). */
async function waitRunning(ms = 4000): Promise<boolean> {
  for (let waited = 0; ; waited += 400) {
    if (isRunning()) return true;
    if (waited >= ms) return false;
    await sleep(400);
  }
}

/**
 * Make the service run and check that it does: load it when launchd does not have it, else kickstart it (which also
 * starts a loaded job that is not running). When the process still is not running, unload and load it once more.
 * Returns null, or why it is not running.
 */
export async function ensureRunning(paths: ServicePaths = servicePaths()): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await unload();
    if (isLoaded()) {
      const kicked = capture(['launchctl', 'kickstart', '-k', `${domain()}/${LABEL}`], { timeout: 10_000 });
      if (!kicked.ok && !isRunning()) {
        // try the reload below before giving up
        if (attempt === 0) continue;
        return (kicked.stderr || kicked.stdout).trim() || 'launchctl kickstart failed';
      }
    } else {
      const failed = await load(paths);
      if (failed) {
        if (attempt === 0) continue;
        return failed;
      }
    }
    if (await waitRunning()) return null;
  }
  return NOT_RUNNING_HINT;
}

export interface InstallOptions {
  yes?: boolean;
  dryRun?: boolean;
  /** The version written into the app's Info.plist. */
  version?: string;
}

export interface BuildFailure {
  message: string;
  hint?: string;
}

/** May a build make the signing certificate (it opens a macOS authorization dialog)? Only from a terminal; `PF_SIGN_CREATE=0` turns it off. */
export function canCreateIdentity(env: NodeJS.ProcessEnv = process.env): boolean {
  return interactive() && env.PF_SIGN_CREATE !== '0';
}

/** What the plan says about signing, for `pf service install` and `pf service sign`. */
export function signingPlanLine(): string {
  const found = findIdentity();
  if (found) return `sign with ${found.kind === 'custom' ? 'your identity' : 'the local certificate'} "${found.identity.name}" (permissions survive rebuilds)`;
  if (process.env.PF_SIGN_IDENTITY?.trim()) return `sign ad hoc (PF_SIGN_IDENTITY "${process.env.PF_SIGN_IDENTITY.trim()}" was not found in the keychain)`;
  return canCreateIdentity()
    ? 'create a local signing certificate once (macOS asks once, Touch ID or your password, to let "pulpfixer" trust it), so permissions survive rebuilds'
    : 'sign ad hoc (no terminal to create a certificate: pf service sign): permissions reset on each rebuild';
}

/** How the installed app is signed, from its designated requirement. */
export function installedSigning(app: string = servicePaths().app): SigningKind | 'none' {
  if (!fs.existsSync(app)) return 'none';
  const req = designatedRequirement(app);
  if (!req) return 'adhoc';
  const found = findIdentity();
  if (found && requirementHasCertificate(req, found.identity.hash)) return found.kind;
  return /certificate leaf = H"/.test(req) ? 'local' : 'adhoc';
}

/**
 * Compile the service, swap it in, write its config and the LaunchAgent, and start it. An old window switcher helper
 * is stopped right before the new one starts (they share a hotkey) and its files are removed once the service is
 * loaded. Signed with the identity of `signing.ts` (made once when `canCreate`, else ad hoc). When the signature
 * changed the stale Automation entry is cleared first. Null on success.
 */
async function buildAndLoad(version?: string, canCreate: boolean = canCreateIdentity(), renew = false): Promise<BuildFailure | null> {
  const paths = servicePaths();
  const sources = serviceSources();
  if (!sources.length) return { message: `the service sources are missing (${shortHome(serviceSourceDir())})`, hint: 'reinstall pf' };
  const swift = capture(['swiftc', '--version'], { timeout: 20_000 });
  if (!swift.ok) return { message: 'swiftc is not available', hint: 'install the command line tools: xcode-select --install' };

  // build next to the final place, then swap, so a failed compile leaves the old app (and the old helper) alone
  const staged = `${paths.app}.new`;
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(path.join(staged, 'Contents', 'MacOS'), { recursive: true });
  const build = capture(
    ['swiftc', '-O', '-o', path.join(staged, 'Contents', 'MacOS', EXECUTABLE), ...sources, '-framework', 'AppKit', '-framework', 'Carbon'],
    { timeout: 300_000 },
  );
  if (!build.ok) {
    fs.rmSync(staged, { recursive: true, force: true });
    return { message: 'compiling the service failed', hint: (build.stderr || build.stdout).trim().split('\n').slice(-6).join('\n') };
  }
  fs.writeFileSync(path.join(staged, 'Contents', 'Info.plist'), infoPlist(version ?? '1.0'));
  // the images and the font are not in the app (they would be sealed into its signature): `writeServiceConfig` copies them next to it
  // Sign with a certificate that stays the same from build to build, so macOS keeps the permissions the app was given.
  // `renew` (pf service sign --renew) makes a new certificate even when one exists
  const found = renew ? null : findIdentity();
  const plan = planSigning({ found: found !== null, canCreate, override: renew ? undefined : process.env.PF_SIGN_IDENTITY });
  let signing: Signing = found ? { kind: found.kind, identity: found.identity } : { kind: 'adhoc' };
  if (plan === 'create') {
    say(out().dim('  creating a local signing certificate so permissions survive rebuilds: macOS asks once (Touch ID or your password) to let "pulpfixer" trust it'));
    const made = createIdentity();
    if (made.ok) signing = { kind: 'local', identity: made.identity };
    else {
      say(out().yellow(`  no signing certificate: ${made.reason}`));
      recordSigningFailure(made.reason);
      const before = findIdentity(); // a renew that failed keeps signing with the one that was there
      if (before) signing = { kind: before.kind, identity: before.identity };
    }
  }
  const requirement = signing.kind === 'local' && signing.identity ? signRequirement(LABEL, signing.identity.hash) : SIGN_REQUIREMENT;
  const signNow = (): ReturnType<typeof capture> => withSigningKeychain(signing.identity, () => capture(codesignArgv(LABEL, signing, requirement, staged), { timeout: 60_000 }));
  let signed = signNow();
  if (!signed.ok && signing.kind !== 'adhoc') {
    // the key could not be used (the keychain prompt was refused): an ad hoc build still works
    const why = (signed.stderr || signed.stdout).trim().split('\n').slice(-1)[0] ?? 'no reason';
    say(out().yellow(`  signing with the certificate failed (${why}): signing ad hoc`));
    recordSigningFailure(`signing failed: ${why}`);
    signing = { kind: 'adhoc' };
    signed = capture(codesignArgv(LABEL, signing, SIGN_REQUIREMENT, staged), { timeout: 30_000 });
  }
  if (!signed.ok) {
    fs.rmSync(staged, { recursive: true, force: true });
    return { message: 'signing the service failed', hint: (signed.stderr || signed.stdout).trim().split('\n').slice(-4).join('\n') };
  }
  if (signing.kind !== 'adhoc') clearSigningFailure();
  if (signing.kind === 'adhoc') {
    say(out().dim('  signed ad hoc: macOS forgets the permissions of an ad hoc app when it is rebuilt. pf service sign makes a certificate that keeps them.'));
  }
  const hadApp = fs.existsSync(paths.binary);
  const oldRequirement = hadApp ? designatedRequirement(paths.app) : '';
  const newRequirement = designatedRequirement(staged);
  const reset = shouldResetPermissions({ kind: signing.kind, hadApp, oldRequirement, newRequirement });
  // a same certificate can still leave Settings showing a grant the new binary does not satisfy
  const ask = shouldAskAutomation({ chrome: featureRecorded('chrome'), replaced: hadApp });

  await stopLegacy();
  await unload();
  // the new bundle has to be in place before Launch Services and tccutil are asked about it
  fs.rmSync(paths.app, { recursive: true, force: true });
  fs.renameSync(staged, paths.app);
  // an unregistered bundle makes `tccutil` exit with "no such bundle identifier" and leaves the stale row
  capture(lsregisterArgv(paths.app), { timeout: 20_000 });
  if (reset) {
    const cleared = capture(tccResetArgv(LABEL), { timeout: 15_000 });
    if (!cleared.ok) {
      const why = (cleared.stderr || cleared.stdout).trim().split('\n').slice(-2).join(' ');
      say(out().yellow(`  could not reset the Automation entry${why ? `: ${why}` : ''}`));
    }
  }
  if (ask) {
    writeAutomationAsk(paths.dir);
    // before the app starts, so it is on screen when the consent dialog appears
    say(out().dim(`  ${AUTOMATION_ASK_NOTE}`));
  }
  writeServiceConfig(paths);
  writeAtomic(paths.launchAgent, launchAgentPlist(paths.binary, paths.log));
  const failed = await load(paths);
  if (failed) {
    return { message: 'the service was installed but launchd did not start it', hint: `${failed}\ntry: launchctl bootstrap ${domain()} ${paths.launchAgent}` };
  }
  // loaded is not running: macOS can load a LaunchAgent and still never start it
  if (!(await waitRunning())) {
    const notRunning = await ensureRunning(paths);
    if (notRunning) return { message: 'the service was installed but is not running', hint: notRunning };
  }
  removeLegacy();
  return null;
}

/** The lines that say what replacing an old window switcher does. Empty when there is none. */
export function legacyPlan(): string[] {
  return legacyLeftovers().map((p) => `replace  ${shortHome(p)}  (the old window switcher helper: stopped, then removed)`);
}

/** `pf service install`: show the plan, confirm, compile, write the config and the LaunchAgent, start it. */
export async function installService(opts: InstallOptions = {}): Promise<number> {
  const c = out();
  const paths = servicePaths();
  if (process.platform !== 'darwin') return problem('the pulpfixer service is for macOS only');
  if (!serviceSources().length) return problem(`the service sources are missing (${shortHome(serviceSourceDir())})`, 'reinstall pf: pf update');

  say(c.bold('pulpfixer service'));
  say(`  app         ${c.bold('pulpfixer')}  ${c.dim('(a menu bar app; the process is called pulpfixer)')}`);
  for (const m of SERVICE_MODULES) say(`  module      ${c.bold(m.id)}  ${c.dim(m.summary)}`);
  say(`  compile     ${c.dim(shortHome(serviceSourceDir()))}  ->  ${shortHome(paths.app)}`);
  say(`  signing     ${c.dim(signingPlanLine())}`);
  say(`  start at login  ${c.dim(shortHome(paths.launchAgent))}`);
  for (const line of legacyPlan()) say(`  ${line}`);
  say(`  needs       the Xcode command line tools (swiftc); no other permission, no network`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return problem('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Install the pulpfixer service?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }

  const built = await buildAndLoad(opts.version);
  if (built) return problem(built.message, built.hint);

  say(`${c.green('✔')} installed. Press ${c.bold(suiteSetting('switcherHotkey')!.value)} to switch between Cursor windows; the menu bar icon shows the service.`);
  return 0;
}

/** `pf service uninstall`: stop the service and remove the app, its config and the LaunchAgent (and an old switcher helper). */
export async function uninstallService(opts: { yes?: boolean; dryRun?: boolean } = {}): Promise<number> {
  const c = out();
  const paths = servicePaths();
  const present = [paths.app, paths.serviceJson, paths.updateCommand, paths.log, paths.launchAgent, ...legacyLeftovers()].filter((p) => fs.existsSync(p));
  if (!present.length) {
    say(c.dim('the pulpfixer service is not installed'));
    return 0;
  }
  say(c.bold('Remove the pulpfixer service'));
  for (const p of present) say(`  remove  ${shortHome(p)}`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return problem('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Remove it?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  if (process.platform === 'darwin') {
    await stopLegacy();
    await unload();
  }
  fs.rmSync(paths.launchAgent, { force: true });
  fs.rmSync(paths.app, { recursive: true, force: true });
  fs.rmSync(paths.serviceJson, { force: true });
  fs.rmSync(paths.updateCommand, { force: true });
  fs.rmSync(paths.log, { force: true });
  fs.rmSync(automationAskPath(paths.dir), { force: true });
  removeLegacy();
  say(`${c.green('✔')} removed`);
  return 0;
}

/**
 * After a setting a module reads changed (the hotkey): rewrite `service.json` and restart the service, when it is
 * installed. Returns a note for the user, or null when there is nothing installed to update.
 */
export function refreshService(opts: { restart?: boolean } = {}): string | null {
  const paths = servicePaths();
  if (!fs.existsSync(paths.binary)) return null;
  writeServiceConfig(paths);
  if (process.platform !== 'darwin') return 'saved';
  // the Settings window asks for no restart: the app reads `service.json` again itself (it must not be killed under its own window)
  if (opts.restart === false) return 'saved';
  const kicked = capture(['launchctl', 'kickstart', '-k', `${domain()}/${LABEL}`], { timeout: 10_000 });
  return kicked.ok ? 'the service was restarted' : 'saved; restart it with pf service restart';
}

/**
 * `pf service open`: show the Settings window. The service is started through launchd when it is not running (never
 * a second copy), then `/usr/bin/open <app>` is the "reopen" Apple event, which the app answers by showing the window.
 */
export async function openServiceWindow(): Promise<number> {
  if (process.platform !== 'darwin') return problem('the pulpfixer service is for macOS only');
  const paths = servicePaths();
  if (!fs.existsSync(paths.binary) || !fs.existsSync(paths.launchAgent)) return problem('the pulpfixer service is not installed', 'install it: pf service install');
  if (!isRunning()) {
    const failed = await ensureRunning(paths);
    if (failed) return problem('the pulpfixer service did not start', failed);
  }
  const opened = capture(['/usr/bin/open', paths.app], { timeout: 10_000 });
  if (!opened.ok) return problem('could not open the Settings window', (opened.stderr || opened.stdout).trim());
  return 0;
}

/** `pf service restart`: restart the installed service (reads `service.json` again, starts it when it was quit). */
export async function restartService(): Promise<number> {
  if (process.platform !== 'darwin') return problem('the pulpfixer service is for macOS only');
  const paths = servicePaths();
  if (!fs.existsSync(paths.binary) || !fs.existsSync(paths.launchAgent)) return problem('the pulpfixer service is not installed', 'install it: pf service install');
  const c = out();
  const failed = await ensureRunning(paths);
  if (failed) return problem('the pulpfixer service did not start', failed);
  say(`${c.green('✔')} restarted`);
  return 0;
}

/**
 * `pf service sign`: make sure the app is signed with a certificate that stays the same from build to build (made
 * once; macOS asks for Touch ID or the password to trust it), compiling and signing it again. Without a terminal it
 * only works when the certificate already exists.
 */
export async function signService(opts: { yes?: boolean; dryRun?: boolean; renew?: boolean } = {}): Promise<number> {
  const c = out();
  const paths = servicePaths();
  if (process.platform !== 'darwin') return problem('the pulpfixer service is for macOS only');
  if (!serviceSources().length) return problem(`the service sources are missing (${shortHome(serviceSourceDir())})`, 'reinstall pf: pf update');
  const found = findIdentity();
  const current = installedSigning(paths.app);
  say(c.bold('Sign the pulpfixer service'));
  say(`  signing     ${c.dim(opts.renew ? 'make a new local certificate (macOS asks once to let "pulpfixer" trust it)' : signingPlanLine())}`);
  say(`  installed   ${c.dim(current === 'none' ? 'not installed (this installs it)' : current === 'adhoc' ? 'signed ad hoc' : 'already signed with a stable certificate')}`);
  if ((current === 'local' || current === 'custom') && !opts.renew) {
    say(`\n${c.dim('nothing to do: rebuilds keep the permissions (pf service sign --renew makes a new certificate)')}`);
    return 0;
  }
  say(`  then        ${c.dim('compile and replace the app, clear the stale Automation entry, restart')}`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if ((!found || opts.renew) && !canCreateIdentity()) return problem('no terminal to ask for the certificate in', 'run pf service sign in a terminal');
  if (!opts.yes) {
    if (!interactive()) return problem('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Sign the service with a stable certificate?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  const built = await buildAndLoad(undefined, true, !!opts.renew);
  if (built) return problem(built.message, built.hint);
  if (installedSigning(paths.app) === 'adhoc') return problem('the service is still signed ad hoc', 'the certificate could not be made or used; see the lines above');
  say(`${c.green('✔')} signed. Later rebuilds keep the permissions you give it.`);
  return 0;
}

/**
 * `pf service repair`: the permission looks on in System Settings but the service is refused (a rebuilt app no longer
 * matches the entry). Register the app, clear the Automation entry, and let the running app ask once from its own
 * process (the same flag a rebuild writes).
 */
export async function repairService(opts: { yes?: boolean; dryRun?: boolean } = {}): Promise<number> {
  const c = out();
  const paths = servicePaths();
  if (process.platform !== 'darwin') return problem('the pulpfixer service is for macOS only');
  say(c.bold('Repair the pulpfixer service permissions'));
  if (fs.existsSync(paths.app)) say(`  register    ${c.dim('the app with Launch Services, so tccutil can find it')}`);
  say(`  reset       ${c.dim(`Automation entries macOS holds for ${LABEL} (tccutil reset AppleEvents)`)}`);
  if (fs.existsSync(paths.binary)) say(`  ask         ${c.dim('the app asks once, from its own process, so the grant is for pulpfixer')}`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return problem('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Reset the permission entry and ask again?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  if (fs.existsSync(paths.app)) capture(lsregisterArgv(paths.app), { timeout: 20_000 });
  const reset = capture(tccResetArgv(LABEL), { timeout: 15_000 });
  if (!reset.ok) return problem('tccutil could not reset the entry', (reset.stderr || reset.stdout).trim().split('\n').slice(-2).join('\n'));
  if (fs.existsSync(paths.binary) && fs.existsSync(paths.launchAgent)) {
    writeAutomationAsk(paths.dir);
    say(c.dim(`  ${AUTOMATION_ASK_NOTE}`));
    const failed = await ensureRunning(paths);
    if (failed) return problem('the pulpfixer service did not start', failed);
  }
  say(`${c.green('✔')} reset`);
  if (installedSigning(paths.app) === 'adhoc') say(c.dim('  the app is signed ad hoc, so a rebuild resets this again: pf service sign'));
  say(c.dim(`  Login Items: open '${SETTINGS_LINKS.loginItems}'`));
  return 0;
}

/**
 * The `pf update` step for the service: when it is installed, rebuild it if this pf ships different sources than the
 * ones that were compiled (the stamp in `service.json`), refresh its config (how to run pf, the PATH, the modules),
 * and start it when it is not running. An old window switcher helper is replaced by the service (stopped, the service
 * built and started, its files removed). A service that is not installed (and no old helper) is installed, since it
 * is a default feature of the suite (without `swiftc` that is a warning, not a failure). `check` only reports, `dryRun` says what would happen. Returns the exit code.
 */
export async function updateService(opts: { check?: boolean; dryRun?: boolean } = {}): Promise<number> {
  if (process.platform !== 'darwin') return 0;
  const r = reporter(out());
  const paths = servicePaths();
  const old = legacyLeftovers();
  const installed = fs.existsSync(paths.binary) && fs.existsSync(paths.launchAgent);
  if (!installed && !old.length) {
    // the service is a default feature of the suite: an update installs it where it is missing
    if (opts.check) {
      r.info('the pulpfixer service is not installed: pf update installs it');
      return 0;
    }
    if (opts.dryRun) {
      r.info('would install the pulpfixer service (compile it, start it at login)');
      return 0;
    }
    // no command line tools is not a failed update: say how to get them and carry on
    if (!capture(['swiftc', '--version'], { timeout: 20_000 }).ok) {
      r.warn('pulpfixer service not installed: swiftc is not available (xcode-select --install, then pf update)');
      return 0;
    }
    const failed = await buildAndLoad();
    if (failed) {
      r.fail(`pulpfixer service: ${failed.message}${failed.hint ? ` (${failed.hint.split('\n')[0]})` : ''}`);
      return 1;
    }
    r.ok(`installed the pulpfixer service (switcher on ${suiteSetting('switcherHotkey')!.value})`);
    return 0;
  }

  if (old.length) {
    if (opts.check) {
      r.info('the window switcher helper can move into the pulpfixer service (pf update does it)');
      return 0;
    }
    if (opts.dryRun) {
      r.info('would replace the old window switcher helper with the pulpfixer service and restart it');
      return 0;
    }
    const failed = await buildAndLoad();
    if (failed) {
      r.fail(`pulpfixer service: ${failed.message}${failed.hint ? ` (${failed.hint.split('\n')[0]})` : ''}`);
      return 1;
    }
    r.ok('moved the window switcher into the pulpfixer service and started it');
    return 0;
  }

  const now = binaryStamp();
  let have = '';
  try {
    have = (JSON.parse(fs.readFileSync(paths.serviceJson, 'utf8')) as { build?: string }).build ?? '';
  } catch {
    // no config or unreadable: the service cannot run without it, so it is rebuilt
  }

  // the app is signed ad hoc (built before the certificate existed, or a certificate could not be used then): sign it again
  // when a certificate exists, or when one can be made (a terminal, and no failed attempt in the last day)
  const resign = !!now && have === now && installedSigning(paths.app) === 'adhoc' && (findIdentity() !== null || (canCreateIdentity() && !recentSigningFailure()));

  if ((now && have !== now) || resign) {
    if (opts.check) {
      r.info(resign ? 'the pulpfixer service is signed ad hoc (macOS forgets its permissions on rebuilds): pf update signs it with a stable certificate' : 'the pulpfixer service can update (this pf ships a newer one)');
      return 0;
    }
    if (opts.dryRun) {
      r.info(resign ? 'would sign the pulpfixer service with a stable local certificate (made once, macOS asks to trust it) and restart it' : 'would rebuild the pulpfixer service and restart it');
      return 0;
    }
    const failed = await buildAndLoad();
    if (failed) {
      r.fail(`pulpfixer service: ${failed.message}${failed.hint ? ` (${failed.hint.split('\n')[0]})` : ''}`);
      return 1;
    }
    r.ok(resign ? 'signed the pulpfixer service with a stable certificate and restarted it' : 'updated the pulpfixer service and restarted it');
    if (featureRecorded('chrome')) r.info(AUTOMATION_ASK_NOTE);
    return 0;
  }

  // same service: keep its config current (pf may live somewhere else now, a module may be new) and make sure it runs
  const wanted = configText();
  let current = '';
  try {
    current = fs.readFileSync(paths.serviceJson, 'utf8');
  } catch {
    // handled above by the stamp
  }
  // "loaded" is not enough: launchd can hold the job and never run it (`launchctl print` says `state = not running`)
  const running = isRunning();
  const haveCommand = fs.existsSync(paths.updateCommand);
  const haveResources = resourcesCurrent(paths);
  if (current === wanted && running && haveCommand && haveResources) {
    r.ok('pulpfixer service is current and running');
    if (installedSigning(paths.app) === 'adhoc') r.info('the service is signed ad hoc, so a rebuild resets its permissions: pf service sign (needs a terminal)');
    return 0;
  }
  if (opts.check || opts.dryRun) {
    const what = !running ? 'is not running' : 'config needs a refresh';
    r.info(opts.check ? `the pulpfixer service ${what}: pf update restarts it (no rebuild)` : `would ${running ? 'refresh the pulpfixer service config and restart it (no rebuild)' : 'restart the pulpfixer service (it is not running)'}`);
    return 0;
  }
  // the executable is kept as it is (so macOS keeps its permissions): only the files next to it are written
  if (current !== wanted || !haveCommand || !haveResources) writeServiceConfig(paths);
  const failed = await ensureRunning(paths);
  if (failed) {
    r.fail(`pulpfixer service: not running (${failed.split('\n')[0]})`);
    if (failed === NOT_RUNNING_HINT) r.info(`check System Settings > General > Login Items & Extensions > "Allow in the Background": pulpfixer on, then pf service restart (open '${SETTINGS_LINKS.loginItems}')`);
    return 1;
  }
  r.ok(running ? 'refreshed the pulpfixer service (not rebuilt)' : 'the pulpfixer service was not running: started it');
  return 0;
}
