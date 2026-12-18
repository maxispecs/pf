import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table } from '@pulpfixer/kit/ui/text';
import { savePluginSettings, pluginSettings } from '@pulpfixer/kit/plugin-settings';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { bridgeInfo, bridgeRunDir } from '../bridge.js';
import { checkId, chromeDriver, chromeRunning, DRIVERS, focusChrome, focusPin, isDriver, listChrome, pinChrome, unpinChrome, type ChromeError } from '../chrome.js';
import { withIcons } from '../icons.js';
import { checkPinId } from '../pins.js';

const USAGE = `Usage:
  pf chrome [windows] [--json]           the open Google Chrome windows, frontmost first, with the visible tab and the tab count
                                         (the switcher's Chrome category reads this; --json is for it)
  pf chrome focus <window-id> [--tab <tab-id>] [--dry-run]
                                         bring a window (and one of its tabs) to the front
  pf chrome pin <window-id> <tab-id> [--dry-run]
                                         pin a tab: it stays pinned across Chrome restarts and the switcher brings it up
  pf chrome unpin <pin-id> | <window-id> <tab-id> [--dry-run]
                                         take a pin away
  pf chrome pins [--json]                the pinned tabs and where each is open
  pf chrome focus --pin <pin-id> [--dry-run]
                                         bring a pinned tab up, or open its page again when Chrome no longer has it
  pf chrome status [--json]              how pf reaches Chrome: the bridge extension (hosts connected) or AppleScript
  pf chrome driver [auto|bridge|applescript]
                                         show or set how pf reads and focuses Chrome (PF_CHROME_DRIVER overrides)

macOS only. With the Chrome bridge extension loaded (pf suite enable chrome) pf asks Chrome through it and macOS never
asks for Automation; without it pf uses AppleScript, and macOS asks once whether this app may control Google Chrome.
Titles and sites are shown, never full URLs (a pin keeps its URL in ~/.pf/chrome/pins.json, readable by you only).
Chrome is never started by listing.
--json also gives each tab and pin the path of its site's icon, a small PNG pf copies out of Chrome's own favicon
cache into ~/.pf/chrome/icons/ (read only, nothing is fetched from the network; PF_CHROME_ICONS=0 turns it off).`;

function problem(e: ChromeError | { error: string; hint?: string; code?: number }, code?: number): number {
  process.stderr.write(`${badgeLabel('error', err())} ${e.error}\n`);
  if ('hint' in e && e.hint) process.stderr.write(`  ${out().dim(e.hint)}\n`);
  return code ?? ('code' in e && e.code ? e.code : 1);
}

function runWindows(json: boolean): number {
  const got = listChrome();
  if ('error' in got) return problem(got);
  if (got.pinsError) process.stderr.write(`${badgeLabel('warning', err())} pinned tabs are not shown: ${got.pinsError}\n`);
  if (json) {
    // the panel's data: each tab and pin also carries the path of its site's icon (kept from Chrome's favicon cache)
    process.stdout.write(JSON.stringify(withIcons(got), null, 2) + '\n');
    return 0;
  }
  const c = out();
  if (!got.running) {
    process.stdout.write(c.dim('Google Chrome is not running') + '\n');
    return 0;
  }
  if (!got.windows.length) {
    process.stdout.write(c.dim('Google Chrome has no window open') + '\n');
    return 0;
  }
  process.stdout.write(
    table(
      ['window', 'tab', 'site', 'tabs'],
      got.windows.map((w) => [
        c.dim(w.id),
        w.incognito ? c.dim('incognito') : (w.activeTab?.title || c.dim('(untitled)')).slice(0, 60),
        w.incognito ? c.dim('-') : w.activeTab?.host || c.dim('-'),
        String(w.tabCount),
      ]),
      c,
    ) + '\n',
  );
  process.stdout.write(c.dim('focus one: pf chrome focus <window> [--tab <tab>] (tab ids: pf chrome windows --json)') + '\n');
  return 0;
}

function runFocus(args: string[], dryRun: boolean): number {
  const pin = takeOption(args, '--pin');
  const c = out();
  if (pin !== undefined) {
    if (args.length) return problem({ error: `--pin takes no window or tab\n${USAGE}` }, 2);
    if (!checkPinId(pin)) return problem({ error: `"${pin}" is not a pin id (from pf chrome pins)` }, 2);
    if (dryRun) {
      process.stdout.write(`${c.dim('would bring up')} pinned tab ${c.bold(pin)}\n`);
      return 0;
    }
    const got = focusPin(pin);
    return 'error' in got ? problem(got) : 0;
  }
  const tab = takeOption(args, '--tab');
  if (args.length !== 1) return problem({ error: `which window? pf chrome focus <window-id>\n${USAGE}` }, 2);
  const id = args[0]!;
  if (!checkId(id)) return problem({ error: `"${id}" is not a window id (digits, from pf chrome windows)` }, 2);
  if (tab !== undefined && !checkId(tab)) return problem({ error: `"${tab}" is not a tab id (digits, from pf chrome windows --json)` }, 2);
  if (dryRun) {
    process.stdout.write(`${c.dim('would focus')} Chrome window ${c.bold(id)}${tab ? ` tab ${c.bold(tab)}` : ''}\n`);
    return 0;
  }
  const failed = focusChrome(id, tab);
  return failed ? problem(failed) : 0;
}

function runPin(args: string[], dryRun: boolean): number {
  if (args.length !== 2) return problem({ error: `which tab? pf chrome pin <window-id> <tab-id>\n${USAGE}` }, 2);
  const c = out();
  const got = pinChrome(args[0]!, args[1]!, { dryRun });
  if ('error' in got) return problem(got);
  const what = `${got.pin.title || got.pin.host} ${c.dim(`(${got.pin.host})`)}`;
  if (!got.added) process.stdout.write(`${c.dim('already pinned')} ${what} ${c.dim(got.pin.id)}\n`);
  else process.stdout.write(`${dryRun ? c.dim('would pin') : c.green('pinned')} ${what} ${c.dim(got.pin.id)}\n`);
  return 0;
}

function runUnpin(args: string[], dryRun: boolean): number {
  if (args.length !== 1 && args.length !== 2) return problem({ error: `which pin? pf chrome unpin <pin-id>  or  pf chrome unpin <window-id> <tab-id>\n${USAGE}` }, 2);
  const c = out();
  const got = unpinChrome(args.length === 1 ? { pinId: args[0]! } : { windowId: args[0]!, tabId: args[1]! }, { dryRun });
  if ('error' in got) return problem(got);
  process.stdout.write(`${dryRun ? c.dim('would unpin') : 'unpinned'} ${got.pin.title || got.pin.host} ${c.dim(`(${got.pin.host})`)}\n`);
  return 0;
}

function runPins(json: boolean): number {
  const got = listChrome();
  if ('error' in got) return problem(got);
  if (got.pinsError) return problem({ error: got.pinsError, hint: 'pf leaves a pins file it did not write alone: fix or remove it' });
  const pins = (json ? withIcons(got).pins : got.pins) ?? [];
  if (json) {
    process.stdout.write(JSON.stringify({ schema: got.schema, running: got.running, pins }, null, 2) + '\n');
    return 0;
  }
  const c = out();
  if (!pins.length) {
    process.stdout.write(c.dim('no pinned tabs: pf chrome pin <window-id> <tab-id> (or Cmd+P in the switcher)') + '\n');
    return 0;
  }
  process.stdout.write(
    table(
      ['pin', 'title', 'site', 'open'],
      pins.map((p) => [c.dim(p.id), (p.title || c.dim('(untitled)')).slice(0, 60), p.host || c.dim('-'), p.open ? `window ${p.open.window}` : c.dim('no')]),
      c,
    ) + '\n',
  );
  process.stdout.write(c.dim('bring one up: pf chrome focus --pin <pin>   take one away: pf chrome unpin <pin>') + '\n');
  return 0;
}

function runStatus(json: boolean): number {
  const setting = chromeDriver();
  const info = bridgeInfo();
  const bridge = info.hosts.length > 0;
  const using = setting === 'applescript' ? 'applescript' : bridge ? 'bridge' : setting === 'bridge' ? 'none' : 'applescript';
  const running = chromeRunning();
  if (json) {
    process.stdout.write(
      JSON.stringify(
        { schema: 1, setting, using, running, bridge: { connected: info.hosts.length, sockets: info.sockets, hosts: info.hosts.map((h) => ({ version: h.version, pid: h.pid })) } },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }
  const c = out();
  const row = (k: string, v: string) => process.stdout.write(`${c.dim(k.padEnd(10))} ${v}\n`);
  row('driver', `${setting}${using === 'none' ? c.dim(' (no bridge connected)') : c.dim(` (using ${using})`)}`);
  row('chrome', running === null ? c.dim('unknown') : running ? 'running' : c.dim('not running'));
  row(
    'bridge',
    bridge
      ? `${info.hosts.length} connected${info.hosts[0]?.version ? c.dim(` (extension ${[...new Set(info.hosts.map((h) => h.version))].join(', ')})`) : ''}`
      : c.dim(info.sockets ? `${info.sockets} host${info.sockets === 1 ? '' : 's'} found, none connected to Chrome` : `no host running (${bridgeRunDir().replace(process.env.HOME ?? '\0', '~')})`),
  );
  if (!bridge) process.stdout.write(c.dim('load the bridge extension to skip the macOS Automation prompt: pf suite enable chrome') + '\n');
  return 0;
}

function runDriver(args: string[]): number {
  const c = out();
  if (args.length > 1) return problem({ error: `unexpected "${args[1]}"\n${USAGE}` }, 2);
  if (!args.length) {
    const saved = pluginSettings('chrome').driver;
    process.stdout.write(`${chromeDriver()}${process.env.PF_CHROME_DRIVER && isDriver(process.env.PF_CHROME_DRIVER) ? c.dim(' (PF_CHROME_DRIVER)') : isDriver(saved) ? '' : c.dim(' (default)')}\n`);
    return 0;
  }
  const value = args[0]!;
  if (!isDriver(value)) return problem({ error: `"${value}" is not a driver (${DRIVERS.join(', ')})` }, 2);
  if (!savePluginSettings('chrome', { driver: value === 'auto' ? undefined : value })) {
    return problem({ error: 'could not write the pf config (is the pf home read-only?)' });
  }
  process.stdout.write(`${c.green('driver')} ${value}\n`);
  return 0;
}

export const chromeCommand: Command = {
  name: 'chrome',
  summary: 'Google Chrome windows and tabs: list them, bring one to the front, pin tabs (macOS; the switcher\'s Chrome category)',
  group: 'Tools',
  usage:
    'pf chrome [windows [--json] | focus <window-id> [--tab <tab-id>] | focus --pin <pin-id> | pin <window-id> <tab-id> | unpin <pin-id> | unpin <window-id> <tab-id> | pins [--json] | status [--json] | driver [auto|bridge|applescript]] [--dry-run]',
  async run(_ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const dryRun = takeFlag(rest, '--dry-run');
    if (takeFlag(rest, '--help', '-h')) {
      process.stdout.write(USAGE + '\n');
      return 0;
    }
    const sub = rest.shift() ?? 'windows';
    if (sub === 'focus') return runFocus(rest, dryRun);
    if (sub === 'pin') return runPin(rest, dryRun);
    if (sub === 'unpin') return runUnpin(rest, dryRun);
    if (sub === 'status') {
      if (rest.length) return problem({ error: `unexpected "${rest[0]}"\n${USAGE}` }, 2);
      return runStatus(json);
    }
    if (sub === 'driver') return runDriver(rest);
    if (sub === 'pins') {
      if (rest.length) return problem({ error: `unexpected "${rest[0]}"\n${USAGE}` }, 2);
      return runPins(json);
    }
    if (sub !== 'windows' && sub !== 'list' && sub !== 'ls') return problem({ error: `unknown subcommand "${sub}"\n${USAGE}` }, 2);
    if (rest.length) return problem({ error: `unexpected "${rest[0]}"\n${USAGE}` }, 2);
    return runWindows(json);
  },
};
