import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseHotkey } from '@pulpfixer/kit/hotkey';
import { serviceCommand } from '../src/commands/service.js';
import { switcherCommand } from '../src/commands/switcher.js';
import { legacyLeftovers, legacyPaths, LEGACY_LABEL, removeLegacy } from '../src/service/legacy.js';
import { SERVICE_MODULES, SETTINGS_LINKS, SETTINGS_LINK_PREFIX, SWITCHER_UI, modulesConfig } from '../src/service/modules.js';
import {
  AUTOMATION_ASK_NAME,
  AUTOMATION_ASK_NOTE,
  LABEL,
  LSREGISTER,
  SERVICE_SCHEMA,
  SIGN_REQUIREMENT,
  automationAskPath,
  lsregisterArgv,
  writeAutomationAsk,
  binaryStamp,
  dataStamp,
  resourcesCurrent,
  writeServiceResources,
  infoPlist,
  launchAgentPlist,
  legacyPlan,
  refreshService,
  serviceConfig,
  servicePaths,
  serviceResources,
  shellQuote,
  updateCommandText,
  writeServiceConfig,
  serviceSourceDir,
  serviceSources,
  serviceStatus,
  uninstallService,
  updateService,
} from '../src/service/install.js';
import { featureStatuses, updateSuiteFeatures } from '../src/suite.js';
import { enableChrome } from '../src/chromefeature.js';
import { recordEnabled } from '../src/suitestate.js';
import { BUILTIN_FEATURES, withBuiltins } from '../src/suitefile.js';

const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pf-${name}-`)));
const write = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** Run with PF_HOME and PF_LAUNCH_AGENTS_DIR in temp folders and stdout / stderr silenced. */
async function withHome<T>(fn: (dirs: { home: string; agents: string }) => Promise<T> | T): Promise<T> {
  const home = tmp('svc');
  const agents = tmp('svcagents');
  const prev = { h: process.env.PF_HOME, l: process.env.PF_LAUNCH_AGENTS_DIR };
  process.env.PF_HOME = home;
  process.env.PF_LAUNCH_AGENTS_DIR = agents;
  const orig = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as { write: unknown }).write = () => true;
  (process.stderr as { write: unknown }).write = () => true;
  try {
    return await fn({ home, agents });
  } finally {
    (process.stdout as { write: unknown }).write = orig;
    (process.stderr as { write: unknown }).write = origErr;
    if (prev.h === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev.h;
    if (prev.l === undefined) delete process.env.PF_LAUNCH_AGENTS_DIR;
    else process.env.PF_LAUNCH_AGENTS_DIR = prev.l;
  }
}

/** An old window switcher install: app, config, log and LaunchAgent. */
function oldSwitcher(): void {
  const p = legacyPaths();
  write(path.join(p.dir, 'PfSwitcher.app', 'Contents', 'MacOS', 'PfSwitcher'), 'old binary');
  write(path.join(p.dir, 'helper.json'), JSON.stringify({ build: 'old' }));
  write(path.join(p.dir, 'helper.log'), 'log');
  write(p.launchAgent, '<plist/>');
}

// ---- names and files ----

test('the service sources ship with the package: core, switcher and updates modules, the Settings window and main', () => {
  const names = serviceSources().map((f) => path.basename(f));
  assert.deepEqual(names, ['create.swift', 'main.swift', 'service.swift', 'settings.swift', 'switcher.swift', 'updates.swift']);
  const core = fs.readFileSync(path.join(serviceSourceDir(), 'service.swift'), 'utf8');
  assert.match(core, /protocol ServiceModule/);
  assert.match(core, /RegisterEventHotKey/);
  assert.match(core, /NSStatusItem|statusItem/);
  // left click opens Settings, right click shows the menu (a status item with a menu always opens it, so it is attached per click)
  assert.match(core, /sendAction\(on: \[\.leftMouseUp, \.rightMouseUp\]\)/);
  assert.match(core, /\.rightMouseUp/);
  assert.match(core, /statusItem\.menu = nil/);
  // top-level code lives in main.swift only
  assert.match(fs.readFileSync(path.join(serviceSourceDir(), 'main.swift'), 'utf8'), /app\.run\(\)/);
  for (const f of ['create.swift', 'service.swift', 'settings.swift', 'switcher.swift', 'updates.swift']) assert.doesNotMatch(fs.readFileSync(path.join(serviceSourceDir(), f), 'utf8'), /app\.run\(\)/);
  // no module uses a shell
  for (const f of serviceSources()) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /\/bin\/(ba|z)?sh/);
});

test('the menu bar icon ships as a 18 pt template image at 1x and 2x, and the app loads it', () => {
  const names = serviceResources().map((f) => path.basename(f));
  assert.deepEqual(names, ['codicon.ttf', 'menubar.png', 'menubar@2x.png']);
  const size = (f: string): [number, number] => {
    const b = fs.readFileSync(path.join(serviceSourceDir(), f));
    assert.equal(b.readUInt32BE(0), 0x89504e47);
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  };
  assert.deepEqual(size('menubar.png'), [18, 18]);
  assert.deepEqual(size('menubar@2x.png'), [36, 36]);
  const core = fs.readFileSync(path.join(serviceSourceDir(), 'service.swift'), 'utf8');
  // read from resources/ next to the app (a new icon is a file copy, not a rebuild), the app's own Resources as the fallback
  assert.match(core, /resourceURL\(name, "png"\)/);
  assert.match(core, /appendingPathComponent\("resources"\)/);
  assert.match(core, /isTemplate = true/);
});

test('servicePaths follow PF_HOME and PF_LAUNCH_AGENTS_DIR, and the app is called pulpfixer', () => {
  const prev = { h: process.env.PF_HOME, l: process.env.PF_LAUNCH_AGENTS_DIR };
  process.env.PF_HOME = '/pfhome';
  process.env.PF_LAUNCH_AGENTS_DIR = '/agents';
  try {
    const p = servicePaths();
    assert.equal(LABEL, 'com.pulpfixer.service');
    assert.equal(p.app, '/pfhome/service/pulpfixer.app');
    assert.equal(p.binary, '/pfhome/service/pulpfixer.app/Contents/MacOS/pulpfixer');
    assert.equal(p.resources, '/pfhome/service/resources');
    assert.equal(p.serviceJson, '/pfhome/service/service.json');
    assert.equal(p.updateCommand, '/pfhome/service/update.command');
    assert.equal(p.log, '/pfhome/service/service.log');
    assert.equal(p.launchAgent, `/agents/${LABEL}.plist`);
    const old = legacyPaths();
    assert.equal(old.dir, '/pfhome/switcher');
    assert.equal(old.launchAgent, `/agents/${LEGACY_LABEL}.plist`);
  } finally {
    if (prev.h === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev.h;
    if (prev.l === undefined) delete process.env.PF_LAUNCH_AGENTS_DIR;
    else process.env.PF_LAUNCH_AGENTS_DIR = prev.l;
  }
});

test('the plists are well formed, name the executable pulpfixer and escape their values', () => {
  const agent = launchAgentPlist('/Users/a&b/<x>/pulpfixer', '/tmp/h.log');
  assert.match(agent, new RegExp(`<string>${LABEL}</string>`));
  assert.match(agent, /a&amp;b\/&lt;x&gt;/);
  assert.match(agent, /<key>RunAtLoad<\/key><true\/>/);
  const info = infoPlist('1.2');
  assert.match(info, /<key>LSUIElement<\/key><true\/>/);
  assert.match(info, /<key>CFBundleExecutable<\/key><string>pulpfixer<\/string>/);
  assert.match(info, new RegExp(`<key>CFBundleIdentifier</key><string>${LABEL}</string>`));
});

// ---- service.json ----

test('service.json is schema 2 and holds the modules with their options', () => {
  const cfg = serviceConfig({ PATH: '/x:/y' });
  assert.equal(cfg.schema, 2);
  assert.equal(SERVICE_SCHEMA, 2);
  assert.equal(cfg.path, '/x:/y');
  assert.ok(cfg.pf.length >= 1);
  assert.deepEqual(Object.keys(cfg.modules), ['switcher', 'updates']);
  const hotkey = (cfg.modules.switcher as { hotkey: { modifiers: string[]; keyCode: number; text: string } }).hotkey;
  assert.equal(typeof hotkey.keyCode, 'number');
  assert.ok(hotkey.modifiers.length >= 1);
  assert.equal(cfg.build, binaryStamp());
  assert.equal(cfg.data, dataStamp());
  assert.deepEqual(cfg.links, { ...SETTINGS_LINKS });
});

test('service.json carries the permission links and the panel limits, so changing them never rebuilds the app', () => {
  for (const link of Object.values(SETTINGS_LINKS)) assert.ok(link.startsWith(SETTINGS_LINK_PREFIX), link);
  const ui = (serviceConfig().modules.switcher as { ui: Record<string, number> }).ui;
  assert.deepEqual(ui, { ...SWITCHER_UI });
  // the Swift side only opens a System Settings link, and keeps the same defaults and clamps what it reads
  const core = fs.readFileSync(path.join(serviceSourceDir(), 'service.swift'), 'utf8');
  assert.match(core, /hasPrefix\(settingsLinkPrefix\)/);
  assert.match(core, /settingsLinkPrefix = "x-apple\.systempreferences:"/);
  const swift = fs.readFileSync(path.join(serviceSourceDir(), 'switcher.swift'), 'utf8');
  assert.match(swift, /pick\(ui\?\.maxPinnedOnTop, 5, /);
  assert.match(swift, /pick\(ui\?\.maxChromeTabs, 40, /);
  assert.match(swift, /pick\(ui\?\.maxRows, 8, /);
  assert.match(swift, /pick\(ui\?\.width, 580, /);
});

test('the Insert key pins or unpins the selected note, and only a note', () => {
  const swift = fs.readFileSync(path.join(serviceSourceDir(), 'switcher.swift'), 'utf8');
  assert.match(swift, /event\.keyCode == 114,/);
  assert.match(swift, /panel\.onInsertPin = \{ \[weak self\] in self\?\.toggleSelectedNotePin\(\) \?\? false \}/);
  assert.match(swift, /case \.note\(let item\) = shown\[table\.selectedRow\] else \{ return false \}/);
});

test('a list that arrives while the panel shows windows is held back, so rows never move after the panel opened', () => {
  const swift = fs.readFileSync(path.join(serviceSourceDir(), 'switcher.swift'), 'utf8');
  // held while visible and already showing windows, taken on hide / next show, dropped by a pick
  assert.match(swift, /self\.panel\.isVisible, !self\.all\.isEmpty \{\s*\/\/[^\n]*\n\s*self\.pendingWindows = list\.windows\s*return/);
  assert.match(swift, /panel\.orderOut\(nil\)\s*if restoreFocus \{ NSApp\.hide\(nil\) \}\s*adoptPendingWindows\(\)/);
  assert.match(swift, /quietWork\?\.cancel\(\)\s*adoptPendingWindows\(\)\s*applyFilter\(\)/);
  assert.match(swift, /pendingWindows = nil\s*refreshQuietly\(after: 2\.0\)/);
  // the cache is refreshed in the background when Cursor is entered or left
  assert.match(swift, /didActivateApplicationNotification, NSWorkspace\.didDeactivateApplicationNotification/);
});

test('the panel links to the Automation pane when Chrome refuses, and Enter follows the link', () => {
  const swift = fs.readFileSync(path.join(serviceSourceDir(), 'switcher.swift'), 'utf8');
  assert.match(swift, /automationStatus/);
  assert.match(swift, /chromeNotPermitted: OSStatus = -1743/);
  assert.match(swift, /openSettings\(config, "automation"\)/);
  assert.match(swift, /if shown\.isEmpty, let action = statusAction \{ action\.run\(\) \}/);
  assert.match(swift, /repairChromeAutomationIfAsked\(\)/);
  const core = fs.readFileSync(path.join(serviceSourceDir(), 'service.swift'), 'utf8');
  assert.match(core, /AEDeterminePermissionToAutomateTarget/);
  assert.match(core, /openSettings\(config, "loginItems"\)/);
});

test('a rebuilt helper asks for Chrome Automation once, from its own process, and only when the flag is there', () => {
  const core = fs.readFileSync(path.join(serviceSourceDir(), 'service.swift'), 'utf8');
  assert.match(core, /automation-ask/);
  assert.match(core, /repairChromeAutomationIfAsked/);
  assert.match(core, /status == chromeNotRunning \{ return \}/);
  assert.match(core, /status == noErr/);
  assert.match(core, /chromeNotPermitted \|\| status == chromeNotDetermined/);
  assert.match(core, /automationStatus\(bundleId: chromeBundleId, ask: true\)/);
  assert.match(core, /\/usr\/bin\/tccutil", "reset", "AppleEvents", "com\.pulpfixer\.service"/);
  assert.match(core, /lsregister/);
  assert.match(core, /\/usr\/bin\/osascript", "-e", chromeAutomationProbe/);
  assert.match(core, /tell application id \\"com\.google\.Chrome\\" to get name/);
  assert.match(core, /removeAutomationAsk\(\)/);
  // no flag: the function returns before it resets, so an ordinary Don't Allow is left alone
  assert.match(core, /fileExists\(atPath: flag\.path\), !automationAskBusy else \{ return \}/);
  assert.match(core, /repairChromeAutomationIfAsked\(\)/);
});

test('a module is listed in the registry with its options (the hotkey as modifier names and a key code)', () => {
  assert.deepEqual(SERVICE_MODULES.map((m) => m.id), ['switcher', 'updates']);
  const parsed = parseHotkey('option+space');
  assert.ok('hotkey' in parsed);
  // an empty PF_HOME: whether the chrome feature was enabled on this machine must not matter
  const prevHome = process.env.PF_HOME;
  process.env.PF_HOME = tmp('modules-home');
  try {
    const mods = modulesConfig();
    assert.deepEqual(mods.switcher, { hotkey: { modifiers: parsed.hotkey.modifiers, keyCode: parsed.hotkey.keyCode, text: 'option+space' }, ui: { ...SWITCHER_UI } });
    // another module is one more entry
    assert.deepEqual(modulesConfig([...SERVICE_MODULES, { id: 'x', summary: 'x', config: () => ({ a: 1 }) }]).x, { a: 1 });
  } finally {
    if (prevHome === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prevHome;
  }
});

// ---- the updates module ----

test('the updates module checks on a schedule, badges the menu bar icon and opens the update in Terminal', () => {
  assert.equal(modulesConfig().updates!.intervalMinutes, 360);
  const dir = serviceSourceDir();
  const updates = fs.readFileSync(path.join(dir, 'updates.swift'), 'utf8');
  // asks pf (never the registry itself); `--check` makes an older pf report instead of update
  assert.match(updates, /"update", "--check", "--status", "--json"/);
  assert.match(updates, /Timer\.scheduledTimer\(withTimeInterval: interval, repeats: true\)/);
  assert.match(updates, /update\.command/);
  assert.match(updates, /"\/usr\/bin\/open", "-a", "Terminal"/);
  assert.doesNotMatch(updates, /URLSession|install -g|"--yes"/);
  const core = fs.readFileSync(path.join(dir, 'service.swift'), 'utf8');
  assert.match(core, /"updates": \{ UpdatesModule\(\) \}/);
  assert.match(core, /var attention: String\?/);
  assert.match(core, /moduleAttentionChanged/);
  assert.match(core, /badgedIcon/);
  assert.match(core, /isTemplate = true/);
});

test('shellQuote keeps every character literal', () => {
  assert.equal(shellQuote('plain'), `'plain'`);
  assert.equal(shellQuote(`it's $HOME \`x\``), `'it'\\''s $HOME \`x\`'`);
});

test('update.command runs pf update with the configured pf and PATH', () => {
  const text = updateCommandText(['/opt/node bin/node', '/x/it\'s/pf.js'], '/a:/b c');
  assert.match(text, /^#!\/bin\/sh\n/);
  assert.match(text, /^PATH='\/a:\/b c'$/m);
  assert.match(text, /^'\/opt\/node bin\/node' '\/x\/it'\\''s\/pf\.js' 'update'$/m);
  assert.doesNotMatch(text, /--yes/);
});

test('the config step writes service.json and an executable update.command, and uninstall lists it', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    const p = servicePaths();
    write(p.binary, 'binary');
    writeServiceConfig(p);
    assert.ok(fs.existsSync(p.serviceJson));
    const mode = fs.statSync(p.updateCommand).mode & 0o777;
    assert.equal(mode, 0o700);
    assert.match(fs.readFileSync(p.updateCommand, 'utf8'), /'update'/);
    // a real uninstall would unload the real launchd job: only the plan is run
    write(p.launchAgent, '<plist/>');
    const chunks: string[] = [];
    const orig = process.stdout.write;
    (process.stdout as { write: unknown }).write = (c: string) => (chunks.push(String(c)), true);
    try {
      assert.equal(await uninstallService({ dryRun: true }), 0);
    } finally {
      (process.stdout as { write: unknown }).write = orig;
    }
    assert.match(chunks.join(''), /update\.command/);
  });
});

test('binaryStamp covers every Swift file, the plists, the signing requirement and the schema, and nothing else', () => {
  const stamp = binaryStamp();
  assert.match(stamp, /^[0-9a-f]{12}$/);
  assert.equal(binaryStamp(), stamp);
  assert.match(SIGN_REQUIREMENT, /^designated => identifier "com\.pulpfixer\.service"$/);
  const copy = tmp('stamp');
  for (const f of [...serviceSources(), ...serviceResources()]) write(path.join(copy, path.basename(f)), fs.readFileSync(f));
  assert.equal(binaryStamp(copy), stamp);
  // an image or the font is data: a new icon must not compile the app again (a new binary makes macOS forget its permissions)
  write(path.join(copy, 'menubar.png'), 'other');
  write(path.join(copy, 'codicon.ttf'), 'other');
  assert.equal(binaryStamp(copy), stamp);
  write(path.join(copy, 'menubar.png'), fs.readFileSync(path.join(serviceSourceDir(), 'menubar.png')));
  write(path.join(copy, 'codicon.ttf'), fs.readFileSync(path.join(serviceSourceDir(), 'codicon.ttf')));
  // a change in any one Swift file, or a new file, changes the stamp
  write(path.join(copy, 'switcher.swift'), fs.readFileSync(path.join(copy, 'switcher.swift'), 'utf8') + '\n// edit\n');
  const changed = binaryStamp(copy);
  assert.notEqual(changed, stamp);
  write(path.join(copy, 'extra.swift'), '// module\n');
  assert.notEqual(binaryStamp(copy), changed);
  assert.equal(binaryStamp(path.join(copy, 'missing')), '');
});

test('dataStamp covers the images and the font only', () => {
  const stamp = dataStamp();
  assert.match(stamp, /^[0-9a-f]{12}$/);
  const copy = tmp('datastamp');
  for (const f of [...serviceSources(), ...serviceResources()]) write(path.join(copy, path.basename(f)), fs.readFileSync(f));
  assert.equal(dataStamp(copy), stamp);
  write(path.join(copy, 'switcher.swift'), '// not data\n');
  assert.equal(dataStamp(copy), stamp);
  write(path.join(copy, 'menubar.png'), 'other');
  assert.notEqual(dataStamp(copy), stamp);
  assert.equal(dataStamp(path.join(copy, 'missing')), '');
});

test('the resources go next to the app, not into it, and are checked byte for byte', async () => {
  await withHome(async () => {
    const p = servicePaths();
    assert.equal(resourcesCurrent(p), false);
    writeServiceResources(p);
    assert.equal(resourcesCurrent(p), true);
    assert.deepEqual(fs.readdirSync(p.resources), serviceResources().map((f) => path.basename(f)));
    assert.equal(fs.statSync(path.join(p.resources, 'menubar.png')).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(p.app));
    // a damaged copy and a leftover are both noticed, and writing again puts it right
    fs.writeFileSync(path.join(p.resources, 'menubar.png'), 'broken');
    assert.equal(resourcesCurrent(p), false);
    write(path.join(p.resources, 'old.png'), 'old');
    writeServiceResources(p);
    assert.equal(resourcesCurrent(p), true);
    assert.ok(!fs.existsSync(path.join(p.resources, 'old.png')));
  });
});

test('writeServiceConfig writes the resources too', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    const p = servicePaths();
    write(p.binary, 'binary');
    writeServiceConfig(p);
    assert.equal(resourcesCurrent(p), true);
    assert.equal(JSON.parse(fs.readFileSync(p.serviceJson, 'utf8')).data, dataStamp());
  });
});

test('pf update --check reports that a changed icon only needs a refresh, never a rebuild', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    const p = servicePaths();
    write(p.binary, 'binary');
    write(p.launchAgent, launchAgentPlist(p.binary, p.log));
    // the config of this pf, but without the resources copied yet: same binary stamp, so no rebuild
    write(p.serviceJson, JSON.stringify(serviceConfig(), null, 2) + '\n');
    const chunks: string[] = [];
    const orig = process.stderr.write;
    (process.stderr as { write: unknown }).write = (c: string) => (chunks.push(String(c)), true);
    try {
      assert.equal(await updateService({ check: true }), 0);
    } finally {
      (process.stderr as { write: unknown }).write = orig;
    }
    const text = chunks.join('');
    assert.doesNotMatch(text, /ships a newer one/);
    assert.equal(fs.readFileSync(p.binary, 'utf8'), 'binary');
    assert.ok(!fs.existsSync(p.resources));
  });
});

// ---- pf service ----

test('pf service refuses unknown input with exit 2', async () => {
  await withHome(async () => {
    assert.equal(await serviceCommand.run({} as never, ['nope']), 2);
    assert.equal(await serviceCommand.run({} as never, ['status', 'extra']), 2);
    assert.equal(await serviceCommand.run({} as never, ['install', '--nope']), 2);
    assert.equal(await serviceCommand.run({} as never, ['restart', 'now']), 2);
  });
});

test('pf service install, uninstall --dry-run and status change nothing', async () => {
  await withHome(async ({ home, agents }) => {
    const expected = process.platform === 'darwin' ? 0 : 1;
    assert.equal(await serviceCommand.run({} as never, ['install', '--dry-run']), expected);
    assert.equal(await serviceCommand.run({} as never, ['uninstall', '--dry-run']), 0);
    assert.equal(await serviceCommand.run({} as never, ['status']), 0);
    assert.equal(await serviceCommand.run({} as never, ['status', '--json']), 0);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(agents), []);
  });
});

test('pf service sign and repair --dry-run change nothing; status says how the app is signed', async () => {
  await withHome(async ({ home, agents }) => {
    if (process.platform === 'darwin') {
      assert.equal(await serviceCommand.run({} as never, ['sign', '--dry-run']), 0);
      assert.equal(await serviceCommand.run({} as never, ['repair', '--dry-run']), 0);
    }
    assert.equal(await serviceCommand.run({} as never, ['sign', '--dry-run', 'x']), 2);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(agents), []);
    assert.equal(serviceStatus().signing, 'none');
  });
});

test('pf service status --json lists the modules and whether the service runs', async () => {
  await withHome(async () => {
    const chunks: string[] = [];
    (process.stdout as { write: unknown }).write = (s: string | Uint8Array) => {
      chunks.push(String(s));
      return true;
    };
    assert.equal(await serviceCommand.run({} as never, ['status', '--json']), 0);
    const json = JSON.parse(chunks.join('')) as { installed: boolean; running: boolean; modules: { id: string }[]; legacy: string[] };
    assert.equal(json.installed, false);
    assert.equal(json.running, false);
    assert.deepEqual(json.modules.map((m) => m.id), ['switcher', 'updates']);
    assert.deepEqual(json.legacy, []);
  });
});

// ---- the Settings window ----

test('the Settings window is mechanism only: it runs pf without a shell and the app keeps no Dock icon', () => {
  const dir = serviceSourceDir();
  const win = fs.readFileSync(path.join(dir, 'settings.swift'), 'utf8');
  const core = fs.readFileSync(path.join(dir, 'service.swift'), 'utf8');
  // a change is a pf command, never a write to a config file from the app
  assert.match(win, /"suite", "config"/);
  assert.match(win, /"switcher", "config"/);
  assert.match(win, /"--no-restart"/);
  assert.match(win, /"service", "status", "--json"/);
  assert.doesNotMatch(win, /service\.json.*\.write|write\(to:/);
  assert.doesNotMatch(win, /\/bin\/(ba|z)?sh|"-c"/);
  // a value that pf would read as a flag is refused before it is passed
  assert.match(win, /hasPrefix\("-"\)/);
  // only System Settings links from service.json are opened, through the core's gate
  assert.match(win, /openSettings\(/);
  assert.doesNotMatch(win, /NSWorkspace\.shared\.open\(URL\(string:/);
  // closing the window hides it; the policy never leaves accessory
  assert.match(win, /orderOut\(nil\)/);
  for (const f of serviceSources()) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /setActivationPolicy\(\.regular\)/);
  assert.match(fs.readFileSync(path.join(dir, 'main.swift'), 'utf8'), /setActivationPolicy\(\.accessory\)/);
  assert.match(infoPlist('1.0'), /<key>LSUIElement<\/key><true\/>/);
  // the menu bar item, the reopen event of `pf service open` and the main menu (Edit: text fields need it for Cmd+V)
  assert.match(core, /title: "Settings\.\.\."/);
  assert.match(core, /applicationShouldHandleReopen/);
  assert.match(core, /NSApp\.mainMenu = main/);
  assert.match(core, /NSText\.paste\(_:\)/);
  // a reload leaves a module whose options did not change running
  assert.match(core, /func reload\(\)/);
  assert.match(core, /isEqual\(was\)/);
});

test('the Settings window shows what pf keeps: General (hotkey, repos folder), modules, permissions, updates, service', () => {
  const win = fs.readFileSync(path.join(serviceSourceDir(), 'settings.swift'), 'utf8');
  assert.match(win, /"switcherHotkey"/);
  assert.match(win, /"reposDir"/);
  assert.match(win, /enum SettingsPage/);
  // one sidebar tab per category, each a click that switches the page
  for (const title of ['Create', 'Library', 'General', 'Modules', 'Permissions', 'Updates', 'Service']) assert.match(win, new RegExp(`return "${title}"`));
  assert.match(win, /case create, library, general, modules, permissions, updates, service/);
  // Create is the main screen: the window opens on it
  assert.match(win, /private var page: SettingsPage = \.create/);
  assert.match(win, /self\?\.select\(page\)/);
});

test('the Create and Library screens run pf, never a shell, and open only a path pf printed', () => {
  const dir = serviceSourceDir();
  const screen = fs.readFileSync(path.join(dir, 'create.swift'), 'utf8');
  const win = fs.readFileSync(path.join(dir, 'settings.swift'), 'utf8');
  const core = fs.readFileSync(path.join(dir, 'service.swift'), 'utf8');
  // what can be made, where it lands and what exists come from pf
  assert.match(screen, /"sdk", "create"/);
  assert.match(win, /"sdk", "list", "--json"/);
  assert.match(win, /"sdk", "library", "--json"/);
  assert.match(screen, /"sdk", "library", "add"/);
  assert.match(win, /list\.bullet/);
  assert.match(screen, /ListButton/);
  assert.match(screen, /"made"/);
  assert.match(screen, /create\.made/);
  // the thing just created is its own property: `made` is the library's repo list
  assert.match(screen, /create\.lastMade/);
  for (const flag of ['--what', '--where', '--layout', '--summary', '--driver', '--json']) assert.ok(screen.includes(`"${flag}"`), flag);
  // the layouts and which combinations exist come from pf; the app only keeps the chosen one valid and sends it when it is not the default
  assert.match(screen, /create\["layouts"\]/);
  assert.match(screen, /row\["layout"\]/);
  assert.match(screen, /func settleLayout\(\)/);
  assert.match(screen, /choice\.layout != "simple"/);
  // a value pf would read as a flag is refused; only an absolute path is opened, in Cursor or Finder, with no shell
  assert.match(screen, /hasPrefix\("-"\)/);
  assert.match(screen, /dir\.hasPrefix\("\/"\)/);
  assert.match(screen, /\[cursor, "-n", dir\]/);
  assert.doesNotMatch(screen, /\/bin\/(ba|z)?sh|"-c"/);
  assert.doesNotMatch(screen, /write\(to:|createDirectory|removeItem/);
  // the menu bar item and the main menu open the Create screen directly
  assert.match(core, /showSettings\(page: \.create\)/);
  assert.match(core, /Create scratch, pipe or query\.\.\./);
});

test('refreshService({ restart: false }) rewrites service.json and does not restart the service', async () => {
  await withHome(async () => {
    const paths = servicePaths();
    assert.equal(refreshService({ restart: false }), null, 'nothing is installed yet');
    write(paths.binary, 'binary');
    const note = refreshService({ restart: false });
    assert.equal(note, 'saved');
    assert.ok(fs.existsSync(paths.serviceJson));
    assert.equal(JSON.parse(fs.readFileSync(paths.serviceJson, 'utf8')).schema, SERVICE_SCHEMA);
  });
});

test('pf switcher config set --no-restart saves the hotkey; the flag belongs to config only', async () => {
  await withHome(async () => {
    assert.equal(await switcherCommand.run({} as never, ['config', 'set', 'ctrl+option+k', '--no-restart']), 0);
    assert.equal(await switcherCommand.run({} as never, ['config', 'set', 'nonsense', '--no-restart']), 2);
    assert.equal(await switcherCommand.run({} as never, ['list', '--no-restart']), 2);
    const chunks: string[] = [];
    (process.stdout as { write: unknown }).write = (s: string | Uint8Array) => {
      chunks.push(String(s));
      return true;
    };
    assert.equal(await switcherCommand.run({} as never, ['config']), 0);
    assert.match(chunks.join(''), /ctrl\+option\+k/);
  });
});

test('pf service open refuses extra input with exit 2 and says the service is not installed with exit 1', async () => {
  await withHome(async () => {
    assert.equal(await serviceCommand.run({} as never, ['open', 'now']), 2);
    assert.equal(await serviceCommand.run({} as never, ['open']), 1);
  });
});

test('pf switcher no longer installs: that is pf service', async () => {
  await withHome(async () => {
    assert.equal(await switcherCommand.run({} as never, ['install', '--dry-run']), 2);
  });
});

// ---- migration of the old window switcher helper ----

test('an old window switcher install is found, and the plan names what is replaced', async () => {
  await withHome(async () => {
    assert.deepEqual(legacyLeftovers(), []);
    assert.deepEqual(legacyPlan(), []);
    oldSwitcher();
    const p = legacyPaths();
    assert.deepEqual(legacyLeftovers().sort(), [p.dir, p.launchAgent].sort());
    assert.equal(legacyPlan().length, 2);
    assert.match(legacyPlan().join('\n'), /old window switcher helper/);
  });
});

test('install --dry-run on a machine with an old switcher reports the replacement and keeps every file', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    oldSwitcher();
    const chunks: string[] = [];
    (process.stdout as { write: unknown }).write = (s: string | Uint8Array) => {
      chunks.push(String(s));
      return true;
    };
    assert.equal(await serviceCommand.run({} as never, ['install', '--dry-run']), 0);
    assert.match(chunks.join(''), /replace .*switcher/);
    const p = legacyPaths();
    assert.ok(fs.existsSync(p.launchAgent));
    assert.ok(fs.existsSync(path.join(p.dir, 'PfSwitcher.app')));
    assert.ok(!fs.existsSync(servicePaths().dir));
  });
});

test('removeLegacy deletes the old app, config, log and LaunchAgent, and an empty folder', async () => {
  await withHome(async () => {
    oldSwitcher();
    const removed = removeLegacy();
    assert.equal(removed.length, 2);
    assert.deepEqual(legacyLeftovers(), []);
    assert.ok(!fs.existsSync(legacyPaths().dir));
    // a folder holding something else is kept
    oldSwitcher();
    write(path.join(legacyPaths().dir, 'mine.txt'), 'keep');
    removeLegacy();
    assert.ok(fs.existsSync(path.join(legacyPaths().dir, 'mine.txt')));
    assert.deepEqual(legacyLeftovers(), []);
  });
});

test('pf update --check and --dry-run only report an old switcher helper', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    oldSwitcher();
    assert.equal(await updateService({ check: true }), 0);
    assert.equal(await updateService({ dryRun: true }), 0);
    assert.equal(await updateSuiteFeatures({ check: true, offline: true }), 0);
    assert.equal(legacyLeftovers().length, 2);
    assert.ok(!fs.existsSync(servicePaths().dir));
  });
});

test('uninstall --dry-run lists the old helper too and removes nothing', async () => {
  await withHome(async () => {
    oldSwitcher();
    assert.equal(await uninstallService({ dryRun: true }), 0);
    assert.equal(legacyLeftovers().length, 2);
  });
});

// ---- updating with pf ----

// a real update would compile and load the service into the real launchd, so a test only runs the reporting modes
test('pf update --check and --dry-run only report a service that is not installed (an update installs it)', async () => {
  await withHome(async ({ home, agents }) => {
    assert.equal(await updateService({ check: true }), 0);
    assert.equal(await updateService({ dryRun: true }), 0);
    assert.equal(await updateSuiteFeatures({ check: true, offline: true }), 0);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(agents), []);
  });
});

test('pf update --check and --dry-run on an installed but outdated service change nothing', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    const p = servicePaths();
    write(p.binary, 'old binary');
    write(p.launchAgent, launchAgentPlist(p.binary, p.log));
    write(p.serviceJson, JSON.stringify({ build: 'old-build' }));
    assert.equal(await updateService({ check: true }), 0);
    assert.equal(await updateService({ dryRun: true }), 0);
    assert.equal(await updateSuiteFeatures({ check: true, offline: true }), 0);
    assert.equal(fs.readFileSync(p.binary, 'utf8'), 'old binary');
    assert.equal(JSON.parse(fs.readFileSync(p.serviceJson, 'utf8')).build, 'old-build');
  });
});

test('the Chrome ask flag is 0600 and a same-stamp refresh does not write it', async () => {
  await withHome(async () => {
    const p = servicePaths();
    assert.equal(lsregisterArgv(p.app)[0], LSREGISTER);
    assert.deepEqual(lsregisterArgv(p.app).slice(1), ['-f', p.app]);
    writeAutomationAsk(p.dir);
    const flag = automationAskPath(p.dir);
    assert.equal(path.basename(flag), AUTOMATION_ASK_NAME);
    assert.equal(fs.statSync(flag).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(flag, 'utf8'), /"at":/);
    fs.rmSync(flag);
    // the refresh branch (stamp unchanged) never writes the flag; only a binary replacement does
    const src = fs.readFileSync(new URL('../src/service/install.ts', import.meta.url), 'utf8');
    const refresh = src.slice(src.indexOf('same service: keep its config current'));
    assert.doesNotMatch(refresh, /writeAutomationAsk/);
    const build = src.slice(src.indexOf('async function buildAndLoad'), src.indexOf('export function legacyPlan'));
    assert.match(build, /shouldAskAutomation/);
    assert.match(build, /writeAutomationAsk/);
    assert.match(build, /lsregisterArgv/);
    assert.match(build, /AUTOMATION_ASK_NOTE/);
    assert.ok(src.includes(AUTOMATION_ASK_NOTE));
    if (process.platform === 'darwin') {
      write(p.binary, 'binary');
      write(p.launchAgent, launchAgentPlist(p.binary, p.log));
      write(p.serviceJson, JSON.stringify(serviceConfig(), null, 2) + '\n');
      assert.equal(await updateService({ check: true }), 0);
      assert.equal(await updateService({ dryRun: true }), 0);
      assert.ok(!fs.existsSync(automationAskPath(p.dir)));
    }
  });
});

test('pf update --check and --dry-run report a current service that is not running and change nothing', { skip: process.platform !== 'darwin' }, async () => {
  await withHome(async () => {
    const p = servicePaths();
    write(p.binary, 'binary');
    write(p.launchAgent, launchAgentPlist(p.binary, p.log));
    // the config this pf would write: only the process is missing (launchd does not have the label in a test)
    const text = JSON.stringify(serviceConfig(), null, 2) + '\n';
    write(p.serviceJson, text);
    assert.equal(await updateService({ check: true }), 0);
    assert.equal(await updateService({ dryRun: true }), 0);
    assert.equal(fs.readFileSync(p.serviceJson, 'utf8'), text);
    assert.equal(fs.readFileSync(p.binary, 'utf8'), 'binary');
  });
});

// ---- suite feature ----

test('pulpfixer is a default built-in feature (chrome and likey optional) added to any suite', () => {
  const suite = withBuiltins({ summary: '', features: [{ id: 'cursor', summary: 'c', preset: 'cursor', packages: [], optional: false }] });
  assert.deepEqual(suite.features.map((f) => f.id), ['cursor', 'pulpfixer', 'chrome', 'likey']);
  const feature = suite.features[1]!;
  assert.equal(feature.optional, false);
  assert.equal(feature.builtin, 'service');
  // a suite.json that lists the id itself wins, and nothing is added twice
  assert.equal(withBuiltins(suite).features.length, 4);
  assert.equal(BUILTIN_FEATURES.length, 3);
  const chrome = suite.features[2]!;
  assert.equal(chrome.builtin, 'chrome');
  assert.equal(chrome.optional, true);
});

test('featureStatuses reports the service without a preset, and an old helper as partial', async () => {
  await withHome(async () => {
    const [row] = featureStatuses({ summary: '', features: BUILTIN_FEATURES.filter((f) => f.builtin === 'service') });
    assert.ok(row);
    assert.equal(row.state, process.platform === 'darwin' ? 'off' : 'unavailable');
    if (process.platform === 'darwin') {
      oldSwitcher();
      const [old] = featureStatuses({ summary: '', features: BUILTIN_FEATURES.filter((f) => f.builtin === 'service') });
      assert.equal(old!.state, 'partial');
      assert.match(old!.detail, /old window switcher/);
    }
  });
});

// ---- chrome feature ----

const chromeFeature = BUILTIN_FEATURES.find((f) => f.id === 'chrome')!;

/** Run with PF_CHROME_APP pointing at `app` (or at nothing). */
async function withChromeApp<T>(app: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.PF_CHROME_APP;
  process.env.PF_CHROME_APP = app;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PF_CHROME_APP;
    else process.env.PF_CHROME_APP = prev;
  }
}

test('the switcher module carries chrome only once the chrome feature is recorded', async () => {
  await withHome(async () => {
    assert.equal((modulesConfig().switcher as { chrome?: boolean }).chrome, undefined);
    assert.equal(recordEnabled('chrome', null, ''), null);
    assert.equal((modulesConfig().switcher as { chrome?: boolean }).chrome, true);
    // the hotkey is still there
    assert.ok((modulesConfig().switcher as { hotkey?: unknown }).hotkey);
  });
});

test('the Info.plist says why the app sends Apple events (Chrome automation needs it)', () => {
  assert.match(infoPlist('1.0'), /<key>NSAppleEventsUsageDescription<\/key><string>[^<]*Chrome/);
});

test('featureStatuses for chrome: unavailable without Chrome, off, then partial without the service', async () => {
  await withHome(async () => {
    const status = () => featureStatuses({ summary: '', features: [chromeFeature] })[0]!;
    if (process.platform !== 'darwin') {
      assert.equal(status().state, 'unavailable');
      return;
    }
    await withChromeApp('', () => assert.equal(status().state, 'unavailable'));
    const app = tmp('chromeapp');
    await withChromeApp(app, () => {
      assert.equal(status().state, 'off');
      recordEnabled('chrome', null, '');
      const partial = status();
      assert.equal(partial.state, 'partial');
      assert.match(partial.detail, /pf suite enable pulpfixer/);
      const p = servicePaths();
      write(p.binary, 'binary');
      assert.equal(status().state, 'on');
    });
  });
});

test('enableChrome: a dry run changes nothing, --yes records it, a missing Chrome is refused', async () => {
  if (process.platform !== 'darwin') return;
  await withHome(async () => {
    const app = tmp('chromeapp');
    await withChromeApp(app, async () => {
      assert.equal(await enableChrome(chromeFeature, { dryRun: true, bridge: false }), 0);
      assert.equal(modulesConfig().switcher!.chrome, undefined);
      assert.equal(await enableChrome(chromeFeature, { yes: true, bridge: false }), 0);
      assert.equal(modulesConfig().switcher!.chrome, true);
    });
  });
  await withHome(async () => {
    await withChromeApp('', async () => {
      assert.equal(await enableChrome(chromeFeature, { yes: true, bridge: false }), 1);
      assert.equal(modulesConfig().switcher!.chrome, undefined);
    });
  });
});
