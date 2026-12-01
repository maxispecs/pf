import type { Command } from '@pulpfixer/kit/types';
import { parseHotkey } from '@pulpfixer/kit/hotkey';
import { setSuiteSetting, shortHome, suiteSetting, unsetSuiteSetting } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import type { AgentsInfo } from '../switcher/agents.js';
import { installSwitcher, refreshHelper, switcherStatus, uninstallSwitcher } from '../switcher/install.js';
import { cursorStoragePath, listWindows, switcherJson } from '../switcher/windows.js';

const USAGE = `Usage:
  pf switcher [status]                   is the hotkey helper installed and running
  pf switcher list [--json] [--open-only]
                                         the open Cursor windows, then the folders in Cursor's history (the helper searches those
                                         too and opens them in a new window), with tone color and logo
  pf switcher install [--yes] [--dry-run]
                                         compile the hotkey helper (needs the Xcode command line tools) and start it at login
  pf switcher uninstall [--yes] [--dry-run]
                                         stop the helper and remove it
  pf switcher config [set <hotkey> | unset]
                                         show or change the hotkey (option+space, ctrl+option+k, ...)`;

function problem(message: string, code = 1, hint?: string): number {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  if (hint) process.stderr.write(`  ${out().dim(hint)}\n`);
  return code;
}

function agentLine(a: AgentsInfo, c: ReturnType<typeof out>): string {
  const latest = a.latest ? a.latest.title : c.dim('no agents yet');
  return a.running > 0 ? `${c.green('●')} ${a.running} running  ${latest}` : `${c.dim('○')} ${latest}`;
}

function runList(json: boolean, openOnly: boolean): number {
  const got = listWindows(undefined, undefined, { recent: !openOnly });
  if ('error' in got) return problem(got.error, 1, got.hint);
  if (json) {
    process.stdout.write(JSON.stringify(switcherJson(got.windows), null, 2) + '\n');
    return 0;
  }
  const c = out();
  if (!got.windows.length) {
    process.stdout.write(c.dim('no Cursor windows are open (as far as Cursor has recorded)') + '\n');
    return 0;
  }
  process.stdout.write(
    table(
      ['project', 'state', 'agents', 'tone', 'logo', 'folder'],
      got.windows.map((w) => [
        w.active ? c.bold(`${w.name} *`) : w.name,
        w.open ? c.green('open') : c.dim('history'),
        agentLine(w.agents, c),
        w.color,
        w.logo ? shortHome(w.logo) : c.dim('none'),
        c.dim(shortHome(w.path)),
      ]),
      c,
    ) + '\n',
  );
  process.stdout.write(c.dim(`* last active  ·  from ${shortHome(cursorStoragePath())}`) + '\n');
  return 0;
}

function runStatus(json: boolean): number {
  const s = switcherStatus();
  if (json) {
    process.stdout.write(JSON.stringify({ supported: s.supported, installed: s.installed, running: s.running, hotkey: s.hotkey, app: s.paths.app }, null, 2) + '\n');
    return 0;
  }
  const c = out();
  const w = (line: string) => process.stdout.write(line + '\n');
  if (!s.supported) {
    w(c.dim('the window switcher is for macOS only'));
    return 0;
  }
  w(`${c.bold('Cursor window switcher')}  ${s.installed ? (s.running ? c.green('running') : c.yellow('installed, not running')) : c.dim('not installed')}`);
  w(`  hotkey  ${c.bold(s.hotkey)}`);
  if (s.installed) w(`  app     ${c.dim(shortHome(s.paths.app))}`);
  w(s.installed ? c.dim('  try the data it shows: ') + termLine('pf switcher list', c) : c.dim('  install: ') + termLine('pf switcher install', c));
  return 0;
}

function runConfig(args: string[]): number {
  const [action = 'show', ...rest] = args;
  const c = out();
  if (action === 'show') {
    const v = suiteSetting('switcherHotkey')!;
    process.stdout.write(`${c.bold('hotkey')}  ${v.value}  ${c.dim(`(${v.source}; default ${v.default})`)}\n`);
    process.stdout.write(c.dim('change: ') + termLine('pf switcher config set <hotkey>', c) + '\n');
    return 0;
  }
  if (action !== 'set' && action !== 'unset') return problem(`unknown config command "${action}"\n${USAGE}`, 2);
  let value: string | undefined;
  if (action === 'set') {
    value = rest.join(' ');
    if (!value.trim()) return problem(`which hotkey? like option+space\n${USAGE}`, 2);
    const parsed = parseHotkey(value);
    if ('error' in parsed) return problem(parsed.error, 2);
  } else if (rest.length) {
    return problem(`unexpected "${rest.join(' ')}"\n${USAGE}`, 2);
  }
  const done = action === 'set' ? setSuiteSetting('switcherHotkey', value!) : unsetSuiteSetting('switcherHotkey');
  if (!done.ok) return problem(done.error, done.kind === 'save' ? 1 : 2);
  process.stdout.write(`${c.green('✔')} hotkey is ${c.bold(suiteSetting('switcherHotkey')!.value)}\n`);
  if (done.value === 'cmd+space') process.stderr.write(`${badgeLabel('warning', err())} cmd+space is Spotlight's own hotkey\n`);
  const note = refreshHelper();
  if (note) process.stdout.write(c.dim(note) + '\n');
  return 0;
}

export const switcherCommand: Command = {
  name: 'switcher',
  summary: 'Hotkey window switcher for Cursor, with each project\'s logo and tone color (macOS)',
  group: 'Tools',
  usage: 'pf switcher [status | list [--json] [--open-only] | install [--yes] [--dry-run] | uninstall [--yes] [--dry-run] | config [set <hotkey> | unset]]',
  async run(_ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const yes = takeFlag(rest, '--yes', '-y');
    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const openOnly = takeFlag(rest, '--open-only');
    const sub = rest.shift() ?? 'status';
    const known = ['status', 'list', 'ls', 'install', 'uninstall', 'config'];
    if (!known.includes(sub)) return problem(`unknown subcommand "${sub}"\n${USAGE}`, 2);
    if (sub !== 'config') {
      const extra = rest.find((a) => a.startsWith('-')) ?? rest[0];
      if (extra !== undefined) return problem(`unexpected "${extra}"\n${USAGE}`, 2);
    }
    switch (sub) {
      case 'status':
        return runStatus(json);
      case 'list':
      case 'ls':
        return runList(json, openOnly);
      case 'install':
        return installSwitcher({ yes, dryRun });
      case 'uninstall':
        return uninstallSwitcher({ yes, dryRun });
      default:
        return runConfig(rest);
    }
  },
};
