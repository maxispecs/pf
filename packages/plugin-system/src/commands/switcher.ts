import fs from 'node:fs';
import type { Command } from '@pulpfixer/kit/types';
import { parseHotkey } from '@pulpfixer/kit/hotkey';
import { setSuiteSetting, shortHome, suiteSetting, unsetSuiteSetting } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import type { AgentsInfo } from '../switcher/agents.js';
import { refreshService } from '../service/install.js';
import { activityFile, cleanActivityPath, recordActivity } from '../switcher/activity.js';
import { closeDir, requestClose } from '../switcher/close.js';
import { findNotes, listNotes, pinNote, pinsFile, unpinNote } from '../switcher/notes.js';
import { cacheLogos } from '../switcher/logos.js';
import { cursorStoragePath, listWindows, switcherJson } from '../switcher/windows.js';

const USAGE = `Usage:
  pf switcher [list] [--json] [--open-only]
                                         the open Cursor windows, most recently used first, then the folders in Cursor's history
                                         (the switcher searches those too and opens them in a new window), with tone color and logo
  pf switcher record <folder>            log that a folder was just used (the switcher runs it when you pick a row)
  pf switcher close <folder> [--dry-run] ask the Cursor window of a folder to close (the Delete key in Active): the pulpfixer
                                         extension in that window does it, so no Accessibility permission is needed
  pf switcher notes [--json]             the Notes category: notes pinned by pf, Obsidian's Bookmarks and the notes last open, in the
                                         Obsidian vaults the suite set up (pf suite enable obsidian)
  pf switcher notes find <text> [--json] any note of those vaults by name (the panel's search; pin one from there)
  pf switcher notes pin <note> [--vault <name>] [--dry-run]
  pf switcher notes unpin <note> [--vault <name>] [--dry-run]
                                         pin a note (a path inside the vault, or an absolute one) or take its pin away
  pf switcher config [set <hotkey> | unset] [--no-restart]
                                         show or change the hotkey (option+space, ctrl+option+k, ...); --no-restart only rewrites
                                         service.json (the Settings window reloads the service itself)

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

/** `just now`, `5m ago`, `3h ago`, `2d ago`. */
export function usedAgo(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** The one folder argument of `record` / `close`: an absolute folder or `.code-workspace` file that exists, else a usage error (code 2). */
function folderArg(sub: string, args: string[]): { folder: string } | { code: number } {
  if (args.length !== 1) return { code: problem(`which folder? pf switcher ${sub} <folder>\n${USAGE}`, 2) };
  const folder = cleanActivityPath(args[0]);
  if (!folder) return { code: problem(`"${args[0]}" is not an absolute path`, 2) };
  let usable = false;
  try {
    const st = fs.statSync(folder);
    usable = st.isDirectory() || (st.isFile() && folder.endsWith('.code-workspace'));
  } catch {
    // missing
  }
  if (!usable) return { code: problem(`${folder} is not a folder or .code-workspace file`, 2) };
  return { folder };
}

function runClose(args: string[], dryRun: boolean): number {
  const got = folderArg('close', args);
  if ('code' in got) return got.code;
  const c = out();
  if (dryRun) {
    process.stdout.write(`${c.dim('-')} would ask the Cursor window of ${c.bold(shortHome(got.folder))} to close\n`);
    return 0;
  }
  try {
    requestClose(got.folder);
  } catch (e) {
    return problem(`could not write in ${shortHome(closeDir())}: ${(e as Error).message}`);
  }
  process.stdout.write(`${c.green('✔')} asked the Cursor window of ${c.bold(shortHome(got.folder))} to close ${c.dim('(the pulpfixer extension in that window does it)')}\n`);
  return 0;
}

function runRecord(args: string[]): number {
  const got = folderArg('record', args);
  if ('code' in got) return got.code;
  const folder = got.folder;
  try {
    recordActivity(folder, 'switcher');
  } catch (e) {
    return problem(`could not write ${shortHome(activityFile())}: ${(e as Error).message}`);
  }
  return 0;
}

function runList(json: boolean, openOnly: boolean): number {
  const got = listWindows(undefined, undefined, { recent: !openOnly });
  if ('error' in got) return problem(got.error, 1, got.hint);
  cacheLogos(got.windows);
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
      ['project', 'state', 'used', 'agents', 'tone', 'logo', 'folder'],
      got.windows.map((w) => [
        w.active ? c.bold(`${w.name} *`) : w.name,
        w.open ? c.green('open') : c.dim('history'),
        w.lastUsed ? usedAgo(w.lastUsed) : c.dim('-'),
        agentLine(w.agents, c),
        w.color,
        w.logo ? shortHome(w.logo) : c.dim('none'),
        c.dim(shortHome(w.path)),
      ]),
      c,
    ) + '\n',
  );
  process.stdout.write(c.dim(`* last active  ·  windows from ${shortHome(cursorStoragePath())}, order of use from ${shortHome(activityFile())}`) + '\n');
  return 0;
}

function runNotes(args: string[], json: boolean, dryRun: boolean): number {
  const vault = takeOption(args, '--vault');
  const [action = 'list', ...rest] = args;
  const c = out();
  if (action === 'list' || action === 'ls' || action === 'find') {
    const finding = action === 'find';
    if (finding && !rest.length) return problem(`what to look for? pf switcher notes find <text>\n${USAGE}`, 2);
    if (!finding && rest.length) return problem(`unexpected "${rest[0]}"\n${USAGE}`, 2);
    const got = finding ? findNotes(rest.join(' ')) : listNotes();
    if ('error' in got) return problem(got.error);
    if (json) {
      process.stdout.write(JSON.stringify(got, null, 2) + '\n');
      return 0;
    }
    if (!got.vaults.length) {
      process.stdout.write(c.dim('no Obsidian vault is set up by the suite') + '\n');
      process.stderr.write(`  ${c.dim('apply it: ')}${termLine('pf suite enable obsidian', c)}\n`);
      return 0;
    }
    if (!got.notes.length) {
      process.stdout.write(c.dim(finding ? 'no note matches' : 'no pinned, bookmarked or recent notes') + '\n');
      return 0;
    }
    process.stdout.write(
      table(
        ['note', 'how', 'vault', 'folder'],
        got.notes.map((n) => [
          n.title,
          n.pinned ? c.green('pinned') : n.bookmarked ? 'bookmark' : c.dim(n.source === 'found' ? 'in vault' : 'recent'),
          n.vault,
          c.dim(n.folder || '-'),
        ]),
        c,
      ) + '\n',
    );
    process.stdout.write(c.dim(`pins in ${shortHome(pinsFile())}  ·  pin one: pf switcher notes pin <note>`) + '\n');
    return 0;
  }
  if (action !== 'pin' && action !== 'unpin') return problem(`unknown notes command "${action}"\n${USAGE}`, 2);
  if (rest.length !== 1) return problem(`which note? pf switcher notes ${action} <note>\n${USAGE}`, 2);
  const done = (action === 'pin' ? pinNote : unpinNote)(rest[0]!, vault, { dryRun });
  if (!done.ok) return problem(done.error, done.code);
  const verb = action === 'pin' ? (dryRun ? 'would pin' : 'pinned') : dryRun ? 'would unpin' : 'unpinned';
  const noop = action === 'pin' ? 'already pinned' : 'was not pinned';
  process.stdout.write(`${done.changed ? c.green('✔') : c.dim('-')} ${done.changed ? verb : noop} ${c.bold(done.path)} ${c.dim(`(${done.vault.name})`)}\n`);
  return 0;
}

function runConfig(args: string[], noRestart = false): number {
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
  const note = refreshService({ restart: !noRestart });
  if (note) process.stdout.write(c.dim(note) + '\n');
  return 0;
}

export const switcherCommand: Command = {
  name: 'switcher',
  summary: 'The data and hotkey of the Cursor window switcher: windows with each project\'s logo and tone color (the panel is a pulpfixer service module)',
  group: 'Tools',
  usage: 'pf switcher [list [--json] [--open-only] | record <folder> | close <folder> [--dry-run] | notes [--json] [find <text> | pin|unpin <note> [--vault <name>]] | config [set <hotkey> | unset] [--no-restart]]',
  async run(_ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const openOnly = takeFlag(rest, '--open-only');
    const dryRun = takeFlag(rest, '--dry-run');
    const noRestart = takeFlag(rest, '--no-restart');
    const sub = rest.shift() ?? 'list';
    const known = ['list', 'ls', 'record', 'close', 'notes', 'config'];
    if (!known.includes(sub)) return problem(`unknown subcommand "${sub}"\n${USAGE}`, 2);
    if (sub === 'record') return runRecord(rest);
    if (sub === 'close') return runClose(rest, dryRun);
    if (sub === 'notes') return runNotes(rest, json, dryRun);
    if (sub !== 'config') {
      const extra = rest.find((a) => a.startsWith('-')) ?? rest[0];
      if (extra !== undefined) return problem(`unexpected "${extra}"\n${USAGE}`, 2);
    }
    if (noRestart && sub !== 'config') return problem(`--no-restart only goes with config\n${USAGE}`, 2);
    return sub === 'config' ? runConfig(rest, noRestart) : runList(json, openOnly);
  },
};
