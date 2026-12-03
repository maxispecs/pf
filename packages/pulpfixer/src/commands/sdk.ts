import type { Context } from '@pulpfixer/kit/context';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { interactive, takeFlag } from '@pulpfixer/kit/util';
import { newAction } from './action.js';
import { makeNew, type NewKind } from './new.js';
import { applyTemplate } from './template.js';

/**
 * `pf sdk`: make the things pf can be extended with, from one menu.
 *
 *   pf sdk                                   menu: scratch actions, or a new repo of some kind
 *   pf sdk scratch [script|pipes|queries|bundle] [<name>] [pf action new flags]
 *   pf sdk repo <query|pipe|io|plugin|skill|scratch|empty> [<name>] [template flags]
 *   pf sdk list [--json]                     every kind, what it makes and where it lands
 *
 * It scaffolds nothing itself: a scratch action is `pf action new`, a query / pipe / scratch / empty repo is
 * `pf new`, an IO adapter / plugin / skill repo is `pf template apply`. Every flag, `--dry-run` and the
 * no-terminal behaviour are those commands'. A new kind is one row of `SDK_KINDS`.
 */

const USAGE = `Usage:
  pf sdk                                     menu: a scratch action or a new repo
  pf sdk scratch [script|pipes|queries|bundle] [<name>] [--repo|--global] [--summary <text>] [--dry-run]
                                             a scratch action (pf action new); without a kind it asks
  pf sdk repo <kind> [<name>] [<template flags>] [--dir <path>] [--dry-run] [--no-git] [--no-repo]
                                             a new repo; kind is one of: query, pipe, io, plugin, skill, scratch, empty
  pf sdk list [--json]                       every kind, what it makes and where it lands`;

export type SdkGroup = 'scratch' | 'repo';

/** What a kind hands the work to. */
export type SdkVia = { via: 'action'; flag: string } | { via: 'new'; kind: NewKind } | { via: 'template'; template: string };

export type SdkKind = {
  group: SdkGroup;
  /** The word after `pf sdk scratch` / `pf sdk repo`; unique within its group. */
  id: string;
  label: string;
  /** One line for the menu. */
  hint: string;
  /** Where the result lands. */
  where: string;
  /** The bundled skill the agent follows to fill the result in (the template's "Next:" steps name it), when there is one. */
  skill?: string;
} & SdkVia;

const ACTION_WHERE = '~/.pf/actions/<name> (everywhere) or <repo>/.pf/actions/<name> (this repo, never committed)';

/** Everything `pf sdk` can make. The menu, `pf sdk list`, the usage text and the tests all read this. */
export const SDK_KINDS: SdkKind[] = [
  { group: 'scratch', id: 'script', label: 'Script', hint: 'a command line or file that runs in its own folder', where: ACTION_WHERE, via: 'action', flag: '--script' },
  { group: 'scratch', id: 'pipes', label: 'Pipes', hint: 'scripted IO, like a database to CSV', where: ACTION_WHERE, via: 'action', flag: '--pipes' },
  { group: 'scratch', id: 'queries', label: 'Queries', hint: 'named SQL queries on one connection', where: ACTION_WHERE, via: 'action', flag: '--queries' },
  { group: 'scratch', id: 'bundle', label: 'Pipes and queries', hint: 'both in one action', where: ACTION_WHERE, via: 'action', flag: '--bundle' },
  { group: 'repo', id: 'query', label: 'Query package', hint: 'a repo of named database queries (@pulpfixer/query-<name>)', where: '<repos folder>/query-<name>', via: 'new', kind: 'query', skill: 'query-package' },
  { group: 'repo', id: 'pipe', label: 'Pipe package', hint: 'a repo of scripted IO, like db to csv (@pulpfixer/pipe-<name>)', where: '<repos folder>/pipe-<name>', via: 'new', kind: 'pipe', skill: 'pipe-package' },
  { group: 'repo', id: 'io', label: 'IO adapter', hint: 'a new kind of input and output for pipes (@pulpfixer/io-<name>)', where: '<repos folder>/io-<name>', via: 'template', template: 'io-adapter', skill: 'io-adapter' },
  { group: 'repo', id: 'plugin', label: 'Plugin', hint: 'new pf commands, menu entries and tools (@pf-plugins/<name>)', where: '<repos folder>/plugin-<name>', via: 'template', template: 'plugin', skill: 'plugin' },
  { group: 'repo', id: 'skill', label: 'Skill', hint: 'instructions an agent can run (@pf-skills/<name>)', where: '<repos folder>/skill-<name>', via: 'template', template: 'skill', skill: 'skill' },
  { group: 'repo', id: 'scratch', label: 'Scratch repo', hint: 'a repo to try things in, with a sample CLI, tests and a pf command', where: '<repos folder>/<name>', via: 'new', kind: 'scratch' },
  { group: 'repo', id: 'empty', label: 'Empty repo', hint: 'an empty folder with git and pf, nothing else', where: '<repos folder>/<name>', via: 'new', kind: 'empty' },
];

const GROUPS: { id: SdkGroup; label: string; hint: string }[] = [
  { id: 'scratch', label: 'Scratch action', hint: 'a small action of your own, in a folder under ~/.pf (or this repo)' },
  { id: 'repo', label: 'New repo', hint: 'a package, plugin, skill or plain repo, set up for pf' },
];

export const kindsOf = (group: SdkGroup): SdkKind[] => SDK_KINDS.filter((k) => k.group === group);
export const findKind = (group: SdkGroup, id: string): SdkKind | undefined => SDK_KINDS.find((k) => k.group === group && k.id === id);

/** The command line that makes one kind without the menu. */
export const commandOf = (k: SdkKind): string => `pf sdk ${k.group} ${k.id}`;

const fail = (msg: string, code = 1): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${msg}\n`);
  return code;
};

/** Hand the work to the command that owns it. `args` are what followed the kind. Each of them prints its own "Next:" steps. */
export function makeKind(ctx: Context, k: SdkKind, args: string[]): Promise<number> {
  if (k.via === 'action') return newAction(ctx, [k.flag, ...args]);
  if (k.via === 'new') return makeNew(ctx.cwd, k.kind, args);
  return applyTemplate(ctx.cwd, [k.template, ...args]);
}

function list(json: boolean): number {
  if (json) {
    process.stdout.write(
      JSON.stringify({ schema: 1, kinds: SDK_KINDS.map((k) => ({ group: k.group, id: k.id, label: k.label, summary: k.hint, where: k.where, command: commandOf(k), skill: k.skill ?? null })) }, null, 2) + '\n',
    );
    return 0;
  }
  const c = out();
  const w = (s: string) => process.stdout.write(`${s}\n`);
  for (const g of GROUPS) {
    w(c.bold(g.label) + c.dim(`  ${g.hint}`));
    const width = Math.max(...kindsOf(g.id).map((k) => commandOf(k).length));
    for (const k of kindsOf(g.id)) w(`  ${c.bold(commandOf(k).padEnd(width))}  ${k.hint}${c.dim(`  -> ${k.where}`)}`);
    w('');
  }
  return 0;
}

async function menu(ctx: Context): Promise<number> {
  const group = await pick<SdkGroup>('SDK: what do you want to make?', GROUPS.map((g) => ({ value: g.id, label: g.label, hint: g.hint })), { search: false });
  if (!group) return 130;
  const title = GROUPS.find((g) => g.id === group)!.label;
  const id = await pick<string>(title, kindsOf(group).map((k) => ({ value: k.id, label: k.label, hint: k.hint, detail: `lands in ${k.where}` })), { search: false });
  if (!id) return 130;
  const k = findKind(group, id)!;
  const c = err();
  process.stderr.write(`${c.dim('same without the menu:')} ${termLine(commandOf(k), c)}\n`);
  return makeKind(ctx, k, []);
}

export const sdkCommand: Command = {
  name: 'sdk',
  summary: 'Make scratch actions, plugins, skills, packages and repos from one menu',
  group: 'Tools',
  usage: 'pf sdk [scratch [script|pipes|queries|bundle] | repo <query|pipe|io|plugin|skill|scratch|empty> | list] [<name>] [--dry-run]',
  async run(ctx, args) {
    const [sub, ...rest] = args;
    if (!sub) {
      if (interactive()) return menu(ctx);
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
    if (sub === 'help' || sub === '--help' || sub === '-h') return (process.stdout.write(`${USAGE}\n`), 0);
    if (sub === 'list' || sub === 'ls') {
      const json = takeFlag(rest, '--json');
      if (rest.length) return fail(`unexpected ${rest.join(' ')}`, 2);
      return list(json);
    }
    if (sub === 'scratch') {
      // The kind is optional: without it `pf action new` asks (a terminal) or makes a script.
      const kind = rest[0] !== undefined ? findKind('scratch', rest[0]) : undefined;
      if (kind) return makeKind(ctx, kind, rest.slice(1));
      return newAction(ctx, rest);
    }
    if (sub === 'repo') {
      const id = rest.shift();
      if (!id || id.startsWith('-')) {
        if (id === undefined && interactive()) {
          const picked = await pick<string>('New repo', kindsOf('repo').map((k) => ({ value: k.id, label: k.label, hint: k.hint, detail: `lands in ${k.where}` })), { search: false });
          if (!picked) return 130;
          return makeKind(ctx, findKind('repo', picked)!, []);
        }
        process.stderr.write(`${USAGE}\n`);
        return 2;
      }
      const kind = findKind('repo', id);
      if (!kind) return fail(`unknown repo kind "${id}" (one of ${kindsOf('repo').map((k) => k.id).join(', ')})`, 2);
      return makeKind(ctx, kind, rest);
    }
    process.stderr.write(`${badgeLabel('error', err())} unknown "${sub}"\n${USAGE}\n`);
    return 2;
  },
};
