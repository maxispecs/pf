import type { CatalogItem, CatalogParam, CatalogSaga } from '@pulpfixer/kit/run-catalog';

/**
 * The `pf io` browser, pure part: what there is to run (`BrowseItem`), how it is grouped and filtered, and the
 * `pf` command line a run turns into. No terminal and no process in this file, so all of it is unit-tested.
 * `load.ts` gathers the data (through `pf` subprocesses, so plugin-io never imports core) and `screen.ts` draws it.
 */

export type GroupId = 'here' | 'scratch-repo' | 'scratch-global' | 'repos' | 'imported';

export const GROUPS: readonly { id: GroupId; label: string }[] = [
  { id: 'here', label: 'This repo' },
  { id: 'scratch-repo', label: 'Scratch (this repo)' },
  { id: 'scratch-global', label: 'Scratch (global)' },
  { id: 'repos', label: 'Scratch repos' },
  { id: 'imported', label: 'Imported' },
];

export type ItemKind = 'pipe' | 'query' | 'script' | 'bundle' | 'command' | 'toolset' | 'saga' | 'stage';

/** Kinds that hold other rows: Enter (or Right) opens them, Left closes them. A toolset is only a menu. */
export const isBranch = (k: ItemKind): boolean => k === 'toolset' || k === 'saga';

/** Flags the browser can set for an item. Only what the item's command accepts is offered. */
export type Capability = 'dry' | 'yes' | 'plain' | 'batch';

export interface BrowseItem {
  /** Unique and stable: the group, the folder and the command line. */
  id: string;
  group: GroupId;
  kind: ItemKind;
  /** What the row shows: `billing copy`, `cleanup`. */
  title: string;
  summary: string;
  /** The `pf` arguments that run it: `['billing', 'copy']`. */
  argv: string[];
  /** Where it runs; null is the folder `pf io` was started in. */
  cwd: string | null;
  /** Folder for Open in editor / Reveal, and the file to open first. */
  dir: string | null;
  file: string | null;
  /** Changes data. Null when that is not known up front. */
  writes: boolean | null;
  params: CatalogParam[];
  can: Capability[];
  /** Why it cannot run (a package that does not load, a checkout that is not trusted); the row is dimmed. */
  broken: string | null;
  /** A short label of where it lives: the repo, the package. */
  source: string;
  /** The `id` of the item this one sits under (a toolset, a saga), else null. */
  parent: string | null;
  /** How many parents it has: the row is indented by it. */
  depth: number;
  /** The `id` of the item whose typed parameter values this one uses (a stage uses its saga's). */
  valuesFrom?: string;
}

// ---- what the loader hands over (shapes of `pf sdk library --json` and `pf <pkg> list --json`) ----

export interface LibraryScratchDoc {
  name: string;
  scope: 'repo' | 'global';
  kind: string;
  summary: string;
  dir: string;
  entry: string | null;
  /** Names from the top (`['etl', 'fetch']`); absent in an older pf (additive). */
  path?: string[];
  /** The tools of a toolset (additive; a scratch with none is a leaf). */
  children?: LibraryScratchDoc[];
}

export interface LibraryImportedDoc {
  name: string;
  package: string;
  version: string;
  kind: string;
  dir: string;
  loaded: boolean;
  error: string | null;
}

export interface LibraryRepoDoc {
  name: string;
  dir: string;
  current: boolean;
  kind: 'commands' | 'pipes' | 'queries';
  package: string | null;
  commands: CommandDoc[];
}

/** A custom command of a `pulpfixer.json`; one with a `toolset` is a tool inside that toolset (its words). */
export interface CommandDoc {
  name: string;
  summary: string;
  argv?: string[];
  toolset?: string;
}

export interface LibraryDoc {
  scratches: LibraryScratchDoc[];
  imported: LibraryImportedDoc[];
  repos: LibraryRepoDoc[];
}

/** A package's catalog, or the reason it could not be read. */
export type CatalogResult = { ok: true; kind: 'pipes' | 'queries'; items: CatalogItem[]; sagas?: CatalogSaga[] } | { ok: false; error: string };

export const catalogKey = (cwd: string | null, command: string): string => `${cwd ?? ''}\0${command}`;

export interface BrowseSources {
  /** The pipe / query checkout (or other repo) `pf io` runs in. */
  here: {
    root: string;
    /** The pf command of the checkout when it is a pipe or query package. */
    pkg: string | null;
    /** Custom commands of its `pulpfixer.json`, tools of toolsets included. */
    commands: CommandDoc[];
  } | null;
  library: LibraryDoc | null;
  catalogs: ReadonlyMap<string, CatalogResult>;
}

const CAN: Record<'pipe' | 'query-writes' | 'query-reads' | 'script', Capability[]> = {
  pipe: ['dry', 'yes', 'plain', 'batch'],
  'query-writes': ['dry', 'yes', 'plain'],
  'query-reads': ['plain'],
  script: ['dry', 'plain'],
};

function catalogItems(group: GroupId, command: string, cwd: string | null, dir: string | null, source: string, res: CatalogResult | undefined): BrowseItem[] {
  if (!res) return [];
  if (!res.ok) {
    return [
      {
        id: `${group}:${dir ?? ''}:${command}`,
        group,
        kind: 'bundle',
        title: command,
        summary: res.error,
        argv: [command],
        cwd,
        dir,
        file: null,
        writes: null,
        params: [],
        can: [],
        broken: res.error,
        source,
        parent: null,
        depth: 0,
      },
    ];
  }
  const pipe = res.kind === 'pipes';
  const plain = res.items.map((i) => {
    return {
      id: `${group}:${dir ?? ''}:${command}:${i.name}`,
      group,
      kind: pipe ? 'pipe' : 'query',
      title: `${command} ${i.name}`,
      summary: i.summary,
      argv: [command, i.name],
      cwd,
      dir,
      file: null,
      writes: i.writes,
      params: i.params,
      can: pipe ? CAN.pipe : i.writes ? CAN['query-writes'] : CAN['query-reads'],
      broken: null,
      source,
      parent: null,
      depth: 0,
    } satisfies BrowseItem;
  });
  return [...plain, ...(res.sagas ?? []).flatMap((g) => sagaItems(group, command, cwd, dir, source, g))];
}

const SAGA_CAN: Capability[] = ['dry', 'yes', 'plain'];

/** A saga row (runs the whole saga, opens to its stages) and one row per stage (runs the saga from that stage). */
function sagaItems(group: GroupId, command: string, cwd: string | null, dir: string | null, source: string, g: CatalogSaga): BrowseItem[] {
  const id = `${group}:${dir ?? ''}:${command}:${g.name}`;
  const can: Capability[] = g.usage.includes('--batch-size') ? [...SAGA_CAN, 'batch'] : SAGA_CAN;
  const head: BrowseItem = {
    id,
    group,
    kind: 'saga',
    title: `${command} ${g.name}`,
    summary: `${g.summary} (${g.stages.map((st) => st.id).join(' > ')})`,
    argv: [command, g.name],
    cwd,
    dir,
    file: null,
    writes: g.writes,
    params: g.params,
    can,
    broken: null,
    source,
    parent: null,
    depth: 0,
  };
  const stages = g.stages.map(
    (st, n): BrowseItem => ({
      id: `${id}/${st.id}`,
      group,
      kind: 'stage',
      title: `${n + 1}. ${st.label}`,
      summary: `from here on: ${st.steps.map((sp) => sp.label).join(', ')}`,
      argv: [command, g.name, '--from', st.id],
      cwd,
      dir,
      file: null,
      writes: st.steps.some((sp) => sp.writes === true) ? true : st.steps.some((sp) => sp.writes === null) ? null : false,
      params: g.params,
      can,
      broken: null,
      source,
      parent: id,
      depth: 1,
      valuesFrom: id,
    }),
  );
  return [head, ...stages];
}

const prefixed = (name: string): string => name.replace(/^(pipe|query)-/, '');

/** Every item to show, in group order (and by name inside a group). */
export function buildItems(src: BrowseSources): BrowseItem[] {
  const items: BrowseItem[] = [];
  const { here, library, catalogs } = src;

  if (here) {
    if (here.pkg) items.push(...catalogItems('here', here.pkg, here.root, here.root, here.pkg, catalogs.get(catalogKey(here.root, here.pkg))));
    items.push(...commandItems('here', here.commands, here.root, here.root, 'repo'));
  }

  for (const s of library?.scratches ?? []) {
    items.push(...scratchItems(s, catalogs, 0));
  }

  for (const r of library?.repos ?? []) {
    if (r.current) continue; // it is "This repo"
    if (r.package) items.push(...catalogItems('repos', r.package, r.dir, r.dir, r.name, catalogs.get(catalogKey(r.dir, r.package))));
    items.push(...commandItems('repos', r.commands, r.dir, r.dir, r.name));
  }

  for (const p of library?.imported ?? []) {
    if (p.kind !== 'pipes' && p.kind !== 'queries') continue;
    const command = prefixed(p.name);
    if (!p.loaded) {
      items.push({
        id: `imported:${p.package}`,
        group: 'imported',
        kind: 'bundle',
        title: command,
        summary: p.error ?? 'does not load',
        argv: [command],
        cwd: null,
        dir: p.dir,
        file: null,
        writes: null,
        params: [],
        can: [],
        broken: p.error ?? 'does not load',
        source: `${p.package}@${p.version}`,
        parent: null,
        depth: 0,
      });
      continue;
    }
    items.push(...catalogItems('imported', command, null, p.dir, `${p.package}@${p.version}`, catalogs.get(catalogKey(null, command))));
  }

  const order = new Map(GROUPS.map((g, n) => [g.id, n]));
  return items
    .map((it, n) => ({ it, n }))
    .sort((a, b) => (order.get(a.it.group)! - order.get(b.it.group)!) || a.n - b.n)
    .map((x) => x.it);
}

/** A scratch action as rows: a script or bundle is one row, a toolset is a row followed by its tools. */
function scratchItems(s: LibraryScratchDoc, catalogs: BrowseSources['catalogs'], depth: number): BrowseItem[] {
  const group: GroupId = s.scope === 'repo' ? 'scratch-repo' : 'scratch-global';
  const argv = s.path?.length ? s.path : [s.name];
  const source = s.scope === 'repo' ? 'repo' : 'global';
  const base = { group, cwd: null, dir: s.dir, file: s.entry, writes: null, params: [] as CatalogParam[], broken: null, source, parent: null, depth };
  if (s.kind === 'toolset' || s.children?.length) {
    const kids = (s.children ?? []).flatMap((c) => scratchItems(c, catalogs, depth + 1));
    const head: BrowseItem = {
      ...base,
      id: `${group}:${s.dir}`,
      kind: 'toolset',
      title: s.name,
      summary: s.summary || `${kids.filter((k) => k.depth === depth + 1).length} tools`,
      argv,
      can: [],
    };
    for (const k of kids) if (k.depth === depth + 1) k.parent = head.id;
    return [head, ...kids];
  }
  if (s.kind === 'script') {
    return [{ ...base, id: `${group}:${s.dir}`, kind: 'script', title: s.name, summary: s.summary, argv, can: CAN.script }];
  }
  // a bundle of pipes or queries: its items when its list can be read, else the bundle as one row
  const res = depth === 0 ? catalogs.get(catalogKey(null, s.name)) : undefined;
  if (res?.ok) {
    return catalogItems(group, s.name, null, s.dir, s.name, res).map((i) => ({ ...i, file: s.entry }));
  }
  return [
    {
      ...base,
      id: `${group}:${s.dir}`,
      kind: 'bundle',
      title: s.name,
      // Not listed yet (a bundle runs only once its folder is trusted): running it asks, then shows its own menu.
      summary: res && !res.ok ? `${s.summary} (run it once to trust it; then its pipes are listed here)` : s.summary,
      argv,
      can: [],
    },
  ];
}

/** Custom commands as rows: plain ones, then each toolset with its tools (and its toolsets inside it). */
function commandItems(group: GroupId, commands: readonly CommandDoc[], cwd: string, dir: string, source: string): BrowseItem[] {
  const leaf = (c: CommandDoc, parent: BrowseItem | null, depth: number): BrowseItem => ({
    id: `${group}:${dir}:${(c.argv ?? [c.name]).join(' ')}`,
    group,
    kind: 'command',
    title: parent ? (c.argv ?? c.name.split(' ')).at(-1)! : c.name,
    summary: c.summary,
    argv: c.argv ?? [c.name],
    cwd,
    dir,
    file: null,
    writes: null,
    params: [],
    can: [],
    broken: null,
    source,
    parent: parent?.id ?? null,
    depth,
  });
  interface Node {
    head: BrowseItem;
    leaves: CommandDoc[];
    sets: Node[];
  }
  const roots: Node[] = [];
  const byPath = new Map<string, Node>();
  const node = (words: string[]): Node => {
    const key = words.join(' ');
    const have = byPath.get(key);
    if (have) return have;
    const up = words.length > 1 ? node(words.slice(0, -1)) : null;
    const made: Node = {
      head: {
        id: `${group}:${dir}:${key}`,
        group,
        kind: 'toolset',
        title: words.at(-1)!,
        summary: '',
        argv: words,
        cwd,
        dir,
        file: null,
        writes: null,
        params: [],
        can: [],
        broken: null,
        source,
        parent: up?.head.id ?? null,
        depth: words.length - 1,
      },
      leaves: [],
      sets: [],
    };
    byPath.set(key, made);
    (up ? up.sets : roots).push(made);
    return made;
  };
  const plain: BrowseItem[] = [];
  for (const c of commands) {
    if (c.toolset) node(c.toolset.split(' ')).leaves.push(c);
    else plain.push(leaf(c, null, 0));
  }
  const out: BrowseItem[] = [...plain];
  const emit = (n: Node): void => {
    const count = n.leaves.length + n.sets.length;
    n.head.summary = `${count} tool${count === 1 ? '' : 's'}`;
    out.push(n.head);
    for (const c of n.leaves) out.push(leaf(c, n.head, n.head.depth + 1));
    for (const k of n.sets) emit(k);
  };
  for (const r of roots) emit(r);
  return out;
}

// ---- filtering and rows ----

const norm = (s: string): string => s.toLowerCase();

/**
 * Items matching every word of the query, in the title, summary, source, group name or command words. A match
 * keeps the rows it sits under (a tool shows with its toolset), and a toolset or saga that matches keeps all of
 * its own rows, so `etl` finds the set and what is in it.
 */
export function filterItems(items: readonly BrowseItem[], query: string): BrowseItem[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  const label = new Map(GROUPS.map((g) => [g.id, g.label]));
  const hit = new Set<string>();
  for (const it of items) {
    const hay = norm(`${it.title} ${it.summary} ${it.source} ${label.get(it.group) ?? ''} ${it.kind} ${it.argv.join(' ')}`);
    if (words.every((w) => hay.includes(w))) hit.add(it.id);
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  const keep = new Set<string>();
  const ancestors = (it: BrowseItem): void => {
    for (let p = it.parent ? byId.get(it.parent) : undefined; p && !keep.has(p.id); p = p.parent ? byId.get(p.parent) : undefined) keep.add(p.id);
  };
  for (const id of hit) {
    keep.add(id);
    ancestors(byId.get(id)!);
  }
  // the rows under a matching branch come along
  for (const it of items) {
    for (let p = it.parent ? byId.get(it.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) {
      if (hit.has(p.id)) {
        keep.add(it.id);
        break;
      }
    }
  }
  return items.filter((i) => keep.has(i.id));
}

/** True when `it` has at least one row under it. */
export const hasChildren = (items: readonly BrowseItem[], it: BrowseItem): boolean => items.some((x) => x.parent === it.id);

/** The rows left once closed branches hide what is under them. */
export function openRows(items: readonly BrowseItem[], open: ReadonlySet<string>): BrowseItem[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  return items.filter((it) => {
    for (let p = it.parent ? byId.get(it.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) if (!open.has(p.id)) return false;
    return true;
  });
}

export type Row = { type: 'header'; label: string; count: number } | { type: 'item'; index: number };

/** The list as rows: a header per non-empty group, then its items. `index` is the position in `items`. */
export function buildRows(items: readonly BrowseItem[]): Row[] {
  const rows: Row[] = [];
  let last: GroupId | null = null;
  items.forEach((it, index) => {
    if (it.group !== last) {
      last = it.group;
      rows.push({ type: 'header', label: GROUPS.find((g) => g.id === it.group)!.label, count: items.filter((x) => x.group === it.group).length });
    }
    rows.push({ type: 'item', index });
  });
  return rows;
}

// ---- options and the command line ----

export interface RunOptions {
  dry: boolean;
  yes: boolean;
  plain: boolean;
  /** Rows per batch; empty is the pipe's default. */
  batch: string;
}

export const defaultOptions = (): RunOptions => ({ dry: false, yes: false, plain: false, batch: '' });

export type ParamValues = Readonly<Record<string, string>>;

export const supports = (item: BrowseItem | undefined, cap: Capability): boolean => item !== undefined && item.broken === null && item.can.includes(cap);

/** A batch size the pipe accepts: a whole number of at least 1. */
export const validBatch = (s: string): boolean => /^[1-9]\d{0,8}$/.test(s);

/** The `pf` arguments for a run: the item, then its parameters, then the toggles it supports. */
export function buildArgv(item: BrowseItem, opts: RunOptions, values: ParamValues = {}, dryOverride?: boolean): string[] {
  const argv = [...item.argv];
  for (const p of item.params) {
    const v = values[p.name];
    if (v === undefined || v === '') continue;
    if (p.type === 'boolean') {
      if (v === 'true' || v === 'yes' || v === '1') argv.push(p.flag);
      continue;
    }
    argv.push(p.flag, v);
  }
  if ((dryOverride ?? opts.dry) && supports(item, 'dry')) argv.push('--dry-run');
  if (opts.yes && supports(item, 'yes') && !((dryOverride ?? opts.dry) && supports(item, 'dry'))) argv.push('--yes');
  if (opts.plain && supports(item, 'plain')) argv.push('--plain');
  if (opts.batch && supports(item, 'batch') && validBatch(opts.batch)) argv.push('--batch-size', opts.batch);
  return argv;
}

/** Required parameters that have no value yet (pf asks for them itself in a terminal; the screen only warns). */
export const missingParams = (item: BrowseItem, values: ParamValues): CatalogParam[] =>
  item.params.filter((p) => p.required && p.type !== 'boolean' && !(values[p.name] ?? '') && p.default === null);

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One word as a shell would need it: quoted when it holds anything but plain characters. */
export const shellWord = (w: string): string => (SAFE_WORD.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** The command line to show or copy: `pf billing copy --dry-run`, with `cd <folder> &&` when it runs elsewhere. */
export function commandLine(argv: readonly string[], cwd: string | null, here: string | null = null): string {
  const line = ['pf', ...argv].map(shellWord).join(' ');
  return cwd && cwd !== here ? `cd ${shellWord(cwd)} && ${line}` : line;
}

// ---- screen state ----

export interface BrowserState {
  /** Everything there is; `view()` is what the filter leaves. */
  items: readonly BrowseItem[];
  query: string;
  /** Index into the filtered items. */
  sel: number;
  /** First visible row of the list. */
  scroll: number;
  opts: RunOptions;
  values: Record<string, Record<string, string>>;
  /** Editing the batch size in the toggles row. */
  editingBatch: boolean;
  status: string | null;
  /** Ids of the toolsets and sagas that are open. A filter shows every match, open or not. */
  open: Set<string>;
}

export function newState(items: readonly BrowseItem[], opts: Partial<RunOptions> = {}, selectId?: string): BrowserState {
  const s: BrowserState = { items, query: '', sel: 0, scroll: 0, opts: { ...defaultOptions(), ...opts }, values: {}, editingBatch: false, status: null, open: new Set() };
  const target = selectId ? items.find((i) => i.id === selectId) : undefined;
  if (target) {
    // open what the remembered row sits in, so it is on screen
    const byId = new Map(items.map((i) => [i.id, i]));
    for (let p = target.parent ? byId.get(target.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) s.open.add(p.id);
    const at = view(s).items.findIndex((i) => i.id === target.id);
    if (at >= 0) s.sel = at;
  }
  return s;
}

export const view = (s: BrowserState): ViewData => {
  const found = filterItems(s.items, s.query);
  const items = s.query.trim() ? found : openRows(found, s.open);
  return { items, rows: buildRows(items) };
};

export interface ViewData {
  items: BrowseItem[];
  rows: Row[];
}

export const selected = (s: BrowserState, v: ViewData = view(s)): BrowseItem | undefined => v.items[s.sel];

/** Keep the selection in range and the selected row inside the list window of `height` rows. */
export function settle(s: BrowserState, height: number, v: ViewData = view(s)): void {
  s.sel = Math.max(0, Math.min(v.items.length - 1, s.sel));
  if (!v.items.length) {
    s.sel = 0;
    s.scroll = 0;
    return;
  }
  const at = v.rows.findIndex((r) => r.type === 'item' && r.index === s.sel);
  // show the group header above the first item of a group
  const top = at > 0 && v.rows[at - 1]!.type === 'header' ? at - 1 : at;
  if (top < s.scroll) s.scroll = top;
  if (at >= s.scroll + height) s.scroll = at - height + 1;
  s.scroll = Math.max(0, Math.min(Math.max(0, v.rows.length - height), s.scroll));
}

/** Open or close a toolset or saga, keeping the selection on the same row (or on its parent when that row is gone). */
export function setOpen(s: BrowserState, id: string, open: boolean): void {
  const keep = selected(s)?.id;
  if (open) s.open.add(id);
  else s.open.delete(id);
  if (!keep) return;
  const v = view(s);
  let at = v.items.findIndex((i) => i.id === keep);
  if (at < 0) at = v.items.findIndex((i) => i.id === id);
  s.sel = Math.max(0, at);
}

/** Change the filter text; the selection goes back to the first match. */
export function setQuery(s: BrowserState, query: string): void {
  s.query = query;
  s.sel = 0;
  s.scroll = 0;
}

/** The values typed for an item's parameters. */
export const valuesOf = (s: BrowserState, id: string): ParamValues => s.values[id] ?? {};

/** The key an item's typed values are stored under: a stage shares its saga's. */
export const valuesKey = (item: Pick<BrowseItem, 'id' | 'valuesFrom'>): string => item.valuesFrom ?? item.id;

export function setValue(s: BrowserState, id: string, name: string, value: string): void {
  s.values[id] = { ...(s.values[id] ?? {}), [name]: value };
}

// ---- the choice to remember ----

export const historyKey = (cwd: string): string => `io-browse:${cwd}`;
