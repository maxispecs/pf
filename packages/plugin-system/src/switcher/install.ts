import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture } from '@pulpfixer/kit/exec';
import { pfHome } from '@pulpfixer/kit/constants';
import { parseHotkey, type Hotkey } from '@pulpfixer/kit/hotkey';
import { shortHome, suiteSetting } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm } from '@pulpfixer/kit/ui/prompt';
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
  };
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

/** Stop and unload the helper (no error when it was not loaded). */
function unload(): void {
  capture(['launchctl', 'bootout', `${domain()}/${LABEL}`], { timeout: 10_000 });
}

function load(paths: SwitcherPaths): boolean {
  return capture(['launchctl', 'bootstrap', domain(), paths.launchAgent], { timeout: 10_000 }).ok;
}

export interface InstallOptions {
  yes?: boolean;
  dryRun?: boolean;
  /** The version written into the app's Info.plist. */
  version?: string;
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

  const swift = capture(['swiftc', '--version'], { timeout: 20_000 });
  if (!swift.ok) return problem('swiftc is not available', 'install the command line tools: xcode-select --install');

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
    return problem('compiling the helper failed', (build.stderr || build.stdout).trim().split('\n').slice(-6).join('\n'));
  }
  fs.writeFileSync(path.join(staged, 'Contents', 'Info.plist'), infoPlist(opts.version ?? '1.0'));
  capture(['codesign', '--force', '--sign', '-', staged], { timeout: 30_000 });

  unload();
  fs.rmSync(paths.app, { recursive: true, force: true });
  fs.renameSync(staged, paths.app);
  writeAtomic(paths.helperJson, JSON.stringify(helperConfig(hotkey), null, 2) + '\n', 0o600);
  writeAtomic(paths.launchAgent, launchAgentPlist(paths.binary, paths.log));
  if (!load(paths)) return problem('the helper was installed but launchd did not start it', `try: launchctl bootstrap ${domain()} ${paths.launchAgent}`);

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
  if (process.platform === 'darwin') unload();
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
