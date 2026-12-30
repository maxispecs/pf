import { ICON_NAME, SHORT_NAME, isActionLabel, listTools, setRepoConfigKey, setRepoConfigSection, toolsetAt, toolsetMenuId, type ActionMenu, type ActionOverride, type CustomCommand } from '@pulpfixer/kit/config';
import { buildContext, type Context } from '@pulpfixer/kit/context';
import { flattenActions, listScratchActions } from '@pulpfixer/kit/scratch-actions';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { buildStack, displayVersion, version } from '@pulpfixer/kit/version';
import { expandActions, planApply, planAssignMenu, planMove, planPlace, planRelease, suggestions, type LayoutWrite, type SlotAction, type SlotMenu, type Suggestion } from '../actionlayout.js';
import { defaultMeta, EXTRA_ACTIONS } from '../actionmeta.js';
import { entriesFor } from '../menu.js';

/** One thing the repo can do, as `pf actions --json` lists it (editors draw the featured ones as buttons). */
export interface ActionInfo {
  /** Stable id: `dev`, `deploy:staging`, `install:local`, a custom command's name. Keys the `actions` section of pulpfixer.json. */
  id: string;
  /** Short name for a tooltip: "Deploy to staging". `actions.<id>.label` replaces it. */
  label: string;
  /** pf's own label, set only while the repo renames the action. Additive. */
  defaultLabel?: string;
  /** pf's own icon, set only while the repo overrides it. Additive. */
  defaultIcon?: string;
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
  /** Child action ids, in menu order. Omitted when the repo set none. */
  items?: string[];
  /** The card draws a single visible child as that action. Omitted when off. */
  promoteSingle?: boolean;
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

/** Writes this pf has that an older one did not, so an editor offers only what works: `place` is `move --before/--last`, `edit` is `pf actions edit`. */
export const ACTIONS_SUPPORTS = ['place', 'edit'] as const;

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
      icon: e.icon ?? d.icon,
      featured: over?.featured ?? e.featured ?? d.featured,
      // `e.when` already holds a custom command's own `when`, else the default.
      when: over?.when ?? e.when ?? d.when ?? [],
      argv: e.argv,
      origin: e.origin === 'scratch' ? 'scratch' : 'repo',
      ...(e.kind ? { kind: e.kind } : {}),
      ...menuOf(over, cfg),
    });
  }
  // The tools inside scratch toolsets (`pf etl fetch`): `scratch:<set>:<tool>`, under a menu named like the toolset.
  for (const top of listScratchActions(ctx.repo.root)) {
    for (const a of flattenActions(top.children)) {
      if (a.kind === 'toolset') continue;
      const id = `scratch:${a.path.join(':')}`;
      const over = ctx.config.actions?.[id];
      const parent = a.path.slice(0, -1);
      const menu = over?.menu !== undefined ? over.menu : parent.join('-').slice(0, 40).replace(/-+$/, '');
      list.push({
        id,
        label: a.path.join(' '),
        summary: a.manifest.summary,
        group: a.manifest.group ?? 'Scratch actions',
        icon: a.manifest.icon ?? (a.kind === 'script' ? 'terminal' : 'package'),
        featured: over?.featured ?? a.manifest.featured ?? false,
        when: over?.when ?? a.manifest.when ?? [],
        argv: a.path,
        origin: 'scratch',
        kind: a.kind,
        ...(menu ? { menu } : {}),
      });
    }
  }
  // The tools of the repo's toolsets (`pf data fetch`): id `<set>:<tool>`, under a menu named like the toolset
  // unless an override or the tool's own `menu` says otherwise. Never featured unless the repo says so.
  for (const t of listTools(ctx.config)) {
    if (list.some((a) => a.id === t.id)) continue;
    const over = ctx.config.actions?.[t.id];
    const set = toolsetAt(ctx.config, t.toolset);
    const d = defaultMeta(t.id);
    const menu = over?.menu !== undefined ? over.menu : (t.cmd.menu ?? toolsetMenuId(ctx.config, t.toolset));
    list.push({
      id: t.id,
      label: t.cmd.description ? t.cmd.description : t.path.join(' '),
      summary: t.cmd.description ?? t.cmd.run,
      group: t.cmd.group ?? set?.group ?? 'Tools',
      icon: t.cmd.icon ?? set?.icon ?? d.icon,
      featured: over?.featured ?? t.cmd.featured ?? false,
      when: over?.when ?? t.cmd.when ?? [],
      argv: t.path,
      origin: 'repo',
      ...(menu ? { menu } : {}),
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
      icon: d.icon,
      featured: over?.featured ?? false,
      when: over?.when ?? d.when ?? [],
      argv: x.argv,
      origin: 'pf',
      ...menuOf(over, undefined),
    });
  }
  // A stored button order pulls parents and actions into place. No order: the list above, unchanged.
  return expandActions(list.map((a) => renamed(a, ctx.config.actions)), ctx.config.menus ?? {}, ctx.config.buttonOrder);
}

/** The repo's own name and icon for an action, with pf's kept beside them. */
function renamed(action: ActionInfo, overrides: Record<string, ActionOverride> | undefined): ActionInfo {
  const over = overrides && Object.hasOwn(overrides, action.id) ? overrides[action.id] : undefined;
  if (!over?.label && !over?.icon) return action;
  return {
    ...action,
    ...(over.label ? { label: over.label, defaultLabel: action.label } : {}),
    ...(over.icon ? { icon: over.icon, defaultIcon: action.icon } : {}),
  };
}

/** The menu an action belongs to: the override wins, and `""` there means it is not in one. */
function menuOf(over: ActionOverride | undefined, cfg: CustomCommand | undefined): { menu: string } | undefined {
  const menu = over?.menu !== undefined ? over.menu : cfg?.menu;
  return menu ? { menu } : undefined;
}

/** The parent icons this repo defines, in the order of the `menus` section. */
export function listMenus(ctx: Context): ActionMenuInfo[] {
  // A toolset is a menu of its own: the card draws its tools under one parent icon, with the toolset's icon.
  const toolsets = new Map<string, { label: string; icon: string; grouped: boolean }>();
  for (const t of listTools(ctx.config)) {
    const id = toolsetMenuId(ctx.config, t.toolset);
    const set = toolsetAt(ctx.config, t.toolset);
    const override = ctx.config.actions?.[t.id]?.menu;
    const grouped = !t.cmd.menu && (override === undefined || override === id);
    toolsets.set(id, { label: t.toolset.join(' '), icon: set?.icon ?? DEFAULT_MENU_ICON, grouped: grouped || toolsets.get(id)?.grouped === true });
  }
  // An entry written for a toolset's menu (its order, say) may hold no label or icon: the toolset's apply.
  const list: ActionMenuInfo[] = Object.entries(ctx.config.menus ?? {}).map(([id, m]) => ({
    id,
    label: m.label ?? toolsets.get(id)?.label ?? id,
    icon: m.icon ?? toolsets.get(id)?.icon ?? DEFAULT_MENU_ICON,
    ...(m.items?.length ? { items: [...m.items] } : {}),
    ...(m.promoteSingle ? { promoteSingle: true } : {}),
  }));
  const have = new Set(list.map((m) => m.id));
  for (const [id, set] of toolsets) {
    if (!have.has(id) && set.grouped) list.push({ id, label: set.label, icon: set.icon });
  }
  return list;
}

/** The JSON document `pf actions --json` prints. */
export function actionsDocument(
  ctx: Context,
  all: boolean,
  pf: PfInfo = { version: version(), stack: buildStack() },
): { schema: number; repo: string | null; pf: PfInfo; supports: readonly string[]; order?: string[]; suggestions?: Suggestion[]; menus?: ActionMenuInfo[]; actions: ActionInfo[] } {
  const actions = listActions(ctx);
  const menus = listMenus(ctx);
  const suggested = all ? suggestions(actions.map(toSlot)) : [];
  return {
    schema: ACTIONS_SCHEMA,
    repo: ctx.repo?.name ?? null,
    pf,
    supports: ACTIONS_SUPPORTS,
    ...(ctx.config.buttonOrder?.length ? { order: ctx.config.buttonOrder } : {}),
    ...(suggested.length ? { suggestions: suggested } : {}),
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

/** Write or remove one parent icon in the `menus` section. Removing it leaves each action's `menu` as it is, unless `release`. */
export function setMenu(
  ctx: Context,
  name: string,
  opts: { icon?: string; label?: string; resetIcon?: boolean; resetLabel?: boolean; promoteSingle?: boolean; remove?: boolean; release?: boolean; dryRun?: boolean } = {},
): number {
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  if (!SHORT_NAME.test(name)) return fail(`"${name}" is not a menu name (a letter, then lowercase letters, digits and dashes, e.g. services).`);
  if (opts.icon !== undefined && !ICON_NAME.test(opts.icon)) return fail(`"${opts.icon}" is not a codicon name (lowercase letters, digits and dashes, e.g. server).`);
  if (opts.label !== undefined && (opts.label.trim() === '' || /[\u0000-\u001f\u007f]/.test(opts.label))) return fail('a menu label is plain text.');
  const c = err();
  if (opts.remove) {
    if (opts.release) return releaseMenu(ctx, name, opts.dryRun);
    if (!ctx.config.menus || !Object.hasOwn(ctx.config.menus, name)) return fail(`no such menu: ${name}.`);
    const r = setRepoConfigSection(ctx.repo.root, 'menus', { [name]: undefined }, { dryRun: opts.dryRun });
    if (!r.ok) return fail(r.error);
    process.stderr.write(`${opts.dryRun ? 'would remove' : 'removed'} menu ${c.bold(name)} from pulpfixer.json\n`);
    return 0;
  }
  const current = ctx.config.menus?.[name] ?? {};
  const next: ActionMenu = {
    ...current,
    ...(opts.label !== undefined ? { label: opts.label.trim() } : {}),
    ...(opts.icon ? { icon: opts.icon } : {}),
    ...(opts.promoteSingle !== undefined ? { promoteSingle: opts.promoteSingle } : {}),
  };
  if (opts.resetLabel) delete next.label;
  if (opts.resetIcon) delete next.icon;
  const r = setRepoConfigSection(ctx.repo.root, 'menus', { [name]: next }, { dryRun: opts.dryRun });
  if (!r.ok) return fail(r.error);
  process.stderr.write(
    r.changed
      ? `${opts.dryRun ? 'would set' : 'set'} menu ${c.bold(name)} in pulpfixer.json\n`
      : `menu ${c.bold(name)} already set\n`,
  );
  return 0;
}

/** `pf actions menu <name>` writes the parent; `pf actions menu remove <name>` drops it. `--release` also ungroups its actions. */
function runMenu(ctx: Context, args: string[], opts: { icon?: string; label?: string; resetIcon?: boolean; resetLabel?: boolean; promoteSingle?: boolean; dryRun?: boolean }): number {
  const rest = [...args];
  const release = takeFlag(rest, '--release');
  const [name, ...more] = rest;
  if (name === 'remove') {
    const [id, ...extra] = more;
    if (!id || extra.length) return fail(`name the menu: pf actions menu remove <name>.`);
    return setMenu(ctx, id, { remove: true, release, dryRun: opts.dryRun });
  }
  if (release) return fail('--release is only for pf actions menu remove <name>.');
  if (!name || more.length) return fail(`usage: pf actions menu <name> [--icon <codicon> | --reset-icon] [--label <text> | --reset-label] [--promote-single] | pf actions menu remove <name> [--release]`);
  return setMenu(ctx, name, opts);
}

/** `pf actions edit <id>`: the name and icon editors show for an action. Whether it is a button stays as it is. */
export function editAction(ctx: Context, id: string, opts: { label?: string; icon?: string; resetLabel?: boolean; resetIcon?: boolean; dryRun?: boolean }): number {
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  if (opts.label !== undefined && !isActionLabel(opts.label)) return fail('an action name is one line of plain text, at most 120 characters.');
  if (opts.icon !== undefined && !ICON_NAME.test(opts.icon)) return fail(`"${opts.icon}" is not a codicon name (lowercase letters, digits and dashes, e.g. cloud-upload).`);
  if (opts.label === undefined && opts.icon === undefined && !opts.resetLabel && !opts.resetIcon) return fail('say what to change: --label <text>, --reset-label, --icon <codicon> or --reset-icon.');
  if (!listActions(ctx).some((a) => a.id === id)) return fail(`no such action: ${id}. pf actions --all lists them.`);
  const next: ActionOverride = {
    ...(ctx.config.actions?.[id] ?? {}),
    ...(opts.label !== undefined ? { label: opts.label.trim() } : {}),
    ...(opts.icon !== undefined ? { icon: opts.icon } : {}),
  };
  if (opts.resetLabel) delete next.label;
  if (opts.resetIcon) delete next.icon;
  const r = setRepoConfigSection(ctx.repo.root, 'actions', { [id]: Object.keys(next).length ? next : undefined }, { dryRun: opts.dryRun });
  if (!r.ok) return fail(r.error);
  const c = err();
  process.stderr.write(r.changed ? `${opts.dryRun ? 'would update' : 'updated'} ${c.bold(id)} in pulpfixer.json\n` : `${c.bold(id)} already set\n`);
  return 0;
}

function toSlot(action: ActionInfo): SlotAction {
  // The suggested groups match on pf's own names, so renaming an action does not change what is offered.
  return { id: action.id, label: action.defaultLabel ?? action.label, featured: action.featured, ...(action.menu ? { menu: action.menu } : {}) };
}

function slotMenus(ctx: Context): Record<string, SlotMenu> {
  const out: Record<string, SlotMenu> = {};
  for (const [id, menu] of Object.entries(ctx.config.menus ?? {})) {
    out[id] = { ...(menu.items ? { items: menu.items } : {}), ...(menu.promoteSingle !== undefined ? { promoteSingle: menu.promoteSingle } : {}) };
  }
  return out;
}

/** Write `buttonOrder`, then menu `items`, then action patches. Each section is written once. */
function writeLayout(
  ctx: Context,
  layout: { buttonOrder?: string[]; items?: Record<string, string[]>; actions?: Record<string, { menu?: string; featured?: boolean }> },
  dryRun?: boolean,
): number | undefined {
  const root = ctx.repo!.root;
  if (layout.buttonOrder) {
    const order = setRepoConfigKey(root, 'buttonOrder', layout.buttonOrder, { dryRun });
    if (!order.ok) return fail(order.error);
  }
  if (layout.items && Object.keys(layout.items).length) {
    const values: Record<string, unknown> = {};
    for (const [id, items] of Object.entries(layout.items)) {
      values[id] = { ...(ctx.config.menus?.[id] ?? {}), items };
    }
    const menus = setRepoConfigSection(root, 'menus', values, { dryRun });
    if (!menus.ok) return fail(menus.error);
  }
  if (layout.actions && Object.keys(layout.actions).length) {
    const values: Record<string, unknown> = {};
    for (const [id, patch] of Object.entries(layout.actions)) {
      const { menu, featured } = patch;
      values[id] = { ...(ctx.config.actions?.[id] ?? {}), ...(featured !== undefined ? { featured } : {}), ...(menu !== undefined ? { menu } : {}) };
    }
    const actions = setRepoConfigSection(root, 'actions', values, { dryRun });
    if (!actions.ok) return fail(actions.error);
  }
  return undefined;
}

function releaseMenu(ctx: Context, name: string, dryRun?: boolean): number {
  const actions = listActions(ctx).map(toSlot);
  const plan = planRelease(actions, slotMenus(ctx), ctx.config.buttonOrder, name);
  if (!plan.ok) return fail(plan.error);
  const patches: Record<string, { menu: string }> = {};
  for (const id of plan.clear) patches[id] = { menu: '' };
  const wrote = writeLayout(ctx, { buttonOrder: plan.buttonOrder, actions: patches }, dryRun);
  if (wrote !== undefined) return wrote;
  const removed = setRepoConfigSection(ctx.repo!.root, 'menus', { [name]: undefined }, { dryRun });
  if (!removed.ok) return fail(removed.error);
  const c = err();
  process.stderr.write(`${dryRun ? 'would remove' : 'removed'} menu ${c.bold(name)} and left its actions as their own buttons\n`);
  return 0;
}

/** `--before <id>` / `--last`: put a parent, or with `--menu` an action, at an exact place. */
function runPlace(ctx: Context, id: string, opts: { menu?: string; before?: string; feature?: boolean; dryRun?: boolean }): number {
  const plan = planPlace(listActions(ctx).map(toSlot), slotMenus(ctx), ctx.config.buttonOrder, id, { ...(opts.menu !== undefined ? { menu: opts.menu } : {}), ...(opts.before !== undefined ? { before: opts.before } : {}) });
  if (!plan.ok) return fail(plan.error);
  const patch = { ...(plan.menu !== undefined ? { menu: plan.menu } : {}), ...(opts.feature ? { featured: true } : {}) };
  const c = err();
  if (!plan.changed && !opts.feature) {
    process.stderr.write(`${c.bold(id)} is already there\n`);
    return 0;
  }
  const write: Pick<LayoutWrite, 'items'> & { buttonOrder?: string[] } = { items: plan.items, ...(plan.changed ? { buttonOrder: plan.buttonOrder } : {}) };
  const wrote = writeLayout(ctx, { ...write, ...(Object.keys(patch).length ? { actions: { [id]: patch } } : {}) }, opts.dryRun);
  if (wrote !== undefined) return wrote;
  process.stderr.write(`${opts.dryRun ? 'would move' : 'moved'} ${c.bold(id)}\n`);
  return 0;
}

function runMove(ctx: Context, args: string[], opts: { up: boolean; down: boolean; menu?: string; before?: string; last?: boolean; feature?: boolean; dryRun?: boolean }): number {
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  const [id, ...rest] = args;
  if (!id || rest.length) return fail('usage: pf actions move <id> (--up | --down | --menu <name> | [--menu <name>] (--before <id> | --last) [--feature])');
  const placing = opts.before !== undefined || opts.last === true;
  if (opts.feature && (!placing || opts.menu === undefined)) return fail('--feature goes with --menu and --before or --last.');
  if (placing) {
    if (opts.before !== undefined && opts.last) return fail('pass either --before <id> or --last.');
    if (opts.up || opts.down) return fail('move one way at a time: --up, --down, or --before / --last.');
    if (opts.menu !== undefined && opts.menu !== '' && !SHORT_NAME.test(opts.menu)) return fail(`"${opts.menu}" is not a menu name (a letter, then lowercase letters, digits and dashes, e.g. services).`);
    return runPlace(ctx, id, opts);
  }
  if (opts.up === opts.down && opts.menu === undefined) return fail('say which way: pf actions move <id> --up, --down, or --menu <name>.');
  if ((opts.up || opts.down) && opts.menu !== undefined) return fail('move one way at a time: --up, --down, or --menu.');
  if (opts.menu !== undefined && opts.menu !== '' && !SHORT_NAME.test(opts.menu)) return fail(`"${opts.menu}" is not a menu name (a letter, then lowercase letters, digits and dashes, e.g. services).`);
  const actions = listActions(ctx).map(toSlot);
  const menus = slotMenus(ctx);
  const c = err();
  if (opts.menu !== undefined) {
    const plan = planAssignMenu(actions, menus, ctx.config.buttonOrder, id, opts.menu);
    if (!plan.ok) return fail(plan.error);
    if (!plan.changed) {
      process.stderr.write(`${c.bold(id)} is already ${opts.menu ? `in menu ${opts.menu}` : 'not in a menu'}\n`);
      return 0;
    }
    const wrote = writeLayout(ctx, { buttonOrder: plan.buttonOrder, items: plan.items, actions: { [id]: { menu: plan.menu } } }, opts.dryRun);
    if (wrote !== undefined) return wrote;
    process.stderr.write(`${opts.dryRun ? 'would move' : 'moved'} ${c.bold(id)} ${opts.menu ? `into menu ${opts.menu}` : 'out of its menu'}\n`);
    return 0;
  }
  const plan = planMove(actions, menus, ctx.config.buttonOrder, id, opts.up ? 'up' : 'down');
  if (!plan.ok) return fail(plan.error);
  if (plan.changed) {
    const wrote = writeLayout(ctx, { buttonOrder: plan.buttonOrder, items: plan.items }, opts.dryRun);
    if (wrote !== undefined) return wrote;
  }
  if (!plan.placed) {
    process.stderr.write(`${c.bold(id)} is already ${opts.up ? 'first' : 'last'}\n`);
    return 0;
  }
  process.stderr.write(`${opts.dryRun ? 'would move' : 'moved'} ${c.bold(id)} ${opts.up ? 'up' : 'down'}\n`);
  return 0;
}

function runSuggest(ctx: Context, args: string[], opts: { json: boolean; dryRun?: boolean }): number {
  if (!ctx.repo) return fail('pf actions needs a repo. Run it inside a project directory.');
  const [sub, ...ids] = args;
  const actions = listActions(ctx).map(toSlot);
  if (sub === 'apply') return applySuggestions(ctx, actions, ids, opts.dryRun);
  if (sub) return fail(`unknown argument "${sub}". Usage: pf actions suggest [--json] | pf actions suggest apply <id...>`);
  const list = suggestions(actions);
  if (opts.json) {
    w(JSON.stringify({ suggestions: list }));
    return 0;
  }
  if (!list.length) {
    w('No groups to suggest.');
    return 0;
  }
  for (const suggestion of list) w(`${suggestion.id}  ${suggestion.summary}  (${suggestion.actions.join(', ')})`);
  return 0;
}

function applySuggestions(ctx: Context, actions: SlotAction[], ids: string[], dryRun?: boolean, quiet = false): number {
  const plan = planApply(actions, slotMenus(ctx), ctx.config.buttonOrder, ids);
  if (!plan.ok) return fail(plan.error);
  const menuValues: Record<string, unknown> = {};
  const actionValues: Record<string, { menu: string; featured: boolean }> = {};
  for (const suggestion of plan.suggestions) {
    const current = ctx.config.menus?.[suggestion.id] ?? {};
    menuValues[suggestion.id] = {
      ...current,
      label: suggestion.label,
      icon: suggestion.icon,
      items: suggestion.actions,
      ...(suggestion.promoteSingle ? { promoteSingle: true } : {}),
    };
    for (const id of suggestion.actions) actionValues[id] = { menu: suggestion.id, featured: true };
  }
  const root = ctx.repo!.root;
  const menus = setRepoConfigSection(root, 'menus', menuValues, { dryRun });
  if (!menus.ok) return fail(menus.error);
  const wrote = writeLayout(ctx, { buttonOrder: plan.buttonOrder, actions: actionValues }, dryRun);
  if (wrote !== undefined) return wrote;
  if (!quiet) {
    const c = err();
    process.stderr.write(`${dryRun ? 'would group' : 'grouped'} ${plan.suggestions.map((s) => c.bold(s.id)).join(', ')}\n`);
  }
  return 0;
}

/** Run buttons: `dev` and the custom commands that start an app. */
const RUN_ACTION = /^(dev|start|run|serve|front-?end|back-?end)$/i;
/** Docs buttons: the docs site and a UI showcase. */
const DOC_ACTION = /^(docs?|showcase|ui-showcase|storybook|gallery)$/i;

/**
 * First-time buttons for a repo that had no `pulpfixer.json`: feature detected run and docs actions,
 * and group git (commit and push), apps and docs when those suggestions apply. Called from `pf repo`.
 */
export function setupDefaultActions(ctx: Context, dryRun: boolean, done: string[]): number {
  if (!ctx.repo) return 0;
  const listed = listActions(ctx);
  const feature = listed.filter((a) => RUN_ACTION.test(a.id) || DOC_ACTION.test(a.id)).map((a) => a.id);
  if (feature.length) {
    const values: Record<string, unknown> = {};
    for (const id of feature) values[id] = { ...(ctx.config.actions?.[id] ?? {}), featured: true };
    const wrote = setRepoConfigSection(ctx.repo.root, 'actions', values, { dryRun });
    if (!wrote.ok) return fail(wrote.error);
    done.push(`actions: ${dryRun ? 'would feature' : 'featured'} ${feature.join(', ')}`);
  }
  const next = dryRun ? ctx : buildContext(ctx.cwd);
  const slots = listActions(next).map(toSlot);
  const groups = suggestions(slots).map((s) => s.id).filter((id) => id === 'git' || id === 'apps' || id === 'docs');
  if (groups.length) {
    const code = applySuggestions(next, slots, groups, dryRun, true);
    if (code !== 0) return code;
    done.push(`actions: ${dryRun ? 'would group' : 'grouped'} ${groups.join(', ')}`);
  }
  if (!feature.length && !groups.length) done.push('actions: none to feature yet');
  return 0;
}

export const actionsCommand: Command = {
  name: 'actions',
  summary: 'List the repo actions editors show as buttons, and choose which are featured',
  group: 'Tools',
  usage:
    'pf actions [--all] [--json] | pf actions feature|unfeature <id...> [--icon <codicon>] [--menu <name>] [--dry-run] | pf actions edit <id> [--label <text> | --reset-label] [--icon <codicon> | --reset-icon] [--dry-run] | pf actions move <id> (--up | --down | --menu <name> | [--menu <name>] (--before <id> | --last) [--feature]) [--dry-run] | pf actions menu <name> [--icon <codicon> | --reset-icon] [--label <text> | --reset-label] [--promote-single | --no-promote-single] [--dry-run] | pf actions menu remove <name> [--release] [--dry-run] | pf actions suggest [--json] | pf actions suggest apply <id...> [--dry-run]',
  async run(ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const all = takeFlag(rest, '--all', '-a');
    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const up = takeFlag(rest, '--up');
    const down = takeFlag(rest, '--down');
    const promote = takeFlag(rest, '--promote-single');
    const noPromote = takeFlag(rest, '--no-promote-single');
    const last = takeFlag(rest, '--last');
    const feature = takeFlag(rest, '--feature');
    const resetLabel = takeFlag(rest, '--reset-label');
    const resetIcon = takeFlag(rest, '--reset-icon');
    const icon = takeOption(rest, '--icon');
    const menu = takeOption(rest, '--menu');
    const label = takeOption(rest, '--label');
    const before = takeOption(rest, '--before');
    const [sub, ...ids] = rest;
    if (promote && noPromote) return fail('pass either --promote-single or --no-promote-single.');
    if ((up || down || menu !== undefined) && sub !== 'move' && sub !== 'feature' && sub !== 'unfeature') return fail(`unknown argument. Usage: ${actionsCommand.usage}`);
    if ((up || down) && sub !== 'move') return fail('--up and --down are for pf actions move <id>.');
    if ((promote || noPromote) && sub !== 'menu') return fail('--promote-single is for pf actions menu <name>.');
    if ((last || feature || before !== undefined) && sub !== 'move') return fail('--before, --last and --feature are for pf actions move <id>.');
    if ((resetLabel || resetIcon) && sub !== 'edit' && sub !== 'menu') return fail('--reset-label and --reset-icon are for pf actions edit <id> and pf actions menu <name>.');
    if ((resetLabel && label !== undefined) || (resetIcon && icon !== undefined)) return fail('set it or reset it, not both.');
    if (sub === 'edit') {
      const [id, ...more] = ids;
      if (!id || more.length) return fail('usage: pf actions edit <id> [--label <text> | --reset-label] [--icon <codicon> | --reset-icon]');
      return editAction(ctx, id, { label, icon, resetLabel, resetIcon, dryRun });
    }
    if (sub === 'feature' || sub === 'unfeature') return setFeatured(ctx, ids, sub === 'feature', { icon, menu, dryRun });
    if (sub === 'move') return runMove(ctx, ids, { up, down, menu, before, last, feature, dryRun });
    if (sub === 'menu') return runMenu(ctx, ids, { icon, label, resetLabel, resetIcon, ...(promote ? { promoteSingle: true } : {}), ...(noPromote ? { promoteSingle: false } : {}), dryRun });
    if (sub === 'suggest') return runSuggest(ctx, ids, { json, dryRun });
    if (sub) return fail(`unknown argument "${sub}". Usage: ${actionsCommand.usage}`);
    if (json) {
      w(JSON.stringify(actionsDocument(ctx, all)));
      return 0;
    }
    return printTable(ctx, all);
  },
};
