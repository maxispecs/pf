import fs from 'node:fs';
import path from 'node:path';
import { defaultMeta } from './actionmeta.js';
import { findCheckout, runDevCycle } from './devcycle.js';
import { resolveAgent } from './agent/agents.js';
import { aboutCommand } from './commands/about.js';
import { agentCommand } from './commands/agent.js';
import { runDeployAuto, runDeployStaging, runPublishStaging } from './commands/deploy.js';
import { runDoc } from './commands/doc.js';
import { gitCommand, readRepo } from './commands/git.js';
import { resolvePrimary } from './gitpush.js';
import { loadLocalConfig } from '@pulpfixer/kit/local-state';
import { doctorCommand } from './commands/doctor.js';
import { initCommand } from './commands/init.js';
import { installCommand, runInstall } from './commands/install.js';
import { setupCommand } from './commands/setup.js';
import { skillCommand } from './commands/skill.js';
import { runTask, TASK_COMMANDS } from './commands/tasks.js';
import { localCliFor, toolsCommand } from './commands/tools.js';
import { troubleshootCommand } from './commands/troubleshoot.js';
import { GROUPS, type Entry } from '@pulpfixer/kit/types';
import { updateCommand } from './commands/update.js';
import { pluginCommand } from './commands/plugin.js';
import { profileCommand } from './commands/profile.js';
import { repoCommand } from './commands/repo.js';
import { newCommand } from './commands/new.js';
import { sdkCommand } from './commands/sdk.js';
import { templateCommand } from './commands/template.js';
import { verCommand } from './commands/ver.js';
import { versionsCommand } from './commands/versions.js';
import type { Context } from '@pulpfixer/kit/context';
import { detectDocs } from '@pulpfixer/kit/detect/docs';
import { detectDeploy, detectProduction, detectStaging } from '@pulpfixer/kit/detect/deploy';
import { findInstallTargets, installTargetOf } from '@pulpfixer/kit/detect/install';
import { detectPublishStaging } from '@pulpfixer/kit/detect/publish';
import { candidates } from '@pulpfixer/kit/detect/resolve';
import type { Task } from '@pulpfixer/kit/detect/stacks';
import { formatCmd, runCmd, shellCmd, withArgs } from '@pulpfixer/kit/exec';
import { findVersionsRoot } from './commands/ver.js';
import { lastMenuChoice, loadRepoConfig, rememberMenuChoice, resolveCustom, type CustomCommand, type Toolset } from '@pulpfixer/kit/config';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { badge, h2, termLine } from '@pulpfixer/kit/ui/text';
import { pluginEntries } from './plugins/index.js';
import { ownFor } from './plugins/own.js';
import { scratchEntries } from './scratch.js';
import { interactive } from '@pulpfixer/kit/util';
import { resolveProfile } from '@pulpfixer/kit/profiles';

const BUILTIN_NAMES = new Set(['dev', 'build', 'test', 'lint', 'install', 'doc', 'docs', 'deploy:staging', 'deploy:production', 'deploy', 'publish:staging', 'publish:cellars']);

function agentEntry(ctx: Context): Entry {
  const choice = resolveAgent({ env: process.env.PF_AGENT, configured: ctx.user.agent });
  const ready = Boolean(choice.agent && !choice.missing && !choice.unknown);
  return {
    name: 'agent',
    summary: 'Open the coding agent',
    group: 'Agent',
    detail: ready ? `${choice.agent!.label}${choice.source === 'detected' ? ' (auto)' : ''}` : 'not set up',
    run: () => agentCommand.run(ctx, []),
  };
}

function profileDetail(ctx: Context): string {
  const p = resolveProfile(ctx);
  if (!p) return Object.keys(ctx.user.profiles ?? {}).length ? 'none here' : 'not set up';
  return p.config ? `${p.name} (${p.source})` : `${p.name} (not configured)`;
}

/** Run a custom command from pulpfixer.json. */
export function runCustom(ctx: Context, name: string, args: string[]): Promise<number> {
  const cfg = ctx.config.commands[name]!;
  const root = ctx.repo?.root ?? ctx.cwd;
  return runCmd(withArgs(shellCmd(cfg.run, path.resolve(root, cfg.cwd ?? '.')), args), { base: root });
}

/** Run one tool of a toolset (its `cwd` is relative to the repo root, like a command's). */
function runTool(ctx: Context, cmd: CustomCommand, args: string[]): Promise<number> {
  const root = ctx.repo?.root ?? ctx.cwd;
  return runCmd(withArgs(shellCmd(cmd.run, path.resolve(root, cmd.cwd ?? '.')), args), { base: root });
}

/**
 * A menu entry that opens a submenu of `entries`: what a toolset and the workbench are. Without a terminal
 * running it prints the list (`runMenu` does that for a custom menu).
 */
export function submenuEntry(
  ctx: Context,
  o: { name: string; summary: string; group: string; cli: string; entries: Entry[]; title: string; historyKey: string; icon?: string },
): Entry {
  const n = o.entries.length;
  return {
    name: o.name,
    summary: o.summary,
    group: o.group,
    detail: `${n} tool${n === 1 ? '' : 's'}`,
    cli: o.cli,
    ...(o.icon ? { icon: o.icon } : {}),
    run: () => runMenu(ctx, { entries: o.entries, title: o.title, heading: o.name, historyKey: o.historyKey }),
  };
}

/** The entries inside a toolset: its tools, then the toolsets in it (each a submenu again). */
export function toolsetChildren(ctx: Context, set: Toolset, at: string[]): Entry[] {
  const group = set.group ?? at[at.length - 1]!;
  const tools: Entry[] = Object.entries(set.commands).map(([name, cmd]) => ({
    name,
    summary: cmd.description ?? cmd.run,
    group: cmd.group ?? group,
    cli: `pf ${[...at, name].join(' ')}`,
    ...(cmd.icon ? { icon: cmd.icon } : {}),
    run: () => runTool(ctx, cmd, []),
  }));
  const inner = Object.entries(set.toolsets).map(([name, sub]) => toolsetEntry(ctx, sub, [...at, name]));
  return [...tools, ...inner.map((e) => ({ ...e, group }))];
}

/** One toolset as a menu entry: `pf <set>` opens a menu of its tools. */
export function toolsetEntry(ctx: Context, set: Toolset, at: string[]): Entry {
  const name = at[at.length - 1]!;
  const entries = toolsetChildren(ctx, set, at);
  return submenuEntry(ctx, {
    name,
    summary: set.description ?? `${name} tools`,
    group: set.group ?? 'Tools',
    cli: `pf ${at.join(' ')}`,
    entries,
    title: `${at.join(' ')}: what do you want to run?`,
    historyKey: `toolset:${ctx.repo?.root ?? ctx.cwd}:${at.join(':')}`,
    icon: set.icon ?? 'list-tree',
  });
}

/**
 * `pf <set> [<toolset>...] [<tool> [args]]` for the repo's toolsets: runs the tool, or opens (a terminal) or
 * lists (no terminal) the toolset. Null when the first word is not a toolset or command of this repo; a word
 * that is not in the toolset is a usage error (exit 2) that lists what it has.
 */
export async function runCustomPath(ctx: Context, args: string[]): Promise<number | null> {
  const hit = resolveCustom(ctx.config, args);
  if (!hit) return null;
  if (hit.kind === 'command') return hit.path.length === 1 ? runCustom(ctx, hit.path[0]!, hit.rest) : runTool(ctx, hit.cmd, hit.rest);
  if (hit.kind === 'toolset') {
    return toolsetEntry(ctx, hit.toolset, hit.path).run();
  }
  const have = [...Object.keys(hit.toolset.commands), ...Object.keys(hit.toolset.toolsets)];
  process.stderr.write(`${badge.error(`pf ${hit.path.join(' ')} has no tool "${hit.name}". It has: ${have.join(', ') || 'nothing'}`, err())}\n`);
  return 2;
}

/** The workbench tools shown first in its submenu; the others follow in file order. */
const WORKBENCH_ORDER = ['wb-new', 'wb-promote', 'ddb-check'];

/**
 * In the pulpfixer checkout's root: one `workbench` entry (Agent group, next to `agent` and
 * `troubleshoot`) that opens a submenu of the tools registered in `workbench/pulpfixer.json`.
 * They run from `workbench/` (the folder pf would read them from), so `cli` says how to run the
 * same thing from a shell. The tools ask for missing inputs themselves when there is a terminal.
 */
export function workbenchEntries(ctx: Context): Entry[] {
  if (!ctx.repo) return [];
  const checkout = findCheckout(ctx.repo.root);
  if (!checkout || checkout !== path.resolve(ctx.repo.root)) return [];
  const dir = path.join(checkout, 'workbench');
  if (!fs.existsSync(dir)) return [];
  const rank = (n: string) => {
    const i = WORKBENCH_ORDER.indexOf(n);
    return i === -1 ? WORKBENCH_ORDER.length : i;
  };
  const tools = Object.entries(loadRepoConfig(dir).commands)
    .map(([name, cfg], i) => ({ name, cfg, i }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.i - b.i);
  if (!tools.length) return [];
  const sub: Entry[] = tools.map(({ name, cfg }) => ({
    name,
    summary: cfg.description ?? cfg.run,
    group: 'Workbench',
    cli: `(cd workbench && pf ${name})`,
    run: () => runCmd(shellCmd(cfg.run, path.resolve(dir, cfg.cwd ?? '.')), { base: dir }),
  }));
  return [
    submenuEntry(ctx, {
      name: 'workbench',
      summary: 'Ad-hoc and repeatable tools (new, promote, ddb-check)',
      group: 'Agent',
      cli: '(cd workbench && pf)',
      entries: sub,
      title: 'Workbench. What do you want to do?',
      historyKey: `workbench:${checkout}`,
    }),
  ];
}

function groupRank(g: string): number {
  const i = (GROUPS as readonly string[]).indexOf(g);
  return i === -1 ? GROUPS.indexOf('Tools') - 0.5 : i; // custom groups sit between Docs & deploy and Tools
}

/**
 * Everything the menu and the static list show for this context.
 * In a repo the entries adapted from it come first, as one block (run, build, deploy, the repo's own
 * commands and CLI: whatever was found); pf's own tools (agent, versions, plugins, ...) follow.
 */
export function entriesFor(ctx: Context): Entry[] {
  const entries: Entry[] = [];
  /** Detected for the repo: install, test, git, deploy, ... (shown after the repo's own definitions, indented). */
  const fromRepo: Entry[] = [];
  /** Defined by the repo itself: its commands in pulpfixer.json and its local CLI. They lead the menu. */
  const defined: Entry[] = [];
  /** Action metadata for an entry adapted from the repo: its id, the pf args that run it and the default icon / featured flag. */
  const action = (id: string, argv: string[], own: { icon?: string; featured?: boolean; when?: string[] } = {}) => {
    const d = defaultMeta(id);
    const when = own.when ?? d.when;
    return { id, argv, icon: own.icon ?? d.icon, featured: own.featured ?? d.featured, ...(when ? { when } : {}) };
  };
  const tool = (cmd: { name: string; summary: string; run: (c: Context, a: string[]) => Promise<number> }, group: string, detail?: string): Entry => ({
    name: cmd.name,
    summary: cmd.summary,
    group,
    ...(detail ? { detail } : {}),
    run: () => cmd.run(ctx, []),
  });

  if (ctx.repo) {
    entries.push(agentEntry(ctx));
    entries.push(tool(troubleshootCommand, 'Agent', profileDetail(ctx)));
    entries.push(...workbenchEntries(ctx));
    for (const t of TASK_COMMANDS) {
      const list = candidates(t.name as Task, ctx);
      if (list.length === 0) continue;
      fromRepo.push({
        name: t.name,
        summary: t.summary,
        group: t.group,
        ...action(t.name, [t.name]),
        detail: formatCmd(list[0]!.cmd, ctx.workdir) + (list.length > 1 ? `  (+${list.length - 1} more)` : ''),
        run: () => runTask(ctx, t.name as Task, { pick: true }),
      });
    }
    // Install: one entry per install target the repo defines, else the dependency install.
    const installs = findInstallTargets(ctx);
    if (installs.size) {
      for (const [target, cand] of installs) {
        fromRepo.push({
          name: `install ${target}`,
          summary: target === 'local' ? 'Install locally' : `Install to ${target}`,
          group: 'Develop',
          ...action(`install:${target}`, ['install', target]),
          detail: formatCmd(cand.cmd, ctx.workdir),
          run: () => runInstall(ctx, target),
        });
      }
    } else {
      const deps = candidates('install', ctx);
      if (deps.length) {
        fromRepo.push({
          name: 'install',
          summary: installCommand.summary,
          group: 'Develop',
          ...action('install', ['install']),
          detail: formatCmd(deps[0]!.cmd, ctx.workdir) + (deps.length > 1 ? `  (+${deps.length - 1} more)` : ''),
          run: () => runTask(ctx, 'install', { pick: true }),
        });
      }
    }
    const docs = detectDocs(ctx);
    if (docs.length) {
      fromRepo.push({
        name: 'doc',
        summary: 'Run the docs site locally',
        group: 'Docs & deploy',
        ...action('doc', ['doc']),
        detail: formatCmd(docs[0]!.cmd, ctx.workdir),
        run: () => runDoc(ctx, { pick: true }),
      });
    }
    const staging = detectStaging(ctx);
    if (staging.steps.length) {
      fromRepo.push({
        name: 'deploy staging',
        summary: 'Deploy to staging',
        group: 'Docs & deploy',
        ...action('deploy:staging', ['deploy', 'staging']),
        detail: `${staging.steps.length} step(s), asks first`,
        run: () => runDeployStaging(ctx),
      });
    } else {
      // No staging: offer the production or bare deploy the repo defines. It always asks first.
      const production = detectProduction(ctx);
      const bare = production.steps.length ? null : detectDeploy(ctx);
      const found = production.steps.length ? production : bare;
      if (found?.steps.length) {
        fromRepo.push({
          name: production.steps.length ? 'deploy production' : 'deploy',
          summary: production.steps.length ? 'Deploy to production' : 'Deploy (the repo\'s own deploy command)',
          group: 'Docs & deploy',
          ...(production.steps.length ? action('deploy:production', ['deploy', 'production']) : action('deploy', ['deploy'])),
          detail: formatCmd(found.steps[0]!.cmd, ctx.workdir) + ', asks first',
          run: () => runDeployAuto(ctx),
        });
      }
    }
    const publish = detectPublishStaging(ctx);
    if (publish.steps.length) {
      fromRepo.push({
        name: 'publish staging',
        summary: 'Publish to the staging registry (cellars)',
        group: 'Docs & deploy',
        ...action('publish:staging', ['publish', 'staging']),
        detail: formatCmd(publish.steps[0]!.cmd, ctx.workdir) + ', asks first',
        run: () => runPublishStaging(ctx),
      });
    }
    const push = ctx.repo.hasGit ? readRepo(ctx.repo.root) : null;
    if (push) {
      const cfg = loadLocalConfig(push.root).git?.push ?? {};
      const primary = resolvePrimary(cfg, push.upstreamRemote, push.remotes);
      const extra = (cfg.secondary ?? []).filter((r) => r !== primary).length;
      if (push.remotes.length) {
        fromRepo.push({
          name: 'git push',
          summary: 'Push to the primary remote and the backup remotes set up here',
          group: 'Develop',
          ...action('git:push', ['git', 'push']),
          detail: `${primary}${extra ? ` + ${extra} backup` : ''}`,
          run: () => gitCommand.run(ctx, ['push']),
        });
      }
      fromRepo.push({
        name: 'repo commit',
        summary: 'Commit everything with a message the agent writes from the changes',
        group: 'Develop',
        ...action('repo:commit', ['repo', 'commit']),
        detail: 'pf g, asks first',
        run: () => repoCommand.run(ctx, ['commit']),
      });
      fromRepo.push({
        name: 'git',
        summary: gitCommand.summary,
        group: 'Develop',
        run: () => gitCommand.run(ctx, []),
      });
    }
    // The pulpfixer checkout's own dev cycle (`pf c`): bump, commit, publish to staging, update pf.
    const checkout = findCheckout(ctx.repo.root);
    if (checkout && checkout === path.resolve(ctx.repo.root)) {
      fromRepo.push({
        name: 'cycle',
        summary: 'Dev cycle (bump, commit, publish, update pf)',
        group: 'Develop',
        ...action('cycle', ['c']),
        detail: 'pf c, asks first',
        run: () => runDevCycle(checkout),
      });
    }
    for (const [name, cfg] of Object.entries(ctx.config.commands)) {
      if (BUILTIN_NAMES.has(name) || installTargetOf(name)) continue;
      defined.push({
        name,
        summary: cfg.description ?? cfg.run,
        group: cfg.group ?? 'Tools',
        ...action(name, [name], { icon: cfg.icon, featured: cfg.featured, when: cfg.when }),
        ...(cfg.description ? { detail: cfg.run } : {}),
        run: () => runCustom(ctx, name, []),
      });
    }
    for (const [name, set] of Object.entries(ctx.config.toolsets ?? {})) {
      if (BUILTIN_NAMES.has(name)) continue;
      defined.push({ ...toolsetEntry(ctx, set, [name]), group: set.group ?? 'Tools' });
    }
    entries.push(tool(verCommand, 'Tools', findVersionsRoot(ctx.cwd) ? 'versions.json' : 'not set up yet'));
    const localCli = localCliFor(ctx);
    if (localCli) defined.push({ ...tool(toolsCommand, 'Tools', `${localCli.commands.length} in ${localCli.entry}`), ...action('tools', ['tools']) });
    entries.push(tool(skillCommand, 'Tools'));
    entries.push(tool(newCommand, 'Tools'));
    entries.push(tool(sdkCommand, 'Tools'));
    entries.push(tool(pluginCommand, 'Tools'));
    entries.push(tool(versionsCommand, 'Tools'));
    entries.push(tool(repoCommand, 'Tools'));
    entries.push(tool(profileCommand, 'Tools', profileDetail(ctx)));
    if (!ctx.repo.hasConfig) entries.push(tool(initCommand, 'Tools'));
    entries.push(tool(doctorCommand, 'Tools'));
    entries.push(tool(updateCommand, 'Tools'));
    entries.push(tool(aboutCommand, 'Help'));
  } else {
    entries.push(agentEntry(ctx));
    entries.push({ ...tool(skillCommand, 'Tools'), name: 'skill', summary: 'Run a skill' });
    entries.push(tool(pluginCommand, 'Tools'));
    entries.push(tool(newCommand, 'Tools'));
    entries.push(tool(sdkCommand, 'Tools'));
    entries.push(tool(templateCommand, 'Tools'));
    entries.push(tool(versionsCommand, 'Tools'));
    entries.push(tool(profileCommand, 'Tools', profileDetail(ctx)));
    entries.push(tool(doctorCommand, 'Tools'));
    entries.push(tool(setupCommand, 'Tools'));
    entries.push(tool(updateCommand, 'Tools'));
    entries.push(tool(aboutCommand, 'Help'));
  }
  entries.push(...pluginEntries(ctx));
  const ownList = ownMenuEntries(ctx, action);
  const byGroup = (list: Entry[]) =>
    list
      .map((e, i) => ({ e, i }))
      .sort((a, b) => groupRank(a.e.group) - groupRank(b.e.group) || a.i - b.i)
      .map(({ e }) => e);
  // One group for the repo's own entries keeps them together above the rest, whatever groups they had.
  const repoGroup = ctx.repo?.name ?? '';
  // The checkout's pipes or queries lead the repo block. Their group stays `pipes` or `queries`.
  // Then the scratch actions (yours, kept apart from the repo's helpers and from pf's own tools), then pf's own.
  // The repo's own definitions lead; the built-in actions pf found for it (install, repo commit, ...) continue
  // indented under them. With nothing defined there is nothing to indent under.
  const leading = ownList.length + defined.length > 0;
  return [
    ...ownList.map((e) => ({ ...e, origin: 'repo' as const })),
    ...byGroup(defined).map((e) => ({ ...e, group: repoGroup, origin: 'repo' as const })),
    ...byGroup(fromRepo).map((e) => ({ ...e, group: repoGroup, origin: 'repo' as const, ...(leading ? { indent: true } : {}) })),
    ...scratchEntries(ctx),
    ...byGroup(entries),
  ];
}

/** The own package's entries, with the action defaults filled in (`featured` stays off until the repo says so). */
function ownMenuEntries(
  ctx: Context,
  action: (id: string, argv: string[], own?: { icon?: string; featured?: boolean; when?: string[] }) => Pick<Entry, 'id' | 'argv' | 'icon' | 'featured' | 'when'>,
): Entry[] {
  const plugin = ownFor(ctx.repo?.root)?.plugin;
  if (!plugin?.own) return [];
  let list: Entry[];
  try {
    list = plugin.own(ctx);
  } catch {
    return [];
  }
  return list.map((e) => {
    if (!e.id || !e.argv) return e;
    const meta = action(e.id, e.argv, { icon: e.icon, featured: e.featured ?? false, ...(e.when ? { when: e.when } : {}) });
    return { ...e, ...meta };
  });
}

/** Static grouped list: `pf list`, and the fallback when there is no terminal. */
export function printList(ctx: Context, entries: Entry[] = entriesFor(ctx), heading?: string): void {
  const c = out();
  const key = (e: Entry) => e.cli ?? `pf ${e.name}`;
  const width = Math.max(...entries.map((e) => key(e).length));
  const sw = Math.max(...entries.map((e) => e.summary.length));
  const w = (s: string) => process.stdout.write(s + '\n');
  w(heading ? c.bold(heading) : ctx.repo ? `${c.bold(ctx.repo.name)}  ${c.dim(ctx.stacks.map((s) => s.label).join(', ') || 'no stack detected')}` : c.bold('Not inside a repo'));
  let group = '';
  for (const e of entries) {
    if (e.group !== group) {
      group = e.group;
      w(heading ? `\n${h2(group, c)}` : '');
    }
    w(`  ${e.indent ? '  ' : ''}${termLine(key(e), c)}${' '.repeat(width - key(e).length)}  ${e.detail ? e.summary.padEnd(sw) + c.dim('  ' + e.detail) : e.summary}`);
  }
  w(`\n${termLine('pf help', c)} ${c.dim('shows every command and option,')} ${termLine('pf s', c)} ${c.dim('lists the shortcuts.')}`);
}

/** Interactive menu. Without a terminal it prints the static list instead. */
export async function runMenu(
  ctx: Context,
  custom: { entries: Entry[]; title: string; heading: string; historyKey: string } | null = null,
): Promise<number> {
  if (!interactive()) {
    if (custom) printList(ctx, custom.entries, custom.heading);
    else printList(ctx);
    return 0;
  }
  const entries = custom?.entries ?? entriesFor(ctx);
  const title = custom?.title ?? (ctx.repo ? `What do you want to do in ${ctx.repo.name}?` : 'Not inside a repo. What now?');
  const historyKey = custom?.historyKey ?? ctx.repo?.root ?? '(no repo)';
  const last = entries.find((e) => e.name === lastMenuChoice(historyKey));
  const chosen = await pick(
    title,
    entries.map((e) => ({
      value: e,
      label: e.name,
      hint: e.origin === 'scratch' ? `${e.summary}  [scratch]` : e.summary,
      group: e.group,
      ...(e.indent ? { indent: true } : {}),
      ...(e.detail ? { detail: e.detail } : {}),
    })),
    // The main menu keeps its grouping but not the group names; custom menus (the ./pf launcher) keep them.
    {
      ...(last ? { initial: last } : {}),
      ...(custom ? {} : { groupNames: false }),
    },
  );
  if (!chosen) return 0;
  rememberMenuChoice(historyKey, chosen.name);
  process.stderr.write(`${err().dim('next time:')} ${termLine(chosen.cli ?? `pf ${chosen.name}`, err())}\n`);
  return chosen.run();
}
