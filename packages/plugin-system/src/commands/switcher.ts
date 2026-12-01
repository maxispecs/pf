import type { Command } from '@pulpfixer/kit/types';
import { parseHotkey } from '@pulpfixer/kit/hotkey';
import { setSuiteSetting, shortHome, suiteSetting, unsetSuiteSetting } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import type { AgentsInfo } from '../switcher/agents.js';
import { refreshService } from '../service/install.js';
import { cursorStoragePath, listWindows, switcherJson } from '../switcher/windows.js';

const USAGE = `Usage:
  pf switcher [list] [--json] [--open-only]
                                         the open Cursor windows, then the folders in Cursor's history (the switcher searches those
                                         too and opens them in a new window), with tone color and logo
  pf switcher config [set <hotkey> | unset]
                                         show or change the hotkey (option+space, ctrl+option+k, ...)

The hotkey panel itself is a module of the pulpfixer service: pf service install`;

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
  const note = refreshService();
  if (note) process.stdout.write(c.dim(note) + '\n');
  return 0;
}

export const switcherCommand: Command = {
  name: 'switcher',
  summary: 'The data and hotkey of the Cursor window switcher: windows with each project\'s logo and tone color (the panel is a pulpfixer service module)',
  group: 'Tools',
  usage: 'pf switcher [list [--json] [--open-only] | config [set <hotkey> | unset]]',
  async run(_ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const openOnly = takeFlag(rest, '--open-only');
    const sub = rest.shift() ?? 'list';
    const known = ['list', 'ls', 'config'];
    if (!known.includes(sub)) return problem(`unknown subcommand "${sub}"\n${USAGE}`, 2);
    if (sub !== 'config') {
      const extra = rest.find((a) => a.startsWith('-')) ?? rest[0];
      if (extra !== undefined) return problem(`unexpected "${extra}"\n${USAGE}`, 2);
    }
    return sub === 'config' ? runConfig(rest) : runList(json, openOnly);
  },
};
