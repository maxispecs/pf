import type { CatalogItem, CatalogParam } from '@pulpfixer/kit/run-catalog';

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

export type ItemKind = 'pipe' | 'query' | 'script' | 'bundle' | 'command';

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
}

// ---- what the loader hands over (shapes of `pf sdk library --json` and `pf <pkg> list --json`) ----

export interface LibraryScratchDoc {
  name: string;
  scope: 'repo' | 'global';
  kind: string;
  summary: string;
  dir: string;
  entry: string | null;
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
  commands: { name: string; summary: string }[];
}

export interface LibraryDoc {
  scratches: LibraryScratchDoc[];
  imported: LibraryImportedDoc[];
  repos: LibraryRepoDoc[];
}

/** A package's catalog, or the reason it could not be read. */
export type CatalogResult = { ok: true; kind: 'pipes' | 'queries'; items: CatalogItem[] } | { ok: false; error: string };

export const catalogKey = (cwd: string | null, command: string): string => `${cwd ?? ''}\0${command}`;

export interface BrowseSources {
  /** The pipe / query checkout (or other repo) `pf io` runs in. */
  here: {
    root: string;
    /** The pf command of the checkout when it is a pipe or query package. */
    pkg: string | null;
    /** Custom commands of its `pulpfixer.json`. */
    commands: { name: string; summary: string }[];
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
      },
    ];
  }
  return res.items.map((i) => {
    const pipe = res.kind === 'pipes';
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
    } satisfies BrowseItem;
  });
}

const prefixed = (name: string): string => name.replace(/^(pipe|query)-/, '');

/** Every item to show, in group order (and by name inside a group). */
export function buildItems(src: BrowseSources): BrowseItem[] {
  const items: BrowseItem[] = [];
  const { here, library, catalogs } = src;

  if (here) {
    if (here.pkg) items.push(...catalogItems('here', here.pkg, here.root, here.root, here.pkg, catalogs.get(catalogKey(here.root, here.pkg))));
    for (const c of here.commands) items.push(commandItem('here', c.name, c.summary, here.root, here.root));
  }

  for (const s of library?.scratches ?? []) {
    const group: GroupId = s.scope === 'repo' ? 'scratch-repo' : 'scratch-global';
    if (s.kind === 'script') {
      items.push({
        id: `${group}:${s.dir}`,
        group,
        kind: 'script',
        title: s.name,
        summary: s.summary,
        argv: [s.name],
        cwd: null,
        dir: s.dir,
        file: s.entry,
        writes: null,
        params: [],
        can: CAN.script,
        broken: null,
        source: s.scope === 'repo' ? 'repo' : 'global',
      });
      continue;
    }
    // a bundle of pipes or queries: its items when its list can be read, else the bundle as one row
    const res = catalogs.get(catalogKey(null, s.name));
    if (res?.ok) {
      for (const i of catalogItems(group, s.name, null, s.dir, s.name, res)) items.push({ ...i, file: s.entry });
    } else {
      items.push({
        id: `${group}:${s.dir}`,
        group,
        kind: 'bundle',
        title: s.name,
        // Not listed yet (a bundle runs only once its folder is trusted): running it asks, then shows its own menu.
        summary: res && !res.ok ? `${s.summary} (run it once to trust it; then its pipes are listed here)` : s.summary,
        argv: [s.name],
        cwd: null,
        dir: s.dir,
        file: s.entry,
        writes: null,
        params: [],
        can: [],
        broken: null,
        source: s.scope === 'repo' ? 'repo' : 'global',
      });
    }
  }

  for (const r of library?.repos ?? []) {
    if (r.current) continue; // it is "This repo"
    if (r.package) items.push(...catalogItems('repos', r.package, r.dir, r.dir, r.name, catalogs.get(catalogKey(r.dir, r.package))));
    for (const c of r.commands) items.push(commandItem('repos', c.name, c.summary, r.dir, r.dir, r.name));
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

function commandItem(group: GroupId, name: string, summary: string, cwd: string, dir: string, source = 'repo'): BrowseItem {
  return {
    id: `${group}:${dir}:${name}`,
    group,
    kind: 'command',
    title: name,
    summary,
    argv: [name],
    cwd,
    dir,
    file: null,
    writes: null,
    params: [],
    can: [],
    broken: null,
    source,
  };
}

// ---- filtering and rows ----

const norm = (s: string): string => s.toLowerCase();

/** Items matching every word of the query, in the title, summary, source or group name. */
export function filterItems(items: readonly BrowseItem[], query: string): BrowseItem[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  const label = new Map(GROUPS.map((g) => [g.id, g.label]));
  return items.filter((it) => {
    const hay = norm(`${it.title} ${it.summary} ${it.source} ${label.get(it.group) ?? ''} ${it.kind}`);
    return words.every((w) => hay.includes(w));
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
}

export function newState(items: readonly BrowseItem[], opts: Partial<RunOptions> = {}, selectId?: string): BrowserState {
  const s: BrowserState = { items, query: '', sel: 0, scroll: 0, opts: { ...defaultOptions(), ...opts }, values: {}, editingBatch: false, status: null };
  const at = selectId ? s.items.findIndex((i) => i.id === selectId) : -1;
  if (at >= 0) s.sel = at;
  return s;
}

export const view = (s: BrowserState): ViewData => {
  const items = filterItems(s.items, s.query);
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

/** Change the filter text; the selection goes back to the first match. */
export function setQuery(s: BrowserState, query: string): void {
  s.query = query;
  s.sel = 0;
  s.scroll = 0;
}

/** The values typed for an item's parameters. */
export const valuesOf = (s: BrowserState, id: string): ParamValues => s.values[id] ?? {};

export function setValue(s: BrowserState, id: string, name: string, value: string): void {
  s.values[id] = { ...(s.values[id] ?? {}), [name]: value };
}

// ---- the choice to remember ----

export const historyKey = (cwd: string): string => `io-browse:${cwd}`;
