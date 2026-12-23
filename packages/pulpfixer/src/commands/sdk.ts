import fs from 'node:fs';
import path from 'node:path';
import { listTools, loadRepoConfig } from '@pulpfixer/kit/config';
import { buildContext, type Context } from '@pulpfixer/kit/context';
import { detectPackageRepo } from '@pulpfixer/kit/detect/package-repo';
import { listRepoRecords, readRepoRecord } from '@pulpfixer/kit/repo-link';
import { actionsDir, scanScratchActions, type ScratchAction } from '@pulpfixer/kit/scratch-actions';
import { reposDir, shortHome } from '@pulpfixer/kit/suite-settings';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { interactive, takeFlag, takeOption } from '@pulpfixer/kit/util';
import { loadFailures } from '../plugins/loader.js';
import { installedPlugins } from '../plugins/registry.js';
import { newAction } from './action.js';
import { makeNew, type NewKind } from './new.js';
import { repoCommand } from './repo.js';
import { applyTemplate, type CreatedReport } from './template.js';

/**
 * `pf sdk`: make the things pf can be extended with, from one menu.
 *
 *   pf sdk                                   menu: scratch actions, or a new repo of some kind
 *   pf sdk scratch [script|pipes|queries|bundle] [<name>] [pf action new flags]
 *   pf sdk repo <query|pipe|anon|io|plugin|skill|scratch|empty> [<name>] [template flags]
 *   pf sdk list [--json]                     every kind, what it makes and where it lands
 *   pf sdk create <name> --what scratch|pipe|query|anon --where local|repo [--layout simple|multi] [--summary <text>] [--driver <db>] [--json]
 *                                            make one without a menu or a question (the desktop app's Create screen)
 *   pf sdk library [--json]                  scratch actions, scratch / pipe / query repos, and imported packages
 *   pf sdk library add <dir> [--json]        remember a scratch, pipe or query folder (pf repo --no-deploy there)
 *
 * It scaffolds nothing itself: a scratch action is `pf action new`, a query / pipe / anonymization / scratch / empty repo is
 * `pf new`, an IO adapter / plugin / skill repo is `pf template apply`. Every flag, `--dry-run` and the
 * no-terminal behaviour are those commands'. A new kind is one row of `SDK_KINDS`.
 */

const USAGE = `Usage:
  pf sdk                                     menu: a scratch action or a new repo
  pf sdk scratch [script|pipes|queries|bundle|toolset|pipes-saga|queries-saga] [<name>] [--repo|--global] [--summary <text>] [--dry-run]
                                             a scratch action (pf action new); without a kind it asks
  pf sdk repo <kind> [<name>] [<template flags>] [--dir <path>] [--dry-run] [--no-git] [--no-repo]
                                             a new repo; kind is one of: query, pipe, anon, io, plugin, skill, scratch, empty, scratch-multi, pipe-multi, query-multi
  pf sdk list [--json]                       every kind, what it makes and where it lands
  pf sdk create <name> --what <scratch|pipe|query|anon> --where <local|repo> [--layout <simple|multi>] [--summary <text>] [--driver <db>] [--dry-run] [--no-git] [--json]
                                             one thing, no questions (multi-level: toolsets for a scratch, a saga of stages for pipe and query): locally is a scratch action in ~/.pf/actions,
                                             a repo is a new repo in the repos folder (--json prints where it went)
  pf sdk library [--json]                    scratch actions, scratch / pipe / query repos, and imported packages
  pf sdk library add <dir> [--json]          remember a scratch, pipe or query folder (pf repo --no-deploy), then it shows in the library`;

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
  { group: 'scratch', id: 'toolset', label: 'Toolset', hint: 'tools grouped in a submenu, with a nested toolset to grow from (pf <set> <tool>)', where: ACTION_WHERE, via: 'action', flag: '--toolset-sample' },
  { group: 'scratch', id: 'pipes-saga', label: 'Pipes with a saga', hint: 'scripted IO as a saga of stages: import, process, output', where: ACTION_WHERE, via: 'action', flag: '--pipes-saga' },
  { group: 'scratch', id: 'queries-saga', label: 'Queries with a saga', hint: 'named SQL queries as a saga of stages: prepare, load, report', where: ACTION_WHERE, via: 'action', flag: '--queries-saga' },
  { group: 'repo', id: 'query', label: 'Query package', hint: 'a repo of named database queries (@pulpfixer/query-<name>)', where: '<repos folder>/query-<name>', via: 'new', kind: 'query', skill: 'query-package' },
  { group: 'repo', id: 'pipe', label: 'Pipe package', hint: 'a repo of scripted IO, like db to csv (@pulpfixer/pipe-<name>)', where: '<repos folder>/pipe-<name>', via: 'new', kind: 'pipe', skill: 'pipe-package' },
  { group: 'repo', id: 'anon', label: 'Anonymization project', hint: 'connections to databases and S3 buckets, mxspec policies and jobs that run in parallel processes (pf <name>)', where: '<repos folder>/<name>', via: 'new', kind: 'anon', skill: 'mxspec' },
  { group: 'repo', id: 'io', label: 'IO adapter', hint: 'a new kind of input and output for pipes (@pulpfixer/io-<name>)', where: '<repos folder>/io-<name>', via: 'template', template: 'io-adapter', skill: 'io-adapter' },
  { group: 'repo', id: 'plugin', label: 'Plugin', hint: 'new pf commands, menu entries and tools (@pf-plugins/<name>)', where: '<repos folder>/plugin-<name>', via: 'template', template: 'plugin', skill: 'plugin' },
  { group: 'repo', id: 'skill', label: 'Skill', hint: 'instructions an agent can run (@pf-skills/<name>)', where: '<repos folder>/skill-<name>', via: 'template', template: 'skill', skill: 'skill' },
  { group: 'repo', id: 'scratch', label: 'Scratch repo', hint: 'a repo to try things in, with a sample CLI, tests and a pf command', where: '<repos folder>/<name>', via: 'new', kind: 'scratch' },
  { group: 'repo', id: 'scratch-multi', label: 'Scratch repo, multi-level', hint: 'a scratch repo whose pf commands are toolsets with a nested toolset (pf data fetch list)', where: '<repos folder>/<name>', via: 'new', kind: 'scratch-multi' },
  { group: 'repo', id: 'pipe-multi', label: 'Pipe package, multi-level', hint: 'a pipe package whose sample is a saga of stages: import, process, output (@pulpfixer/pipe-<name>)', where: '<repos folder>/pipe-<name>', via: 'new', kind: 'pipe-multi', skill: 'pipe-package' },
  { group: 'repo', id: 'query-multi', label: 'Query package, multi-level', hint: 'a query package whose sample is a saga of stages: prepare, load, report (@pulpfixer/query-<name>)', where: '<repos folder>/query-<name>', via: 'new', kind: 'query-multi', skill: 'query-package' },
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
export function makeKind(ctx: Context, k: SdkKind, args: string[], report?: CreatedReport): Promise<number> {
  if (k.via === 'action') return newAction(ctx, [k.flag, ...args], report);
  if (k.via === 'new') return makeNew(ctx.cwd, k.kind, args, report);
  return applyTemplate(ctx.cwd, [k.template, ...args], report);
}

// ---- create: the three things people make most, in the two places they make them ----

export type CreateWhat = 'scratch' | 'pipe' | 'query' | 'anon';
export type CreateLayout = 'simple' | 'multi';
export type CreateWhere = 'local' | 'repo';

/** What can be made, in the order a screen lists it. */
export const CREATE_WHATS: { id: CreateWhat; label: string; hint: string }[] = [
  { id: 'scratch', label: 'Scratch', hint: 'something to try: a script, or a small repo with a sample CLI and tests' },
  { id: 'pipe', label: 'Pipe', hint: 'scripted IO: rows from a database or a file to another' },
  { id: 'query', label: 'Query', hint: 'named SQL queries on one database connection' },
  { id: 'anon', label: 'Anonymization', hint: 'a project that copies databases through anonymization policies: import, anonymize, output' },
];

/** How a thing is laid out: one level (as ever) or several (toolsets for a scratch, stages of a saga for pipes and queries). */
export const CREATE_LAYOUTS: { id: CreateLayout; label: string; hint: string }[] = [
  { id: 'simple', label: 'Simple', hint: 'one level: a few commands, pipes or queries' },
  { id: 'multi', label: 'Multi-level', hint: 'for bigger work: toolsets of tools (scratch) or a saga of stages (pipe, query)' },
];

/** Where it can live. */
export const CREATE_WHERES: { id: CreateWhere; label: string; hint: string }[] = [
  { id: 'local', label: 'Locally', hint: 'a folder under ~/.pf/actions on this machine; runs as pf <name>' },
  { id: 'repo', label: 'New repo', hint: 'its own git repo in your repos folder, set up for pf' },
];

/** Databases a query package can start from (the template's own choices). */
export const CREATE_DRIVERS = ['sqlite', 'postgres', 'mysql'];

/** Which `SDK_KINDS` row makes each combination of what, where and layout (a missing one is not offered). */
const CREATE_KIND: Partial<Record<`${CreateWhat}:${CreateWhere}:${CreateLayout}`, { group: SdkGroup; id: string }>> = {
  'scratch:local:simple': { group: 'scratch', id: 'script' },
  'scratch:repo:simple': { group: 'repo', id: 'scratch' },
  'scratch:local:multi': { group: 'scratch', id: 'toolset' },
  'scratch:repo:multi': { group: 'repo', id: 'scratch-multi' },
  'pipe:local:simple': { group: 'scratch', id: 'pipes' },
  'pipe:repo:simple': { group: 'repo', id: 'pipe' },
  'pipe:local:multi': { group: 'scratch', id: 'pipes-saga' },
  'pipe:repo:multi': { group: 'repo', id: 'pipe-multi' },
  'query:local:simple': { group: 'scratch', id: 'queries' },
  'query:repo:simple': { group: 'repo', id: 'query' },
  'query:local:multi': { group: 'scratch', id: 'queries-saga' },
  'query:repo:multi': { group: 'repo', id: 'query-multi' },
  'anon:repo:simple': { group: 'repo', id: 'anon' },
};

/** The file worth opening first in what a combination makes (relative to its folder), when it exists. */
const CREATE_ENTRY: Record<string, string[]> = {
  'scratch:local': ['run.sh'],
  'pipe:local': ['index.mjs'],
  'query:local': ['index.mjs'],
  'scratch:local:multi': ['hello/run.sh'],
  'scratch:repo': ['src/cli.ts', 'src/lib.ts'],
  'pipe:repo': ['src/index.ts'],
  'query:repo': ['src/index.ts'],
  'anon:repo': ['anon.project.json'],
};

export interface CreateChoice {
  what: CreateWhat;
  where: CreateWhere;
  /** `simple` (one level) or `multi` (toolsets or a saga). */
  layout: CreateLayout;
  /** The `SDK_KINDS` row behind it: `scratch:script`, `repo:query`, ... */
  kind: string;
  label: string;
  summary: string;
  /** Where it will land, as a path with `<name>` in it (`~/dev/query-<name>`). */
  lands: string;
  /** Extra inputs it takes besides the name and summary: `driver`. */
  options: string[];
}

/** Every offered combination of what, where and layout, with where each lands now (the repos folder is a setting, so this is read at run time). Simple ones come first. */
export function createChoices(): CreateChoice[] {
  const out: CreateChoice[] = [];
  for (const l of CREATE_LAYOUTS) {
    for (const w of CREATE_WHATS) {
      for (const p of CREATE_WHERES) {
        const ref = CREATE_KIND[`${w.id}:${p.id}:${l.id}`];
        if (!ref) continue;
        const k = findKind(ref.group, ref.id)!;
        const lands = p.id === 'local' ? `${shortHome(actionsDir('global')!)}/<name>` : k.where.replace('<repos folder>', shortHome(reposDir()));
        const label = l.id === 'multi' ? `${w.label}, ${p.label.toLowerCase()}, multi-level` : `${w.label}, ${p.label.toLowerCase()}`;
        out.push({ what: w.id, where: p.id, layout: l.id, kind: `${k.group}:${k.id}`, label, summary: k.hint, lands, options: w.id === 'query' && p.id === 'repo' ? ['driver'] : [] });
      }
    }
  }
  return out;
}

/** The first of `candidates` that exists inside `dir`. */
const firstFile = (dir: string, candidates: string[]): string | null => {
  for (const f of candidates) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
  return null;
};

/**
 * `pf sdk create`: make one thing with no questions. A repo also runs `pf repo --no-deploy` (a new checkout does not ask;
 * deploy is skipped). `--json` prints `{ dir, entry, created }` on stdout and everything else stays on stderr.
 */
async function create(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const json = takeFlag(rest, '--json');
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const offline = takeFlag(rest, '--offline');
  const noGit = takeFlag(rest, '--no-git');
  const what = takeOption(rest, '--what');
  const where = takeOption(rest, '--where');
  const summary = takeOption(rest, '--summary');
  const driver = takeOption(rest, '--driver');
  const layoutOpt = takeOption(rest, '--layout');
  const name = rest[0] !== undefined && !rest[0].startsWith('-') ? rest.shift() : undefined;
  if (rest.length) return fail(`unexpected ${rest.join(' ')}\n${USAGE}`, 2);
  if (!name) return fail(`name it: pf sdk create <name> --what <scratch|pipe|query|anon> --where <local|repo>`, 2);
  if (!CREATE_WHATS.some((w) => w.id === what)) return fail(`--what is one of ${CREATE_WHATS.map((w) => w.id).join(', ')}`, 2);
  if (!CREATE_WHERES.some((p) => p.id === where)) return fail(`--where is one of ${CREATE_WHERES.map((p) => p.id).join(', ')}`, 2);
  if (summary !== undefined && summary.trim() === '') return fail('--summary is empty', 2);
  if (layoutOpt !== undefined && !CREATE_LAYOUTS.some((l) => l.id === layoutOpt)) return fail(`--layout is one of ${CREATE_LAYOUTS.map((l) => l.id).join(', ')}`, 2);
  const layout = (layoutOpt ?? 'simple') as CreateLayout;
  const pair = `${what as CreateWhat}:${where as CreateWhere}` as const;
  const ref = CREATE_KIND[`${pair}:${layout}`];
  if (!ref) {
    const offered = CREATE_LAYOUTS.filter((l) => CREATE_KIND[`${pair}:${l.id}`]).map((l) => l.id);
    return fail(offered.length ? `${what} ${where === 'local' ? 'locally' : 'as a new repo'} has no ${layout} layout (--layout ${offered.join(' or ')})` : `${what} cannot be made ${where === 'local' ? 'locally' : 'as a new repo'}`, 2);
  }
  const takesDriver = pair === 'query:repo';
  if ((noGit || offline) && where === 'local') return fail(`${noGit ? '--no-git' : '--offline'} goes with --where repo`, 2);
  if (driver !== undefined && !takesDriver) return fail('--driver goes with --what query --where repo', 2);
  if (driver !== undefined && !CREATE_DRIVERS.includes(driver)) return fail(`--driver is one of ${CREATE_DRIVERS.join(', ')}`, 2);

  const kind = findKind(ref.group, ref.id)!;
  const tail: string[] = [];
  if (summary !== undefined) tail.push('--summary', summary.trim());
  if (dryRun) tail.push('--dry-run');
  let made: { dir: string; written: boolean } | null = null;
  const report: CreatedReport = (dir, written) => {
    made = { dir, written };
  };
  let code: number;
  if (where === 'local') {
    code = await makeKind(ctx, kind, [name, '--global', ...tail], report);
  } else {
    const extra = [...(takesDriver ? ['--driver', driver ?? 'sqlite'] : []), ...(offline ? ['--offline'] : []), ...(noGit ? ['--no-git'] : [])];
    code = await makeKind(ctx, kind, [name, ...tail, ...extra], report);
  }
  if (code !== 0) return code;
  const result = made as { dir: string; written: boolean } | null;
  if (!result) return fail('nothing was made');
  if (json) {
    const entry = result.written ? firstFile(result.dir, CREATE_ENTRY[`${pair}:${layout}`] ?? CREATE_ENTRY[pair] ?? []) : null;
    process.stdout.write(JSON.stringify({ schema: 1, what, where, layout, kind: `${kind.group}:${kind.id}`, name, dir: result.dir, entry, created: result.written }) + '\n');
  }
  return 0;
}

// ---- library: what exists ----

/** What an imported package holds, from its name. */
export function importedKind(pkg: string): 'pipes' | 'queries' | 'io' | 'database' | 'plugin' {
  const m = /^@pulpfixer\/(pipe|query|io|db)-/.exec(pkg);
  if (!m) return 'plugin';
  return m[1] === 'pipe' ? 'pipes' : m[1] === 'query' ? 'queries' : m[1] === 'io' ? 'io' : 'database';
}

export interface LibraryScratch {
  name: string;
  scope: 'repo' | 'global';
  kind: string;
  summary: string;
  shortcuts: string[];
  dir: string;
  /** The file to open first (absolute), when it exists. */
  entry: string | null;
  /** Names from the top, `['etl', 'fetch']` (additive). */
  path: string[];
  /** The tools of a toolset, same shape (additive; empty for anything else). */
  children: LibraryScratch[];
}

export interface LibraryImported {
  name: string;
  package: string;
  version: string;
  kind: string;
  dir: string;
  loaded: boolean;
  error: string | null;
}

/** A repo in the repos folder that has something to run: pf commands of its own, or a pipe / query package. */
export interface LibraryRepo {
  name: string;
  dir: string;
  /** This is the repo pf runs in. */
  current: boolean;
  /** `pipes` / `queries` when the repo is a pipe or query package (its command is `package`), else `commands`. */
  kind: 'commands' | 'pipes' | 'queries';
  /** The pf command of a pipe or query package (`pf <package> list --json` lists what it holds). */
  package: string | null;
  /** The custom commands of its `pulpfixer.json`, run as `pf <name>` in the repo. */
  commands: LibraryCommand[];
}

/** A repo `pf repo` has linked on this machine (`~/.pf/repos/<id>.json`), wherever its folder is. */
export interface LibraryRemembered {
  id: string;
  name: string;
  /** The first checkout path that still exists. */
  dir: string;
  commands: LibraryCommand[];
}

/** A scratch, pipe or query repo: the only repos the Library window lists. */
export interface LibraryMade {
  name: string;
  dir: string;
  /** This is the repo pf runs in. */
  current: boolean;
  what: 'scratch' | 'pipe' | 'query';
  /** The pf command of a pipe or query package. */
  package: string | null;
  commands: LibraryCommand[];
}

/** One custom command of a repo's `pulpfixer.json`. */
export interface LibraryCommand {
  /** The words after `pf`: `hello`, or `data fetch` for a tool of a toolset. */
  name: string;
  summary: string;
  /** The same as an argument list (additive): `['data', 'fetch']`. */
  argv: string[];
  /** The toolset a tool belongs to, as its words (`data`, `data deep`). Absent for a plain command (additive). */
  toolset?: string;
}

/** The custom commands of `dir`'s `pulpfixer.json`. A missing or unreadable file is none. */
function repoCommands(dir: string): LibraryCommand[] {
  const config = loadRepoConfig(dir);
  const plain = Object.entries(config.commands).map(([name, def]): LibraryCommand => ({ name, summary: def.description ?? def.run, argv: [name] }));
  const tools = listTools(config).map((t): LibraryCommand => ({ name: t.path.join(' '), summary: t.cmd.description ?? t.cmd.run, argv: t.path, toolset: t.toolset.join(' ') }));
  return [...plain, ...tools];
}

const MAX_REPOS = 200;

/**
 * The repos in the repos folder (`pf suite config reposDir`) that pf can run something in. One folder level, no
 * symlinks, dot folders skipped, at most `MAX_REPOS`. Nothing is imported or run: only `package.json` and
 * `pulpfixer.json` are read.
 */
export function libraryRepos(ctx: Context): LibraryRepo[] {
  const base = reposDir();
  let names: string[];
  try {
    names = fs.readdirSync(base).sort();
  } catch {
    return [];
  }
  const found: LibraryRepo[] = [];
  const here = ctx.repo ? fs.realpathSync(ctx.repo.root) : null;
  for (const name of names) {
    if (found.length >= MAX_REPOS) break;
    if (name.startsWith('.')) continue;
    const dir = path.join(base, name);
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const pkg = detectPackageRepo(dir);
    const commands = repoCommands(dir);
    if (!pkg && !commands.length) continue;
    found.push({
      name,
      dir,
      current: here !== null && fs.realpathSync(dir) === here,
      kind: pkg ? (pkg.kind === 'pipe' ? 'pipes' : 'queries') : 'commands',
      package: pkg?.name ?? null,
      commands,
    });
  }
  return found;
}

/**
 * What kind of repo pf made this folder as. A pipe or query package (`@pulpfixer/pipe-*`, `@pulpfixer/query-*`),
 * or a scratch whose sample `hello` command runs `start hello`. Anything else is null: a repo that only has
 * `pf repo` linked, or a folder with unrelated commands.
 */
export function libraryWhat(dir: string): 'scratch' | 'pipe' | 'query' | null {
  const pkg = detectPackageRepo(dir);
  if (pkg) return pkg.kind;
  const hello = loadRepoConfig(dir).commands.hello;
  if (hello && /\bstart hello\b/.test(hello.run)) return 'scratch';
  return null;
}

/**
 * Scratch, pipe and query repos. The repos folder first (same order as `libraryRepos`), then a linked checkout
 * of one of those three that sits outside that folder. A linked repo of any other kind is left out.
 */
export function libraryMade(ctx: Context): LibraryMade[] {
  const here = ctx.repo ? fs.realpathSync(ctx.repo.root) : null;
  const found: LibraryMade[] = [];
  const seen = new Set<string>();
  const push = (dir: string, name: string, commands: LibraryCommand[]) => {
    const what = libraryWhat(dir);
    if (!what) return;
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    const pkg = detectPackageRepo(dir);
    found.push({
      name,
      dir,
      current: here !== null && real === here,
      what,
      package: pkg?.name ?? null,
      commands,
    });
  };
  for (const repo of libraryRepos(ctx)) push(repo.dir, repo.name, repo.commands);
  for (const item of libraryRemembered()) push(item.dir, item.name, item.commands);
  return found;
}

/**
 * Repos `pf repo` has remembered on this machine. The first path that is still a folder, newest record first.
 * A record whose checkouts are all gone is left out. Nothing is imported or run.
 */
export function libraryRemembered(): LibraryRemembered[] {
  const found: LibraryRemembered[] = [];
  for (const record of listRepoRecords()) {
    const dir = record.paths.find((p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    });
    if (!dir) continue;
    found.push({ id: record.id, name: record.name || path.basename(dir), dir, commands: repoCommands(dir) });
  }
  return found;
}

function libraryScratch(a: ScratchAction): LibraryScratch {
  return {
    name: a.name,
    scope: a.scope,
    kind: a.kind,
    summary: a.manifest.summary,
    shortcuts: a.manifest.shortcuts,
    dir: a.dir,
    entry: firstFile(a.dir, [a.manifest.package?.entry ?? '', a.manifest.run?.replace(/^\.\//, '') ?? ''].filter((f) => f && !f.includes(' '))),
    path: a.path,
    children: a.children.map(libraryScratch),
  };
}

/** The scratch actions of this machine (and of the repo pf runs in), the scratch / pipe / query repos, and the registry packages pf imported (`pf plugin install`). */
export function libraryDocument(ctx: Context): { schema: number; scratches: LibraryScratch[]; problems: { dir: string; error: string }[]; imported: LibraryImported[]; repos: LibraryRepo[]; remembered: LibraryRemembered[]; made: LibraryMade[] } {
  const { actions, problems } = scanScratchActions(ctx.repo?.root);
  const failed = new Map(loadFailures().map((f) => [f.package, f.error]));
  return {
    schema: 1,
    scratches: actions.map(libraryScratch),
    problems,
    imported: installedPlugins().map((p) => ({ name: p.name, package: p.package, version: p.version, kind: importedKind(p.package), dir: p.dir, loaded: !failed.has(p.package), error: failed.get(p.package) ?? null })),
    // additive (schema stays 1): the `pf io` browser lists these
    repos: libraryRepos(ctx),
    // additive: every repo `pf repo` linked here, including ones outside the repos folder
    remembered: libraryRemembered(),
    // additive: only scratch, pipe and query repos (what the Library window draws)
    made: libraryMade(ctx),
  };
}

/**
 * `pf sdk library add <dir>`: link a scratch, pipe or query folder (`pf repo --no-deploy`) so it shows in `made`.
 * A path that is not a folder, or a folder that is none of those three, is refused before anything is written.
 * `--json` prints `{ dir, id, name, what }`.
 */
async function libraryAdd(args: string[], json: boolean): Promise<number> {
  const dirArg = args[0] !== undefined && !args[0].startsWith('-') ? args.shift() : undefined;
  if (args.length) return fail(`unexpected ${args.join(' ')}\n${USAGE}`, 2);
  if (!dirArg) return fail('name the folder: pf sdk library add <dir>', 2);
  const dir = path.resolve(dirArg);
  let isDir = false;
  try {
    isDir = fs.statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return fail(`${dir} is not a folder`);
  const what = libraryWhat(dir);
  if (!what) return fail(`${dir} is not a scratch, pipe or query repo`);
  const code = await repoCommand.run(buildContext(dir), ['--no-deploy']);
  if (code !== 0) return code;
  const id = loadRepoConfig(dir).id;
  if (!id) return fail('pf repo did not link this folder');
  const name = readRepoRecord(id)?.name || loadRepoConfig(dir).name || path.basename(dir);
  if (json) process.stdout.write(JSON.stringify({ schema: 1, dir, id, name, what }) + '\n');
  return 0;
}

function library(ctx: Context, json: boolean): number {
  const doc = libraryDocument(ctx);
  if (json) {
    process.stdout.write(JSON.stringify(doc, null, 2) + '\n');
    return 0;
  }
  const c = out();
  const w = (s: string) => process.stdout.write(`${s}\n`);
  w(c.bold('Scratch actions') + c.dim('  pf action new, or pf sdk create'));
  if (!doc.scratches.length) w(`  ${c.dim('none yet')}`);
  for (const a of doc.scratches) w(`  ${c.bold(a.name.padEnd(Math.max(...doc.scratches.map((x) => x.name.length))))}  ${c.dim(`${a.scope} · ${a.kind}`)}  ${a.summary}`);
  for (const p of doc.problems) w(`  ${c.yellow('!')} ${c.dim(`${shortHome(p.dir)}: ${p.error}`)}`);
  w('');
  w(c.bold('Scratch, pipe and query') + c.dim('  the Library window lists only these'));
  if (!doc.made.length) w(`  ${c.dim('none yet')}`);
  for (const r of doc.made) w(`  ${c.bold(r.name.padEnd(Math.max(...doc.made.map((x) => x.name.length))))}  ${c.dim(r.package ? `${r.what} · pf ${r.package}` : r.what)}  ${c.dim(shortHome(r.dir))}`);
  w('');
  w(c.bold('Repos') + c.dim('  in the repos folder, with something pf can run'));
  if (!doc.repos.length) w(`  ${c.dim('none yet')}`);
  for (const r of doc.repos) w(`  ${c.bold(r.name.padEnd(Math.max(...doc.repos.map((x) => x.name.length))))}  ${c.dim(r.package ? `${r.kind} · pf ${r.package}` : `${r.commands.length} command${r.commands.length === 1 ? '' : 's'}`)}${r.current ? c.dim('  (this repo)') : ''}`);
  w('');
  w(c.bold('Remembered') + c.dim('  pf repo linked these, wherever the folder is'));
  if (!doc.remembered.length) w(`  ${c.dim('none yet')}`);
  for (const r of doc.remembered) w(`  ${c.bold(r.name.padEnd(Math.max(...doc.remembered.map((x) => x.name.length))))}  ${c.dim(shortHome(r.dir))}`);
  w('');
  w(c.bold('Imported') + c.dim('  packages installed from the registry (pf plugin install)'));
  if (!doc.imported.length) w(`  ${c.dim('none yet')}`);
  for (const p of doc.imported) w(`  ${c.bold(p.name.padEnd(Math.max(...doc.imported.map((x) => x.name.length))))}  ${c.dim(`v${p.version || '?'} · ${p.kind}`)}  ${p.loaded ? c.green('loaded') : c.red(`not loaded: ${p.error ?? ''}`)}`);
  return 0;
}

function list(json: boolean): number {
  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          schema: 1,
          kinds: SDK_KINDS.map((k) => ({ group: k.group, id: k.id, label: k.label, summary: k.hint, where: k.where, command: commandOf(k), skill: k.skill ?? null })),
          // additive: what `pf sdk create` takes (the desktop app's Create screen draws its choices from this)
          create: { whats: CREATE_WHATS, wheres: CREATE_WHERES, layouts: CREATE_LAYOUTS, drivers: CREATE_DRIVERS, choices: createChoices() },
        },
        null,
        2,
      ) + '\n',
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
  usage: 'pf sdk [scratch [script|pipes|queries|bundle] | repo <query|pipe|anon|io|plugin|skill|scratch|empty|...-multi> | create <name> --what <..> --where <..> | library [add <dir>] | list] [<name>] [--dry-run]',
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
    if (sub === 'create') return create(ctx, rest);
    if (sub === 'library') {
      const json = takeFlag(rest, '--json');
      if (rest[0] === 'add') return libraryAdd(rest.slice(1), json);
      if (rest.length) return fail(`unexpected ${rest.join(' ')}`, 2);
      return library(ctx, json);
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
