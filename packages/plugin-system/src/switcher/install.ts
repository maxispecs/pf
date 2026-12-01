import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture } from '@pulpfixer/kit/exec';
import { pfHome } from '@pulpfixer/kit/constants';
import { parseHotkey, type Hotkey } from '@pulpfixer/kit/hotkey';
import { shortHome, suiteSetting } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel } from '@pulpfixer/kit/ui/text';
import { interactive, which } from '@pulpfixer/kit/util';

/**
 * Installing the window switcher helper: a small native macOS app (`assets/switcher/main.swift`) that pf compiles
 * with the system `swiftc` into `~/.pf/switcher/PfSwitcher.app` and starts at login through a LaunchAgent. The
 * helper holds no logic: on its hotkey it runs `pf switcher list --json`, draws the panel, and on Enter runs
 * `cursor <folder>`. What it needs to know (the hotkey, how to run pf and cursor) is in `helper.json`, which
 * pf writes, so a change of the hotkey is `pf switcher config set` and a restart of the helper, no rebuild.
 */

export const LABEL = 'com.pulpfixer.switcher';
export const HELPER_SCHEMA = 1;

export interface SwitcherPaths {
  dir: string;
  app: string;
  binary: string;
  infoPlist: string;
  helperJson: string;
  log: string;
  launchAgent: string;
}

/** Where everything goes. `PF_LAUNCH_AGENTS_DIR` replaces `~/Library/LaunchAgents` (tests). */
export function switcherPaths(): SwitcherPaths {
  const dir = path.join(pfHome(), 'switcher');
  const app = path.join(dir, 'PfSwitcher.app');
  const agents = process.env.PF_LAUNCH_AGENTS_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents');
  return {
    dir,
    app,
    binary: path.join(app, 'Contents', 'MacOS', 'PfSwitcher'),
    infoPlist: path.join(app, 'Contents', 'Info.plist'),
    helperJson: path.join(dir, 'helper.json'),
    log: path.join(dir, 'helper.log'),
    launchAgent: path.join(agents, `${LABEL}.plist`),
  };
}

/** The Swift source shipped in this package (`assets/switcher/main.swift`, next to `src` and `dist`). */
export function helperSource(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'switcher', 'main.swift');
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** `Info.plist` of the app: no Dock icon, no menu bar (`LSUIElement`), it only answers its hotkey. */
export function infoPlist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${LABEL}</string>
  <key>CFBundleName</key><string>PfSwitcher</string>
  <key>CFBundleExecutable</key><string>PfSwitcher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xml(version)}</string>
  <key>CFBundleVersion</key><string>${xml(version)}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

/** The LaunchAgent: start the helper at login, start it again if it crashes (not when it quits on purpose). */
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

export interface HelperConfig {
  schema: number;
  hotkey: { modifiers: string[]; keyCode: number; text: string };
  /** argv that runs pf (`['/usr/local/bin/pf']`, or node and the script). The helper appends `switcher list --json`. */
  pf: string[];
  /** The `cursor` command, or null: the helper then uses `open -a Cursor`. */
  cursor: string | null;
  /** PATH the helper gives pf and cursor (a LaunchAgent starts with a bare one). */
  path: string;
  /** Stamp of the helper source this app was compiled from (`sourceStamp`): `pf update` rebuilds when it differs. */
  build: string;
}

/** How to run this pf again: the `pf` on PATH, else the node binary with the script that is running now. */
export function pfArgv(): string[] {
  const onPath = which('pf');
  if (onPath) return [onPath];
  const script = process.argv[1];
  return script ? [process.execPath, path.resolve(script)] : [process.execPath];
}

export function helperConfig(hotkey: Hotkey, env: NodeJS.ProcessEnv = process.env): HelperConfig {
  return {
    schema: HELPER_SCHEMA,
    hotkey: { modifiers: hotkey.modifiers, keyCode: hotkey.keyCode, text: hotkey.text },
    pf: pfArgv(),
    cursor: which('cursor'),
    path: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    build: sourceStamp(),
  };
}

/** Identifies the helper this pf ships: the Swift source, the plists and the config schema. Empty when the source is missing. */
export function sourceStamp(): string {
  try {
    const h = createHash('sha256');
    h.update(fs.readFileSync(helperSource()));
    h.update(infoPlist('x'));
    h.update(launchAgentPlist('x', 'x'));
    h.update(String(HELPER_SCHEMA));
    return h.digest('hex').slice(0, 12);
  } catch {
    return '';
  }
}

/** The hotkey in effect (saved setting, else the default). The setting is validated when saved, so this does not fail. */
export function currentHotkey(): Hotkey {
  const parsed = parseHotkey(suiteSetting('switcherHotkey')!.value);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.hotkey;
}

const uid = (): number => (typeof process.getuid === 'function' ? process.getuid() : 0);
const domain = (): string => `gui/${uid()}`;

/** Is the LaunchAgent loaded (the helper started by launchd)? */
export function isRunning(): boolean {
  return capture(['launchctl', 'print', `${domain()}/${LABEL}`], { timeout: 10_000 }).ok;
}

export interface SwitcherStatus {
  supported: boolean;
  installed: boolean;
  running: boolean;
  hotkey: string;
  paths: SwitcherPaths;
}

export function switcherStatus(): SwitcherStatus {
  const paths = switcherPaths();
  const supported = process.platform === 'darwin';
  const installed = fs.existsSync(paths.binary) && fs.existsSync(paths.launchAgent);
  return { supported, installed, running: supported && installed && isRunning(), hotkey: suiteSetting('switcherHotkey')!.value, paths };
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

/** Stop and unload the helper (no error when it was not loaded). `bootout` returns before launchd has finished, so wait for it. */
async function unload(): Promise<void> {
  capture(['launchctl', 'bootout', `${domain()}/${LABEL}`], { timeout: 10_000 });
  for (let i = 0; i < 25 && isRunning(); i++) await sleep(200);
}

/**
 * Load the LaunchAgent. A `bootstrap` right after a `bootout` (or while launchd still knows the label) fails with
 * "Input/output error", so it is retried; `launchctl load -w` is the last resort. Returns null, or why it failed.
 */
async function load(paths: SwitcherPaths): Promise<string | null> {
  capture(['launchctl', 'enable', `${domain()}/${LABEL}`], { timeout: 10_000 });
  let last = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = capture(['launchctl', 'bootstrap', domain(), paths.launchAgent], { timeout: 10_000 });
    if (r.ok || isRunning()) return null;
    last = (r.stderr || r.stdout).trim();
    await sleep(400 * (attempt + 1));
  }
  const legacy = capture(['launchctl', 'load', '-w', paths.launchAgent], { timeout: 10_000 });
  if (legacy.ok && isRunning()) return null;
  return last || (legacy.stderr || legacy.stdout).trim() || 'launchctl gave no reason';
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

/** Compile the helper, swap it in, write its config and the LaunchAgent, and start it. Null on success. */
async function buildAndLoad(hotkey: Hotkey, version?: string): Promise<BuildFailure | null> {
  const paths = switcherPaths();
  const source = helperSource();
  if (!fs.existsSync(source)) return { message: `the helper source is missing (${source})`, hint: 'reinstall pf' };
  const swift = capture(['swiftc', '--version'], { timeout: 20_000 });
  if (!swift.ok) return { message: 'swiftc is not available', hint: 'install the command line tools: xcode-select --install' };

  // build next to the final place, then swap, so a failed compile leaves the old app alone
  const staged = `${paths.app}.new`;
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(path.join(staged, 'Contents', 'MacOS'), { recursive: true });
  const build = capture(
    ['swiftc', '-O', '-o', path.join(staged, 'Contents', 'MacOS', 'PfSwitcher'), source, '-framework', 'AppKit', '-framework', 'Carbon'],
    { timeout: 300_000 },
  );
  if (!build.ok) {
    fs.rmSync(staged, { recursive: true, force: true });
    return { message: 'compiling the helper failed', hint: (build.stderr || build.stdout).trim().split('\n').slice(-6).join('\n') };
  }
  fs.writeFileSync(path.join(staged, 'Contents', 'Info.plist'), infoPlist(version ?? '1.0'));
  capture(['codesign', '--force', '--sign', '-', staged], { timeout: 30_000 });

  await unload();
  fs.rmSync(paths.app, { recursive: true, force: true });
  fs.renameSync(staged, paths.app);
  writeAtomic(paths.helperJson, JSON.stringify(helperConfig(hotkey), null, 2) + '\n', 0o600);
  writeAtomic(paths.launchAgent, launchAgentPlist(paths.binary, paths.log));
  const failed = await load(paths);
  if (failed) {
    return { message: 'the helper was installed but launchd did not start it', hint: `${failed}\ntry: launchctl bootstrap ${domain()} ${paths.launchAgent}` };
  }
  return null;
}

/** `pf switcher install`: show the plan, confirm, compile, write the config and the LaunchAgent, start it. */
export async function installSwitcher(opts: InstallOptions = {}): Promise<number> {
  const c = out();
  const paths = switcherPaths();
  if (process.platform !== 'darwin') return problem('the window switcher is for macOS only');
  const source = helperSource();
  if (!fs.existsSync(source)) return problem(`the helper source is missing (${source})`, 'reinstall pf: pf update');
  const hotkey = currentHotkey();

  say(c.bold('Cursor window switcher'));
  say(`  hotkey      ${c.bold(hotkey.text)}  ${c.dim('(pf switcher config set <hotkey> changes it)')}`);
  say(`  compile     ${c.dim(shortHome(source))}  ->  ${shortHome(paths.app)}`);
  say(`  start at login  ${c.dim(shortHome(paths.launchAgent))}`);
  say(`  needs       the Xcode command line tools (swiftc); no other permission, no network`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return problem('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Install the switcher?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }

  const built = await buildAndLoad(hotkey, opts.version);
  if (built) return problem(built.message, built.hint);

  say(`${c.green('✔')} installed. Press ${c.bold(hotkey.text)} to switch between Cursor windows.`);
  return 0;
}

/** `pf switcher uninstall`: stop the helper and remove the app, its config and the LaunchAgent. */
export async function uninstallSwitcher(opts: { yes?: boolean; dryRun?: boolean } = {}): Promise<number> {
  const c = out();
  const paths = switcherPaths();
  const present = [paths.app, paths.helperJson, paths.log, paths.launchAgent].filter((p) => fs.existsSync(p));
  if (!present.length) {
    say(c.dim('the switcher is not installed'));
    return 0;
  }
  say(c.bold('Remove the Cursor window switcher'));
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
  if (process.platform === 'darwin') await unload();
  fs.rmSync(paths.launchAgent, { force: true });
  fs.rmSync(paths.app, { recursive: true, force: true });
  fs.rmSync(paths.helperJson, { force: true });
  fs.rmSync(paths.log, { force: true });
  say(`${c.green('✔')} removed`);
  return 0;
}

/**
 * After the hotkey changed: rewrite `helper.json` and restart the helper, when it is installed. Returns a note
 * for the user, or null when there is nothing installed to update.
 */
export function refreshHelper(): string | null {
  const paths = switcherPaths();
  if (!fs.existsSync(paths.binary)) return null;
  writeAtomic(paths.helperJson, JSON.stringify(helperConfig(currentHotkey()), null, 2) + '\n', 0o600);
  if (process.platform !== 'darwin') return 'saved';
  const kicked = capture(['launchctl', 'kickstart', '-k', `${domain()}/${LABEL}`], { timeout: 10_000 });
  return kicked.ok ? 'the helper was restarted' : 'saved; restart the helper with pf switcher install';
}

/**
 * The `pf update` step for the switcher: when it is installed, rebuild it if this pf ships a different helper than the
 * one that was compiled (the stamp in `helper.json`), refresh its config (how to run pf, the PATH), and start it when it
 * is not running. A switcher that is not installed is left alone (`pf suite enable switcher` installs it). `check` only
 * reports, `dryRun` says what would happen. Returns the exit code.
 */
export async function updateSwitcher(opts: { check?: boolean; dryRun?: boolean } = {}): Promise<number> {
  if (process.platform !== 'darwin') return 0;
  const r = reporter(out());
  const paths = switcherPaths();
  if (!fs.existsSync(paths.binary) || !fs.existsSync(paths.launchAgent)) return 0;

  const now = sourceStamp();
  let have = '';
  try {
    have = (JSON.parse(fs.readFileSync(paths.helperJson, 'utf8')) as { build?: string }).build ?? '';
  } catch {
    // no config or unreadable: the helper cannot run without it, so it is rebuilt
  }
  const hotkey = currentHotkey();

  if (now && have !== now) {
    if (opts.check) {
      r.info('the window switcher can update (this pf ships a newer helper)');
      return 0;
    }
    if (opts.dryRun) {
      r.info('would rebuild the window switcher helper and restart it');
      return 0;
    }
    const failed = await buildAndLoad(hotkey);
    if (failed) {
      r.fail(`window switcher: ${failed.message}${failed.hint ? ` (${failed.hint.split('\n')[0]})` : ''}`);
      return 1;
    }
    r.ok('updated the window switcher and restarted it');
    return 0;
  }

  // same helper: keep its config current (pf may live somewhere else now) and make sure it runs
  const wanted = JSON.stringify(helperConfig(hotkey), null, 2) + '\n';
  let current = '';
  try {
    current = fs.readFileSync(paths.helperJson, 'utf8');
  } catch {
    // handled above by the stamp
  }
  const running = isRunning();
  if (current === wanted && running) {
    r.ok('window switcher is current');
    return 0;
  }
  if (opts.check || opts.dryRun) {
    r.info(opts.check ? 'the window switcher config or process needs a refresh' : 'would refresh the window switcher config and restart it');
    return 0;
  }
  if (current !== wanted) writeAtomic(paths.helperJson, wanted, 0o600);
  if (running) {
    capture(['launchctl', 'kickstart', '-k', `${domain()}/${LABEL}`], { timeout: 10_000 });
  } else {
    const failed = await load(paths);
    if (failed) {
      r.fail(`window switcher: launchd did not start it (${failed.split('\n')[0]})`);
      return 1;
    }
  }
  r.ok('refreshed the window switcher');
  return 0;
}
