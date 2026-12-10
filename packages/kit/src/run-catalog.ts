import { flagName, type ParamDef } from './params.js';

/**
 * What `pf <package> list --json` says about the pipes or queries a package holds. The `pf io` browser
 * reads it (through a `pf` subprocess) to show each item's summary, flags and whether it changes data,
 * without importing the package. Shared by `definePipes` (plugin-io) and `defineQueries` (plugin-db).
 */
export const CATALOG_SCHEMA = 1;

export interface CatalogParam {
  name: string;
  flag: string;
  type: 'string' | 'number' | 'boolean';
  required: boolean;
  help: string | null;
  default: string | number | boolean | null;
  choices: string[] | null;
}

export interface CatalogItem {
  name: string;
  summary: string;
  /** The command line with its flags, as the plain list shows it. */
  usage: string;
  params: CatalogParam[];
  /** The item changes data. Null when it depends on the parameters (a pipe whose outputs are computed). */
  writes: boolean | null;
  /** Names of the declared inputs and outputs of a pipe whose ends do not depend on the parameters. */
  inputs?: string[] | null;
  outputs?: string[] | null;
}

export interface Catalog {
  schema: number;
  /** The command: `pf <name> ...`. */
  name: string;
  summary: string;
  kind: 'pipes' | 'queries';
  /** The items sit under `pipes` or `queries`, by kind. */
  pipes?: CatalogItem[];
  queries?: CatalogItem[];
}

export function catalogParams(defs: Record<string, ParamDef> | undefined): CatalogParam[] {
  return Object.entries(defs ?? {}).map(([name, d]) => ({
    name,
    flag: flagName(name),
    type: d.type ?? 'string',
    required: d.required === true,
    help: d.help ?? null,
    default: d.default ?? null,
    choices: d.choices ? [...d.choices] : null,
  }));
}

export function catalogDocument(kind: Catalog['kind'], name: string, summary: string, items: CatalogItem[]): Catalog {
  return { schema: CATALOG_SCHEMA, name, summary, kind, [kind]: items };
}

/** The items of a catalog read from JSON, or null when it is not one. Light checks: it comes from a subprocess of this machine. */
export function readCatalog(text: string): { name: string; summary: string; kind: Catalog['kind']; items: CatalogItem[] } | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object') return null;
  const d = doc as Record<string, unknown>;
  if (d.schema !== CATALOG_SCHEMA || typeof d.name !== 'string' || (d.kind !== 'pipes' && d.kind !== 'queries')) return null;
  const list = d[d.kind];
  if (!Array.isArray(list)) return null;
  const items: CatalogItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const i = raw as Record<string, unknown>;
    if (typeof i.name !== 'string' || typeof i.summary !== 'string') continue;
    items.push({
      name: i.name,
      summary: i.summary,
      usage: typeof i.usage === 'string' ? i.usage : `pf ${d.name} ${i.name}`,
      params: Array.isArray(i.params) ? (i.params as CatalogParam[]).filter((p) => p && typeof p.name === 'string' && typeof p.flag === 'string') : [],
      writes: typeof i.writes === 'boolean' ? i.writes : null,
    });
  }
  return { name: d.name, summary: typeof d.summary === 'string' ? d.summary : '', kind: d.kind, items };
}
