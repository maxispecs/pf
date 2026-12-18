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

/** One step of a saga, as the catalog shows it. `writes` is null when it depends on the parameters. */
export interface CatalogSagaStep {
  id: string;
  label: string;
  kind: 'pipe' | 'query' | 'pf' | 'shell';
  writes: boolean | null;
}

export interface CatalogSagaStage {
  id: string;
  label: string;
  /** Steps that run at once. */
  limit: number;
  steps: CatalogSagaStep[];
}

/** A saga: stages in order, each with steps. Run with `pf <pkg> <name> [--from <stage>] [--only <stage>]`. */
export interface CatalogSaga {
  name: string;
  summary: string;
  usage: string;
  params: CatalogParam[];
  writes: boolean | null;
  stages: CatalogSagaStage[];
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
  /** The sagas of the package (additive: an older reader ignores it). */
  sagas?: CatalogSaga[];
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

export function catalogDocument(kind: Catalog['kind'], name: string, summary: string, items: CatalogItem[], sagas: CatalogSaga[] = []): Catalog {
  return { schema: CATALOG_SCHEMA, name, summary, kind, [kind]: items, ...(sagas.length ? { sagas } : {}) };
}

const KINDS = ['pipe', 'query', 'pf', 'shell'];

/** The sagas of a catalog document, checked lightly (it comes from a subprocess of this machine); a malformed one is dropped. */
function readSagas(list: unknown, pkg: string): CatalogSaga[] {
  if (!Array.isArray(list)) return [];
  const out: CatalogSaga[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const g = raw as Record<string, unknown>;
    if (typeof g.name !== 'string' || !Array.isArray(g.stages)) continue;
    const stages: CatalogSagaStage[] = [];
    for (const st of g.stages) {
      if (!st || typeof st !== 'object') continue;
      const x = st as Record<string, unknown>;
      if (typeof x.id !== 'string' || !Array.isArray(x.steps)) continue;
      const steps: CatalogSagaStep[] = [];
      for (const sp of x.steps) {
        if (!sp || typeof sp !== 'object') continue;
        const y = sp as Record<string, unknown>;
        if (typeof y.id !== 'string' || typeof y.kind !== 'string' || !KINDS.includes(y.kind)) continue;
        steps.push({ id: y.id, label: typeof y.label === 'string' ? y.label : y.id, kind: y.kind as CatalogSagaStep['kind'], writes: typeof y.writes === 'boolean' ? y.writes : null });
      }
      stages.push({ id: x.id, label: typeof x.label === 'string' ? x.label : x.id, limit: typeof x.limit === 'number' && x.limit >= 1 ? x.limit : 1, steps });
    }
    out.push({
      name: g.name,
      summary: typeof g.summary === 'string' ? g.summary : '',
      usage: typeof g.usage === 'string' ? g.usage : `pf ${pkg} ${g.name}`,
      params: Array.isArray(g.params) ? (g.params as CatalogParam[]).filter((p) => p && typeof p.name === 'string' && typeof p.flag === 'string') : [],
      writes: typeof g.writes === 'boolean' ? g.writes : null,
      stages,
    });
  }
  return out;
}

/** The items of a catalog read from JSON, or null when it is not one. Light checks: it comes from a subprocess of this machine. */
export function readCatalog(text: string): { name: string; summary: string; kind: Catalog['kind']; items: CatalogItem[]; sagas: CatalogSaga[] } | null {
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
  return { name: d.name, summary: typeof d.summary === 'string' ? d.summary : '', kind: d.kind, items, sagas: readSagas(d.sagas, d.name) };
}
