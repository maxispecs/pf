import fs from 'node:fs';
import path from 'node:path';
import { MAX_TOOLSET_DEPTH, SHORT_NAME } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import {
  actionLabel,
  actionsDir,
  findScratchAction,
  findScratchPath,
  listScratchActions,
  parseActionRef,
  scanScratchActions,
  writeActionManifest,
  type ActionManifest,
  type ActionScope,
  type Contained,
  type ScratchAction,
} from '@pulpfixer/kit/scratch-actions';
import { ensureLocalIgnored } from '@pulpfixer/kit/local-state';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { ask, confirm } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, h2, termLine } from '@pulpfixer/kit/ui/text';
import { interactive, takeFlag, takeOption } from '@pulpfixer/kit/util';
import { runScratchAction } from '../scratch.js';
import { SHORTCUTS } from './shortcuts.js';
import { shortcutNameProblem } from './shortcut.js';
import type { CreatedReport } from './template.js';

/**
 * `pf action`: scratch actions, small custom actions of your own.
 *
 *   pf action [list] [--json]
 *   pf action new <name | set/name> [--script | --pipes | --queries | --bundle | --toolset | --toolset-sample | --pipes-saga | --queries-saga] [--repo | --global] [--summary <text>] [--dry-run]
 *   pf action run <name> [args]            (the same as pf <name> [args])
 *   pf action shortcut <name> <short...> [--remove]
 *   pf action rm <name> [--yes] [--dry-run]
 *
 * An action is a folder: `<repo>/.pf/actions/<name>/` (this repo, on this machine) or `~/.pf/actions/<name>/`
 * (everywhere), holding an `action.json`. A script action runs a command line in its folder; a bundle action
 * holds pipes and/or queries in a module that pf imports after you trusted the folder. `pf actions` lists them
 * next to the repo's own actions, and the `pf` menu shows them as `scratch`.
 */

const USAGE = `Usage:
  pf action [list] [--json]                     your scratch actions (this repo's, then the global ones)
  pf action new <name> [--script|--pipes|--queries|--bundle|--toolset|--toolset-sample|--pipes-saga|--queries-saga] [--repo|--global] [--summary <text>] [--dry-run]
                                                a new action: a script (default), pipes, queries, both, or a toolset (a folder of actions);
                                                --toolset-sample brings sample tools and a nested toolset, --pipes-saga and --queries-saga a saga of three stages
  pf action new <set>/<name> ...                a tool inside a toolset (made when missing); toolsets nest ${MAX_TOOLSET_DEPTH} deep
  pf action run <name> [args]                   same as pf <name> [args]; <set>/<name> or pf <set> <name> for a tool
  pf action shortcut <name> <short...> [--remove]   short names that run it
  pf action rm <name> [--yes] [--dry-run]       delete an action folder (<set>/<name> for a tool)`;

const fail = (msg: string, code = 1): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${msg}\n`);
  return code;
};

/** Words of a pf command line that an action may not take: every command and shortcut name. */
async function builtinTaken(name: string): Promise<boolean> {
  const { allCommands } = await import('./index.js');
  return allCommands().some((c) => c.name === name) || SHORTCUTS.some((s) => s.names.includes(name)) || ['list', 'ask', 'menu', 'help', 'version', 'cycle', 'c'].includes(name);
}

export async function actionNameProblem(ctx: Context, name: string): Promise<string | null> {
  if (!SHORT_NAME.test(name)) return `"${name}" is not a usable name (lowercase letters, digits and dashes, starting with a letter)`;
  if (await builtinTaken(name)) return `"${name}" is a built-in command or shortcut`;
  if (ctx.config.commands[name]) return `"${name}" is a command of this repo (pulpfixer.json)`;
  if (Object.hasOwn(ctx.config.toolsets ?? {}, name)) return `"${name}" is a toolset of this repo (pulpfixer.json)`;
  return null;
}

type Kind = 'script' | 'pipes' | 'queries' | 'bundle' | 'toolset' | 'toolset-sample' | 'pipes-saga' | 'queries-saga';

const SCRIPT = (name: string, summary: string): string => `#!/usr/bin/env bash
# pf ${name}: ${summary}
# Runs in this folder. pf sets PF_CWD (where you ran it), PF_REPO_ROOT (when in a repo) and PF_ACTION_DIR.
# Arguments after the name come through as $1, $2, ...; --dry-run / -n are pf's and only print this command.
set -euo pipefail

echo "hello from ${name} (run from $PF_CWD)"
`;

const PIPES = (name: string, summary: string): string => `// pf ${name}: ${summary}
// A bundle exports a function: pf hands it its own APIs (io, db, csv, pdf, excel, s3, mx), because a folder under ~/.pf
// has no node_modules. It returns a Plugin. Everything here is plain JavaScript; nothing is compiled.
export default ({ io }) =>
  io.definePipes({
    name: '${name}',
    summary: ${JSON.stringify(summary)},
    pipes: {
      sample: {
        summary: 'Print two sample rows (replace with your own input and output)',
        inputs: { rows: io.memorySource([{ id: 1, name: 'one' }, { id: 2, name: 'two' }]) },
        outputs: { out: io.stdoutSink('table') },
      },
    },
  });
`;

const QUERIES = (name: string, summary: string): string => `// pf ${name}: ${summary}
// A bundle exports a function: pf hands it its own APIs (io, db, csv, pdf, excel, s3, mx). It returns a Plugin.
// The connection is one you made with \`pf db add\`; no host or password belongs in this file.
export default ({ db }) =>
  db.defineQueries({
    name: '${name}',
    summary: ${JSON.stringify(summary)},
    connection: 'main',
    queries: {
      ping: {
        summary: 'Check the connection: the database server time',
        run: (d) => d.all(db.sql\`SELECT CURRENT_TIMESTAMP AS now\`),
      },
    },
  });
`;

const BOTH = (name: string, summary: string): string => `// pf ${name}: ${summary}
// A bundle exports a function: pf hands it its own APIs (io, db, csv, pdf, excel, s3, mx). It returns a Plugin.
// Here one plugin holds a set of pipes and a set of queries: pf ${name} pipes sample, pf ${name} queries ping.
export default ({ io, db }) => {
  const pipes = io.definePipes({
    name: 'pipes',
    summary: 'Pipes of ${name}',
    pipes: {
      sample: {
        summary: 'Print two sample rows (replace with your own input and output)',
        inputs: { rows: io.memorySource([{ id: 1, name: 'one' }, { id: 2, name: 'two' }]) },
        outputs: { out: io.stdoutSink('table') },
      },
    },
  });
  const queries = db.defineQueries({
    name: 'queries',
    summary: 'Queries of ${name}',
    connection: 'main',
    queries: {
      ping: {
        summary: 'Check the connection: the database server time',
        run: (d) => d.all(db.sql\`SELECT CURRENT_TIMESTAMP AS now\`),
      },
    },
  });
  return {
    name: ${JSON.stringify(name)},
    summary: ${JSON.stringify(summary)},
    commands: [...pipes.commands, ...queries.commands],
    own: (ctx) => [...(pipes.own?.(ctx) ?? []), ...(queries.own?.(ctx) ?? [])],
  };
};
`;

const PIPES_SAGA = (name: string, summary: string): string => `// pf ${name}: ${summary}
// A bundle exports a function: pf hands it its own APIs (io, db, csv, pdf, excel, s3, mx). It returns a Plugin.
// A saga is a run of stages, each stage one or more steps (a pipe of this bundle, a pf command or a shell command):
//   pf ${name} deliver [--from <stage>] [--only <stage>] [--dry-run] [--yes]
// Keep every pipe runnable alone (pf ${name} process). The sample pipes print rows; replace their ends with your own
// (a database, CSV files in a work folder that one stage writes and the next reads, ...).
export default ({ io }) =>
  io.definePipes({
    name: '${name}',
    summary: ${JSON.stringify(summary)},
    pipes: {
      import: {
        summary: 'Stage 1: bring the data in (replace the sample input)',
        inputs: { rows: io.memorySource([{ id: 1, name: 'one' }, { id: 2, name: 'two' }]) },
        outputs: { out: io.stdoutSink('table') },
      },
      process: {
        summary: 'Stage 2: change each row on its way (replace the sample change)',
        inputs: { rows: io.memorySource([{ id: 1, name: 'one' }, { id: 2, name: 'two' }]) },
        outputs: { out: io.stdoutSink('table') },
        transform: (row) => ({ ...row, name: String(row.name).toUpperCase() }),
      },
      output: {
        summary: 'Stage 3: deliver the result (replace the sample output)',
        inputs: { rows: io.memorySource([{ id: 1, name: 'ONE' }, { id: 2, name: 'TWO' }]) },
        outputs: { out: io.stdoutSink('table') },
      },
    },
    sagas: {
      deliver: {
        summary: 'Import, process and output: three stages in order',
        stages: [
          { id: 'import', label: 'Import', steps: [{ pipe: 'import' }] },
          { id: 'process', label: 'Process', steps: [{ pipe: 'process' }] },
          { id: 'output', label: 'Output', steps: [{ pipe: 'output' }] },
        ],
      },
    },
  });
`;

const QUERIES_SAGA = (name: string, summary: string): string => `// pf ${name}: ${summary}
// A bundle exports a function: pf hands it its own APIs (io, db, csv, pdf, excel, s3, mx). It returns a Plugin.
// The connection is one you made with \`pf db add\`; no host or password belongs in this file.
// A saga is a run of stages, each stage one or more steps (a query of this bundle, a pf command or a shell command):
//   pf ${name} refresh [--from <stage>] [--only <stage>] [--dry-run] [--yes] [--db <connection>]
// Keep every query runnable alone (pf ${name} report). Replace the sample queries with your own SQL.
export default ({ db }) =>
  db.defineQueries({
    name: '${name}',
    summary: ${JSON.stringify(summary)},
    connection: 'main',
    queries: {
      ping: {
        summary: 'Stage 1: check the connection: the database server time',
        run: (d) => d.all(db.sql\`SELECT CURRENT_TIMESTAMP AS now\`),
      },
      load: {
        summary: 'Stage 2: change data (a query that writes says so: pf asks first and honors --dry-run)',
        writes: true,
        run: async () => [], // e.g. (d) => d.exec(db.sql\`INSERT INTO ... VALUES (...)\`)
      },
      report: {
        summary: 'Stage 3: read the result',
        run: (d) => d.all(db.sql\`SELECT CURRENT_TIMESTAMP AS now\`),
      },
    },
    sagas: {
      refresh: {
        summary: 'Prepare, load and report: three stages in order',
        stages: [
          { id: 'prepare', label: 'Prepare', steps: [{ query: 'ping' }] },
          { id: 'load', label: 'Load', steps: [{ query: 'load' }] },
          { id: 'report', label: 'Report', steps: [{ query: 'report' }] },
        ],
      },
    },
  });
`;

/** The sample tools of a toolset starter: one tool and a nested toolset with two more. */
function toolsetSample(name: string): ScaffoldChild[] {
  const tool = (rel: string, summary: string): ScaffoldChild => ({
    rel,
    manifest: { schema: 1, summary, shortcuts: [], run: './run.sh', contains: [] },
    files: { 'run.sh': { text: SCRIPT(`${name} ${rel.split('/').join(' ')}`, summary), exec: true } },
  });
  return [
    tool('hello', 'Say hello: pf ' + name + ' hello'),
    { rel: 'steps', manifest: { schema: 1, summary: 'A nested toolset: tools that belong together', shortcuts: [], toolset: true, contains: [] }, files: {} },
    tool('steps/first', 'The first step: pf ' + name + ' steps first'),
    tool('steps/second', 'The second step: pf ' + name + ' steps second'),
  ];
}

/** A folder inside a new action, made with it (the tools of a toolset starter). */
export interface ScaffoldChild {
  /** Relative to the action's folder: `hello`, `steps/first`. */
  rel: string;
  manifest: ActionManifest;
  files: Record<string, { text: string; exec?: boolean }>;
}

/** The files of a new action: its manifest and the starter code. Pure. */
export function scaffoldFiles(name: string, summary: string, kind: Kind): { manifest: ActionManifest; files: Record<string, { text: string; exec?: boolean }>; children: ScaffoldChild[] } {
  if (kind === 'toolset') return { manifest: { schema: 1, summary, shortcuts: [], toolset: true, contains: [] }, files: {}, children: [] };
  if (kind === 'toolset-sample') return { manifest: { schema: 1, summary, shortcuts: [], toolset: true, contains: [] }, files: {}, children: toolsetSample(name) };
  if (kind === 'pipes-saga') return { manifest: { schema: 1, summary, shortcuts: [], package: { entry: 'index.mjs' }, contains: ['pipes'] }, files: { 'index.mjs': { text: PIPES_SAGA(name, summary) } }, children: [] };
  if (kind === 'queries-saga') return { manifest: { schema: 1, summary, shortcuts: [], package: { entry: 'index.mjs' }, contains: ['queries'] }, files: { 'index.mjs': { text: QUERIES_SAGA(name, summary) } }, children: [] };
  if (kind === 'script') {
    return {
      manifest: { schema: 1, summary, shortcuts: [], run: './run.sh', contains: [] },
      files: { 'run.sh': { text: SCRIPT(name, summary), exec: true } },
      children: [],
    };
  }
  const contains: Contained[] = kind === 'pipes' ? ['pipes'] : kind === 'queries' ? ['queries'] : ['pipes', 'queries'];
  const text = kind === 'pipes' ? PIPES(name, summary) : kind === 'queries' ? QUERIES(name, summary) : BOTH(name, summary);
  return { manifest: { schema: 1, summary, shortcuts: [], package: { entry: 'index.mjs' }, contains }, files: { 'index.mjs': { text } }, children: [] };
}

/** `pf action new`. Returns an exit code. `report` hears the action's folder (and whether it was written, false on a dry run). */
export async function newAction(ctx: Context, args: string[], report?: CreatedReport): Promise<number> {
  const c = err();
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const wantRepo = takeFlag(rest, '--repo');
  const wantGlobal = takeFlag(rest, '--global');
  const kinds: Kind[] = [];
  for (const [flag, k] of [['--script', 'script'], ['--pipes', 'pipes'], ['--queries', 'queries'], ['--bundle', 'bundle'], ['--toolset', 'toolset'], ['--toolset-sample', 'toolset-sample'], ['--pipes-saga', 'pipes-saga'], ['--queries-saga', 'queries-saga']] as const) if (takeFlag(rest, flag)) kinds.push(k);
  let summary = takeOption(rest, '--summary');
  let name = rest[0] !== undefined && !rest[0].startsWith('-') ? rest.shift() : undefined;
  if (rest.length) return fail(`unexpected ${rest.join(' ')}\n${USAGE}`, 2);
  if (wantRepo && wantGlobal) return fail('give --repo or --global, not both', 2);
  if (kinds.length > 1) return fail(`give one of --script, --pipes, --queries, --bundle, --toolset, --toolset-sample, --pipes-saga, --queries-saga (got ${kinds.map((k) => `--${k}`).join(' ')})`, 2);
  if (wantRepo && !ctx.repo) return fail('--repo needs a repo. Run it inside a project directory.', 2);
  const tty = interactive() && Boolean(process.stderr.isTTY);

  if (name === undefined) {
    if (!tty) return fail(`name the action: pf action new <name>\n${USAGE}`, 2);
    const asked = await ask('Action name (set/name for a tool in a toolset)', { validate: (v) => (!v ? 'a name is required' : parseActionRef(v) ? null : 'lowercase letters, digits and dashes, starting with a letter; / separates a toolset from its tool') });
    if (asked === null) return (process.stderr.write(c.dim('cancelled, nothing was written\n')), 130);
    name = asked;
  }
  const parts = parseActionRef(name);
  if (!parts) return fail(`"${name}" is not a usable name (lowercase letters, digits and dashes, starting with a letter; / separates a toolset from its tool, at most ${MAX_TOOLSET_DEPTH + 1} names)`, 2);
  const leaf = parts[parts.length - 1]!;
  const parents = parts.slice(0, -1);
  if (parents.length > MAX_TOOLSET_DEPTH) return fail(`toolsets nest at most ${MAX_TOOLSET_DEPTH} deep`, 2);

  // The names up to the leaf must be toolsets already or be made now; the first one is a top-level action.
  const top = parts[0]!;
  let existing: ScratchAction | undefined;
  for (let i = 0; i < parts.length; i++) {
    const found = findScratchPath(parts.slice(0, i + 1), ctx.repo?.root);
    if (!found) break;
    existing = found;
    if (i < parts.length - 1 && found.kind !== 'toolset') return fail(`${parts.slice(0, i + 1).join('/')} is not a toolset (${actionLabel(found)}), so it cannot hold ${leaf}`);
  }
  if (existing && existing.path.length === parts.length) return fail(`${parts.join('/')} already exists (${actionLabel(existing)}, ${shortHome(existing.dir)})`);
  const topExisting = findScratchPath([top], ctx.repo?.root);
  if (!topExisting) {
    const bad = await actionNameProblem(ctx, top);
    if (bad) return fail(bad, 2);
    const taken = findScratchAction(top, ctx.repo?.root);
    if (taken) return fail(`${top} already exists (${actionLabel(taken)}, ${shortHome(taken.dir)})`);
  }
  if (parts.length === 1) {
    const taken = findScratchAction(top, ctx.repo?.root);
    if (taken) return fail(`${top} already exists (${actionLabel(taken)}, ${shortHome(taken.dir)})`);
  }

  let kind: Kind | null = kinds[0] ?? null;
  if (!kind) {
    kind = 'script';
    if (tty) {
      kind = await pick<Kind>(
        'What does it do?',
        [
          { value: 'script', label: 'A script', hint: 'runs a command line or file in its folder' },
          { value: 'pipes', label: 'Pipes', hint: 'scripted IO, like a database to CSV' },
          { value: 'queries', label: 'Queries', hint: 'named SQL queries on one connection' },
          { value: 'bundle', label: 'Pipes and queries', hint: 'both in one action' },
          { value: 'toolset', label: 'A toolset', hint: 'a menu of other actions (pf <name> <tool>)' },
          { value: 'toolset-sample', label: 'A toolset with sample tools', hint: 'a menu with a tool and a nested toolset to grow from' },
          { value: 'pipes-saga', label: 'Pipes with a saga', hint: 'import, process and output as stages of one run' },
          { value: 'queries-saga', label: 'Queries with a saga', hint: 'prepare, load and report as stages of one run' },
        ],
        { search: false },
      );
      if (!kind) return (process.stderr.write(c.dim('cancelled, nothing was written\n')), 130);
    }
  }

  if (kind === 'toolset' && parts.length > MAX_TOOLSET_DEPTH) return fail(`toolsets nest at most ${MAX_TOOLSET_DEPTH} deep`, 2);
  // The starter holds a toolset and its tools: two levels under the action.
  if (kind === 'toolset-sample' && parts.length + 1 > MAX_TOOLSET_DEPTH) return fail(`a toolset with a nested toolset needs ${MAX_TOOLSET_DEPTH - 1} free levels: toolsets nest at most ${MAX_TOOLSET_DEPTH} deep`, 2);

  // A tool goes where its toolset is; a new top-level action is asked for.
  let scope: ActionScope = wantRepo ? 'repo' : 'global';
  if (topExisting) {
    if ((wantRepo && topExisting.scope !== 'repo') || (wantGlobal && topExisting.scope !== 'global')) return fail(`${top} is a ${topExisting.scope} toolset: a tool goes where its toolset is`, 2);
    scope = topExisting.scope;
  } else if (!wantRepo && !wantGlobal && ctx.repo && tty) {
    const chosen = await pick<ActionScope>(
      'Where does it live?',
      [
        { value: 'global', label: 'Everywhere', hint: '~/.pf/actions: any repo on this machine' },
        { value: 'repo', label: `This repo (${ctx.repo.name})`, hint: '.pf/actions: only here, never committed' },
      ],
      { search: false },
    );
    if (!chosen) return (process.stderr.write(c.dim('cancelled, nothing was written\n')), 130);
    scope = chosen;
  }

  if (summary === undefined && tty) {
    const asked = await ask('Summary (one line)', { initial: `Scratch action ${leaf}` });
    if (asked === null) return (process.stderr.write(c.dim('cancelled, nothing was written\n')), 130);
    summary = asked;
  }
  summary = (summary ?? '').trim() || `Scratch action ${leaf}`;

  const base = actionsDir(scope, ctx.repo?.root)!;
  const dir = path.join(base, ...parts);
  if (fs.existsSync(dir)) return fail(`${shortHome(dir)} already exists. Nothing was written.`);
  const { manifest, files, children } = scaffoldFiles(leaf, summary, kind);
  // Toolsets above the leaf that do not exist yet are made with it.
  const made: { dir: string; manifest: ActionManifest }[] = [];
  for (let i = 1; i <= parents.length; i++) {
    if (findScratchPath(parts.slice(0, i), ctx.repo?.root)) continue;
    made.push({ dir: path.join(base, ...parts.slice(0, i)), manifest: scaffoldFiles(parts[i - 1]!, `${parts[i - 1]} tools`, 'toolset').manifest });
  }
  const shown = scope === 'global' ? shortHome(dir) : path.relative(ctx.cwd, dir) || dir;
  process.stderr.write(`${h2(`${dryRun ? 'Would create' : 'Creating'} ${shown}`, c)}\n`);
  for (const m of made) process.stderr.write(`  ${c.dim(`${path.relative(base, m.dir)}/action.json (new toolset)`)}\n`);
  for (const f of ['action.json', ...Object.keys(files)]) process.stderr.write(`  ${c.dim(f)}\n`);
  for (const ch of children) process.stderr.write(`  ${c.dim(`${ch.rel}/action.json${Object.keys(ch.files).length ? `, ${Object.keys(ch.files).join(', ')}` : ' (nested toolset)'}`)}\n`);
  if (dryRun) {
    process.stderr.write(c.dim('\ndry run: nothing was written\n'));
    report?.(dir, false);
    return 0;
  }
  try {
    if (scope === 'repo') {
      // The folder holds machine-local things: keep it out of git before anything is written.
      const ignored = ensureLocalIgnored(ctx.repo!.root);
      if (!ignored.ok) return fail(ignored.error);
      fs.mkdirSync(path.join(ctx.repo!.root, '.pf'), { recursive: true });
      const guard = path.join(ctx.repo!.root, '.pf', '.gitignore');
      if (!fs.existsSync(guard)) fs.writeFileSync(guard, '*\n');
    }
    for (const m of made) writeActionManifest(m.dir, m.manifest);
    writeActionManifest(dir, manifest);
    for (const [file, f] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), f.text, { mode: f.exec ? 0o755 : 0o644 });
    for (const ch of children) {
      const childDir = path.join(dir, ...ch.rel.split('/'));
      writeActionManifest(childDir, ch.manifest);
      for (const [file, f] of Object.entries(ch.files)) fs.writeFileSync(path.join(childDir, file), f.text, { mode: f.exec ? 0o755 : 0o644 });
    }
  } catch (e) {
    return fail(`could not write ${shown}: ${(e as Error).message}`);
  }
  report?.(dir, true);
  const entry = Object.keys(files)[0];
  const words = parts.join(' ');
  process.stderr.write(
    `\n${c.dim('Next:')}\n  ${termLine(`pf ${words}`, c)}  ${c.dim(entry ? `run it; edit ${path.join(shown, entry)}` : 'open its menu; add tools with ' + termLine(`pf action new ${parts.join('/')}/<name>`, c))}\n  ${termLine(`pf action shortcut ${parts.join('/')} <short>`, c)}  ${c.dim('give it a short name')}\n`,
  );
  return 0;
}

function describe(a: ScratchAction): string {
  return `${a.scope === 'repo' ? 'repo' : 'global'} · ${a.kind}`;
}

const toJson = (a: ScratchAction): unknown => ({
  name: a.name,
  path: a.path,
  scope: a.scope,
  kind: a.kind,
  summary: a.manifest.summary,
  shortcuts: a.manifest.shortcuts,
  dir: a.dir,
  ...(a.kind === 'toolset' ? { children: a.children.map(toJson) } : {}),
});

function list(ctx: Context, json: boolean): number {
  const { actions, problems } = scanScratchActions(ctx.repo?.root);
  if (json) {
    process.stdout.write(JSON.stringify({ actions: actions.map(toJson), problems }, null, 2) + '\n');
    return 0;
  }
  const c = out();
  const w = (s: string) => process.stdout.write(s + '\n');
  if (!actions.length) {
    w(`No scratch actions yet. ${termLine('pf action new <name>', c)} makes one${ctx.repo ? '' : ' (they live in ~/.pf/actions)'}.`);
  } else {
    // A tree: a toolset's tools are indented under it, each with its own `pf <set> <tool>` command.
    const rows: { words: string; label: string; summary: string; short: string; depth: number }[] = [];
    const walk = (items: readonly ScratchAction[], depth: number): void => {
      for (const a of items) {
        rows.push({
          words: `pf ${a.path.join(' ')}`,
          label: describe(a) + (a.kind === 'toolset' ? ` (${a.children.length})` : ''),
          summary: a.manifest.summary,
          short: a.manifest.shortcuts.length ? c.dim(`  (${a.manifest.shortcuts.map((s) => `pf ${s}`).join(', ')})`) : '',
          depth,
        });
        walk(a.children, depth + 1);
      }
    };
    walk(actions, 0);
    const nameW = Math.max(...rows.map((r) => r.words.length + r.depth * 2));
    const descW = Math.max(...rows.map((r) => r.label.length));
    w(h2('Scratch actions', c));
    for (const r of rows) w(`  ${' '.repeat(r.depth * 2)}${termLine(r.words.padEnd(nameW + 3 - r.depth * 2), c)}  ${c.dim(r.label.padEnd(descW))}  ${r.summary}${r.short}`);
  }
  for (const p of problems) w(`${c.yellow('!')} ${c.dim(`${shortHome(p.dir)}: ${p.error}`)}`);
  return 0;
}

/** An action named on a command line: `etl`, or `etl/fetch` for a tool of a toolset. */
function byRef(ctx: Context, ref: string): ScratchAction | undefined {
  const parts = parseActionRef(ref);
  return parts ? findScratchPath(parts, ctx.repo?.root) : undefined;
}

async function shortcutSub(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const remove = takeFlag(rest, '--remove');
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const [name, ...shorts] = rest;
  if (!name || !shorts.length) return fail(`name the action and its short names: pf action shortcut <name> <short...>\n${USAGE}`, 2);
  const a = byRef(ctx, name);
  if (!a) return fail(`no scratch action "${name}". ${termLine('pf action', err())} lists them.`);
  let next = [...a.manifest.shortcuts];
  if (remove) {
    const missing = shorts.filter((s) => !next.includes(s));
    if (missing.length) return fail(`${name} has no shortcut ${missing.join(', ')}`);
    next = next.filter((s) => !shorts.includes(s));
  } else {
    for (const s of shorts) {
      if (next.includes(s)) continue;
      const bad = await shortcutNameProblem(ctx, s);
      if (bad) return fail(bad, 2);
      next.push(s);
    }
  }
  if (!dryRun) writeActionManifest(a.dir, { ...a.manifest, shortcuts: next });
  process.stderr.write(`${dryRun ? 'would set' : 'set'} ${err().bold(name)} shortcuts: ${next.length ? next.map((s) => `pf ${s}`).join(', ') : 'none'}\n`);
  return 0;
}

async function removeSub(ctx: Context, args: string[]): Promise<number> {
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const yes = takeFlag(rest, '--yes', '-y');
  const [name, ...extra] = rest;
  if (!name || extra.length) return fail(`name one action: pf action rm <name>\n${USAGE}`, 2);
  const a = byRef(ctx, name);
  if (!a) return fail(`no scratch action "${name}". ${termLine('pf action', err())} lists them.`);
  // Only ever delete a folder that sits at its own path under an actions folder (a tool is under its toolset).
  const base = actionsDir(a.scope, ctx.repo?.root);
  const real = base && fs.existsSync(base) ? fs.realpathSync(base) : null;
  if (!real || a.dir !== path.join(real, ...a.path)) return fail(`${shortHome(a.dir)} is not at ${a.path.join('/')} under an actions folder: not deleting it`);
  if (dryRun) {
    process.stderr.write(`would delete ${shortHome(a.dir)} (${actionLabel(a)})\n`);
    return 0;
  }
  if (!yes && !(await confirm(`Delete ${shortHome(a.dir)} (${actionLabel(a)})?`, false, { flag: '--yes' }))) {
    process.stderr.write(err().dim('not deleted\n'));
    return 1;
  }
  fs.rmSync(a.dir, { recursive: true });
  process.stderr.write(`deleted ${shortHome(a.dir)}\n`);
  return 0;
}

export const actionCommand: Command = {
  name: 'action',
  summary: 'Make and manage scratch actions: scripts, pipes and queries of your own',
  group: 'Tools',
  usage: 'pf action [list|new <name>|run <name>|shortcut <name> <short...>|rm <name>]',
  async run(ctx, args) {
    const rest = [...args];
    const sub = rest[0] && !rest[0].startsWith('-') ? rest.shift()! : 'list';
    if (sub === 'help' || args.includes('--help') || args.includes('-h')) return (process.stdout.write(USAGE + '\n'), 0);
    switch (sub) {
      case 'list':
        return list(ctx, takeFlag(rest, '--json'));
      case 'new':
        return newAction(ctx, rest);
      case 'shortcut':
        return shortcutSub(ctx, rest);
      case 'rm':
      case 'remove':
        return removeSub(ctx, rest);
      case 'run': {
        const [name, ...more] = rest;
        const a = name ? (byRef(ctx, name) ?? findScratchAction(name, ctx.repo?.root)) : undefined;
        if (!name || !a) return fail(`${name ? `no scratch action "${name}"` : 'name the action'}: pf action run <name> [args]. ${termLine('pf action', err())} lists them.`, 2);
        return runScratchAction(ctx, a, more);
      }
      default:
        return fail(`unknown argument "${sub}"\n${USAGE}`, 2);
    }
  },
};
