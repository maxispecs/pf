import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { checkId, focusChrome, listChrome, type ChromeError } from '../chrome.js';

const USAGE = `Usage:
  pf chrome [windows] [--json]           the open Google Chrome windows, frontmost first, with the visible tab and the tab count
                                         (the switcher's Chrome category reads this; --json is for it)
  pf chrome focus <window-id> [--tab <tab-id>] [--dry-run]
                                         bring a window (and one of its tabs) to the front

macOS only: pf asks Chrome through AppleScript, so macOS asks once whether this app may control Google Chrome.
Titles and sites are shown, never full URLs. Chrome is never started by listing.`;

function problem(e: ChromeError | { error: string; hint?: string; code?: number }, code?: number): number {
  process.stderr.write(`${badgeLabel('error', err())} ${e.error}\n`);
  if ('hint' in e && e.hint) process.stderr.write(`  ${out().dim(e.hint)}\n`);
  return code ?? ('code' in e && e.code ? e.code : 1);
}

function runWindows(json: boolean): number {
  const got = listChrome();
  if ('error' in got) return problem(got);
  if (json) {
    process.stdout.write(JSON.stringify(got, null, 2) + '\n');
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
  const tab = takeOption(args, '--tab');
  if (args.length !== 1) return problem({ error: `which window? pf chrome focus <window-id>\n${USAGE}` }, 2);
  const id = args[0]!;
  if (!checkId(id)) return problem({ error: `"${id}" is not a window id (digits, from pf chrome windows)` }, 2);
  if (tab !== undefined && !checkId(tab)) return problem({ error: `"${tab}" is not a tab id (digits, from pf chrome windows --json)` }, 2);
  const c = out();
  if (dryRun) {
    process.stdout.write(`${c.dim('would focus')} Chrome window ${c.bold(id)}${tab ? ` tab ${c.bold(tab)}` : ''}\n`);
    return 0;
  }
  const failed = focusChrome(id, tab);
  return failed ? problem(failed) : 0;
}

export const chromeCommand: Command = {
  name: 'chrome',
  summary: 'Google Chrome windows and tabs: list them, bring one to the front (macOS; the switcher\'s Chrome category)',
  group: 'Tools',
  usage: 'pf chrome [windows [--json] | focus <window-id> [--tab <tab-id>] [--dry-run]]',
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
    if (sub !== 'windows' && sub !== 'list' && sub !== 'ls') return problem({ error: `unknown subcommand "${sub}"\n${USAGE}` }, 2);
    if (rest.length) return problem({ error: `unexpected "${rest[0]}"\n${USAGE}` }, 2);
    return runWindows(json);
  },
};
