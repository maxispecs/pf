import { ICON_NAME, SHORT_NAME, setRepoConfigSection, type ActionOverride, type CustomCommand } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { buildStack, displayVersion, version } from '@pulpfixer/kit/version';
import { defaultMeta, EXTRA_ACTIONS } from '../actionmeta.js';
import { entriesFor } from '../menu.js';

/** One thing the repo can do, as `pf actions --json` lists it (editors draw the featured ones as buttons). */
export interface ActionInfo {
  /** Stable id: `dev`, `deploy:staging`, `install:local`, a custom command's name. Keys the `actions` section of pulpfixer.json. */
  id: string;
  /** Short name for a tooltip: "Deploy to staging". */
  label: string;
  summary: string;
  group: string;
  /** Codicon name. */
  icon: string;
  featured: boolean;
  /** Conditions that must all hold for an editor to show its button (`changes`, `unpushed`, `pfBehind`); empty: always. */
  when: string[];
  /** The pf arguments that run it (`pf deploy staging`). */
  argv: string[];
  /** Where it comes from: `repo` (the repo's helpers, commands and own pipes or queries), `scratch` (a scratch action of yours) or `pf` (pf's own command). Additive. */
  origin: 'repo' | 'scratch' | 'pf';
  /** For a scratch action: `script`, `pipes`, `queries` or `pipes+queries`. */
  kind?: string;
  /**
   * Parent icon this action's button sits under. Absent: its own button.
   * An override of `""` is resolved away, so this is only set when the action is in a menu.
   */
  menu?: string;
}

/** One parent icon, as `pf actions --json` lists it. `label` and `icon` are filled in when the repo left them out. */
export interface ActionMenuInfo {
  id: string;
  label: string;
  /** Codicon. `list-tree` when the repo named no icon. */
  icon: string;
}

/** Icon a parent uses when its `menus` entry sets none. The card uses the same fallback for a menu with no entry. */
export const DEFAULT_MENU_ICON = 'list-tree';

/** The pf that printed the document: an editor compares `stack` with the repo's `versions.json` (the `pfBehind` condition). */
export interface PfInfo {
  version: string;
  /** The stack version this pf was built from; null for a build with no stamp. */
  stack: string | null;
}

/** Bump when a field of `ActionInfo` changes meaning; the JSON carries it so a client can refuse a newer shape. */
export const ACTIONS_SCHEMA = 1;

/**
 * Every action the repo has, with the repo's overrides applied (`actions` in pulpfixer.json beats a custom
 * command's own `icon` / `featured` / `menu`, which beat the defaults). Empty outside a repo.
 */
export function listActions(ctx: Context): ActionInfo[] {
  if (!ctx.repo) return [];
  const list: ActionInfo[] = [];
  for (const e of entriesFor(ctx)) {
    if (!e.id || !e.argv) continue;
    const over = ctx.config.actions?.[e.id];
    const cfg = ctx.config.commands[e.id];
    const d = defaultMeta(e.id);
    list.push({
      id: e.id,
      // A custom command with no description has its command line as summary: the name is the better tooltip.
      label: cfg && !cfg.description && e.summary === cfg.run ? e.id : e.summary,
      summary: e.summary,
      group: e.group,
      icon: over?.icon ?? e.icon ?? d.icon,
      featured: over?.featured ?? e.featured ?? d.featured,
      // `e.when` already holds a custom command's own `when`, else the default.
      when: over?.when ?? e.when ?? d.when ?? [],
      argv: e.argv,
      origin: e.origin === 'scratch' ? 'scratch' : 'repo',
      ...(e.kind ? { kind: e.kind } : {}),
      ...menuOf(over, cfg),
    });
  }
  // pf's own commands that fit any repo (`git:push` with no remote yet, `agent`, `update`, ...): offered on
  // the settings page, never featured unless the repo says so. A repo action or custom command with the same id wins.
  const taken = new Set(list.map((a) => a.id));
  for (const x of EXTRA_ACTIONS) {
    if (taken.has(x.id) || (x.needsGit && !ctx.repo.hasGit)) continue;
    const over = ctx.config.actions?.[x.id];
    const d = defaultMeta(x.id);
    list.push({
      id: x.id,
      label: x.summary,
      summary: x.summary,
      group: x.group,
      icon: over?.icon ?? d.icon,
      featured: over?.featured ?? false,
      when: over?.when ?? d.when ?? [],
      argv: x.argv,
      origin: 'pf',
      ...menuOf(over, undefined),
    });
  }
  return list;
}

/** The menu an action belongs to: the override wins, and `""` there means it is not in one. */
function menuOf(over: ActionOverride | undefined, cfg: CustomCommand | undefined): { menu: string } | undefined {
  const menu = over?.menu !== undefined ? over.menu : cfg?.menu;
  return menu ? { menu } : undefined;
}

/** The parent icons this repo defines, in the order of the `menus` section. */
export function listMenus(ctx: Context): ActionMenuInfo[] {
  return Object.entries(ctx.config.menus ?? {}).map(([id, m]) => ({
    id,
    label: m.label ?? id,
    icon: m.icon ?? DEFAULT_MENU_ICON,
  }));
}

/** The JSON document `pf actions --json` prints. */
export function actionsDocument(
  ctx: Context,
  all: boolean,
  pf: PfInfo = { version: version(), stack: buildStack() },
): { schema: number; repo: string | null; pf: PfInfo; menus?: ActionMenuInfo[]; actions: ActionInfo[] } {
  const actions = listActions(ctx);
  const menus = listMenus(ctx);
  return {
    schema: ACTIONS_SCHEMA,
    repo: ctx.repo?.name ?? null,
    pf,
    ...(menus.length ? { menus } : {}),
    actions: all ? actions : actions.filter((a) => a.featured),
  };
}

const w = (s: string) => process.stdout.write(s + '\n');
const fail = (msg: string) => {
  process.stderr.write(`${badgeLabel('error', err())} ${msg}\n`);
  return 1;
};

/** The footer of the table: the pf that listed the actions and the stack it was built from. */
export function pfLine(pf: PfInfo): string {
  return `pf ${displayVersion(pf.version)} (${pf.stack ? displayVersion(pf.stack) : 'unknown: a build with no stamp'})`;
}

function printTable(ctx: Context, all: boolean): number {
  const c = out();
  const doc = actionsDocument(ctx, all);
  const actions = doc.actions;
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  if (!actions.length) {
    w(`No ${all ? '' : 'featured '}actions in ${ctx.repo.name}.${all ? '' : ` ${termLine('pf actions --all', c)} lists every action.`}`);
    w(c.dim(pfLine(doc.pf)));
    return 0;
  }
  const idW = Math.max(...actions.map((a) => a.id.length));
  const iconW = Math.max(...actions.map((a) => a.icon.length));
  w(`${c.bold(ctx.repo.name)}  ${c.dim(all ? 'every action; * = featured (a button)' : 'featured actions (a button each)')}`);
  for (const a of actions) {
    // Scratch actions say so (and what they hold); the repo's own actions and pf's commands need no mark.
    const mark = a.origin === 'scratch' ? c.dim(`  [scratch ${a.kind ?? ''}]`.replace(' ]', ']')) : '';
    const menu = a.menu ? c.dim(`  [menu ${a.menu}]`) : '';
    w(`  ${a.featured ? '*' : ' '} ${c.bold(a.id.padEnd(idW))}  ${c.dim(a.icon.padEnd(iconW))}  ${a.summary}  ${c.dim(`pf ${a.argv.join(' ')}`)}${mark}${menu}${a.when.length ? c.dim(`  (when ${a.when.join(' + ')})`) : ''}`);
  }
  w(c.dim(pfLine(doc.pf)));
  return 0;
}

/** Set `featured` (and optionally `icon` and `menu`) for the given ids in the `actions` section of pulpfixer.json. */
export function setFeatured(ctx: Context, ids: string[], featured: boolean, opts: { icon?: string; menu?: string; dryRun?: boolean } = {}): number {
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  if (!ids.length) return fail(`name the action(s): pf actions ${featured ? 'feature' : 'unfeature'} <id...>. pf actions --all lists them.`);
  if (opts.icon !== undefined && !ICON_NAME.test(opts.icon)) return fail(`"${opts.icon}" is not a codicon name (lowercase letters, digits and dashes, e.g. cloud-upload).`);
  if (opts.menu !== undefined && opts.menu !== '' && !SHORT_NAME.test(opts.menu)) return fail(`"${opts.menu}" is not a menu name (a letter, then lowercase letters, digits and dashes, e.g. services).`);
  const known = new Map(listActions(ctx).map((a) => [a.id, a]));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) return fail(`no such action: ${unknown.join(', ')}. Known: ${[...known.keys()].join(', ') || 'none'}.`);
  const values: Record<string, unknown> = {};
  for (const id of ids) {
    values[id] = { ...(ctx.config.actions?.[id] ?? {}), featured, ...(opts.icon ? { icon: opts.icon } : {}), ...(opts.menu !== undefined ? { menu: opts.menu } : {}) };
  }
  const r = setRepoConfigSection(ctx.repo.root, 'actions', values, { dryRun: opts.dryRun });
  if (!r.ok) return fail(r.error);
  const c = err();
  const verb = featured ? 'featured' : 'unfeatured';
  const menuNote = opts.menu === undefined ? '' : opts.menu ? ` in menu ${opts.menu},` : ', not in a menu,';
  process.stderr.write(
    r.changed
      ? `${opts.dryRun ? 'would set' : 'set'} ${ids.map((i) => c.bold(i)).join(', ')} ${verb}${menuNote} in pulpfixer.json\n`
      : `${ids.map((i) => c.bold(i)).join(', ')} already ${verb}${menuNote.slice(0, -1)}\n`,
  );
  return 0;
}

/** Write or remove one parent icon in the `menus` section. Removing it leaves each action's `menu` as it is. */
export function setMenu(ctx: Context, name: string, opts: { icon?: string; label?: string; remove?: boolean; dryRun?: boolean } = {}): number {
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  if (!SHORT_NAME.test(name)) return fail(`"${name}" is not a menu name (a letter, then lowercase letters, digits and dashes, e.g. services).`);
  if (opts.icon !== undefined && !ICON_NAME.test(opts.icon)) return fail(`"${opts.icon}" is not a codicon name (lowercase letters, digits and dashes, e.g. server).`);
  if (opts.label !== undefined && (opts.label.trim() === '' || /[\u0000-\u001f\u007f]/.test(opts.label))) return fail('a menu label is plain text.');
  const c = err();
  if (opts.remove) {
    if (!ctx.config.menus || !Object.hasOwn(ctx.config.menus, name)) return fail(`no such menu: ${name}.`);
    const r = setRepoConfigSection(ctx.repo.root, 'menus', { [name]: undefined }, { dryRun: opts.dryRun });
    if (!r.ok) return fail(r.error);
    process.stderr.write(`${opts.dryRun ? 'would remove' : 'removed'} menu ${c.bold(name)} from pulpfixer.json\n`);
    return 0;
  }
  const current = ctx.config.menus?.[name] ?? {};
  const next = { ...current, ...(opts.label !== undefined ? { label: opts.label.trim() } : {}), ...(opts.icon ? { icon: opts.icon } : {}) };
  const r = setRepoConfigSection(ctx.repo.root, 'menus', { [name]: next }, { dryRun: opts.dryRun });
  if (!r.ok) return fail(r.error);
  process.stderr.write(
    r.changed
      ? `${opts.dryRun ? 'would set' : 'set'} menu ${c.bold(name)} in pulpfixer.json\n`
      : `menu ${c.bold(name)} already set\n`,
  );
  return 0;
}

/** `pf actions menu <name>` writes the parent; `pf actions menu remove <name>` drops it. */
function runMenu(ctx: Context, args: string[], opts: { icon?: string; label?: string; dryRun?: boolean }): number {
  const [name, ...rest] = args;
  if (name === 'remove') {
    const [id, ...more] = rest;
    if (!id || more.length) return fail(`name the menu: pf actions menu remove <name>.`);
    return setMenu(ctx, id, { remove: true, dryRun: opts.dryRun });
  }
  if (!name || rest.length) return fail(`usage: pf actions menu <name> [--icon <codicon>] [--label <text>] | pf actions menu remove <name>`);
  return setMenu(ctx, name, opts);
}

export const actionsCommand: Command = {
  name: 'actions',
  summary: 'List the repo actions editors show as buttons, and choose which are featured',
  group: 'Tools',
  usage: 'pf actions [--all] [--json] | pf actions feature|unfeature <id...> [--icon <codicon>] [--menu <name>] [--dry-run] | pf actions menu <name> [--icon <codicon>] [--label <text>] [--dry-run] | pf actions menu remove <name> [--dry-run]',
  async run(ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const all = takeFlag(rest, '--all', '-a');
    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const icon = takeOption(rest, '--icon');
    const menu = takeOption(rest, '--menu');
    const label = takeOption(rest, '--label');
    const [sub, ...ids] = rest;
    if (sub === 'feature' || sub === 'unfeature') return setFeatured(ctx, ids, sub === 'feature', { icon, menu, dryRun });
    if (sub === 'menu') return runMenu(ctx, ids, { icon, label, dryRun });
    if (sub) return fail(`unknown argument "${sub}". Usage: ${actionsCommand.usage}`);
    if (json) {
      w(JSON.stringify(actionsDocument(ctx, all)));
      return 0;
    }
    return printTable(ctx, all);
  },
};
