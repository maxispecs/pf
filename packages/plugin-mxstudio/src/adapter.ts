import { ioRef, type IoAdapter, type IoContext, type IoRef, type Row } from '@pulpfixer/kit/io';
import { MxError } from './errors.js';
import { isReadResource, isWriteResource, READ_RESOURCES, readResource, saveCall, type ReadResource, type WriteResource } from './resources.js';
import { openProject } from './session.js';
import { getProject } from './store.js';

/** Read rows of one resource from a saved project (`pf mx add`). */
export interface MxSourceConfig {
  /** The local name from `pf mx add`. */
  project: string;
  resource: ReadResource;
  domainId?: string;
  /** An entity id or name. Limits `entity-field` and `entity-relation`. */
  entity?: string;
}

/** Write rows of one resource. They are held and sent on `close(true)`. */
export interface MxSinkConfig {
  project: string;
  resource: WriteResource;
}

export type MxConfig = MxSourceConfig | MxSinkConfig;

function optionalText(v: unknown, key: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') throw new MxError(`${key} must be text`);
  return v;
}

function check(config: unknown, role: 'source' | 'sink'): MxSourceConfig | MxSinkConfig {
  const c = config as Partial<MxSourceConfig> | null;
  if (!c || typeof c !== 'object') throw new MxError('the mx adapter needs a configuration object');
  if (typeof c.project !== 'string' || c.project === '') throw new MxError('the mx adapter needs a project name (see pf mx)');
  if (typeof c.resource !== 'string' || !isReadResource(c.resource)) {
    throw new MxError('the mx adapter needs a resource: entity, entity-field, entity-relation, domain or store');
  }
  if (role === 'sink' && !isWriteResource(c.resource)) {
    throw new MxError(`"${c.resource}" cannot be written`, 'domains and stores are read-only here; pf mx call can save them');
  }
  const domainId = optionalText(c.domainId, 'domainId');
  const entity = optionalText(c.entity, 'entity');
  return { project: c.project, resource: c.resource, ...(domainId ? { domainId } : {}), ...(entity ? { entity } : {}) };
}

const noun = (resource: string, n: number): string => `${n} ${resource} row${n === 1 ? '' : 's'}`;

/**
 * A saved MX Studio project as rows. A source reads one resource. A sink holds entity rows and posts them
 * on `close(true)` (`save_entity`, or `save_store_table` when the row has `storeId`). `close(false)` and a
 * dry run send nothing. The tools API has no transaction: a row that is rejected leaves the earlier rows
 * of that commit in place, and the studio page shows them after a reload.
 */
export const mxAdapter: IoAdapter<MxConfig> = {
  id: 'mx',
  label: 'MX Studio project (pf mx)',
  describe(config) {
    const c = config as Partial<MxSourceConfig> | null;
    const name = c && typeof c.project === 'string' ? c.project : '?';
    const resource = c && typeof c.resource === 'string' ? c.resource : '?';
    return `MX Studio project "${name}", ${resource}`;
  },
  async source(config, io) {
    const c = check(config, 'source') as MxSourceConfig;
    const { client } = await openProject(c.project, { signal: io.signal });
    const rows = await readResource(client, c.resource, { ...(c.domainId ? { domainId: c.domainId } : {}), ...(c.entity ? { entity: c.entity } : {}) }, io.signal);
    return {
      batches: () => batches(rows, io),
      close: () => Promise.resolve(),
      total: () => Promise.resolve(rows.length),
    };
  },
  async sink(config, io) {
    const c = check(config, 'sink') as MxSinkConfig;
    // A read token fails here, before any request. The posts happen in close(true).
    const saved = getProject(c.project);
    if (!saved) throw new MxError(`no MX Studio project named "${c.project}"`, 'pf mx add');
    if (!io.dryRun && saved.scope !== 'write') {
      throw new MxError(`project "${c.project}" has a read-only token`, 'create a write token under Project > Settings > Agents, then pf mx add the project again');
    }
    const held: Row[] = [];
    return {
      async write(batch) {
        held.push(...batch);
      },
      async close(ok) {
        if (!ok || io.dryRun) {
          if (io.dryRun) io.log(`would save ${noun(c.resource, held.length)} to "${c.project}"`);
          return;
        }
        const { client } = await openProject(c.project, { write: true, signal: io.signal });
        for (const row of held) {
          if (io.signal?.aborted) throw new MxError('the request was cancelled');
          const call = saveCall(c.resource, row);
          await client.call(call.tool, call.body, io.signal);
        }
        io.log(`saved ${noun(c.resource, held.length)} to "${c.project}"`);
      },
    };
  },
};

async function* batches(rows: readonly Row[], io: IoContext): AsyncIterable<Row[]> {
  const size = Math.max(1, io.batchSize || 1);
  for (let i = 0; i < rows.length; i += size) {
    if (io.signal?.aborted) return;
    yield rows.slice(i, i + size);
  }
}

/** An input that reads one resource of a saved project. */
export const mxSource = (config: MxSourceConfig): IoRef<MxSourceConfig> => ioRef('mx', config);

/** An output that writes entity rows to a saved project. */
export const mxSink = (config: MxSinkConfig): IoRef<MxSinkConfig> => ioRef('mx', config);

/**
 * The rows of one resource, for a query or a scratch that wants them as a result rather than a pipe.
 * `defineQueries` still opens its database connection; this does not replace that.
 */
const READ_LIST = READ_RESOURCES.join(', ');

export async function rows(project: string, resource: string, opts: { domainId?: string; entity?: string } = {}): Promise<Row[]> {
  if (!isReadResource(resource)) throw new MxError(`"${resource}" is not a resource: ${READ_LIST}`);
  const { client } = await openProject(project);
  return readResource(client, resource, opts);
}
