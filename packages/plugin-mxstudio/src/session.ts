import { overviewOf, ToolsClient } from './client.js';
import { MxError } from './errors.js';
import { resolveToken } from './secrets.js';
import { getProject, putProject, type MxProject } from './store.js';

export interface OpenedProject {
  project: MxProject;
  client: ToolsClient;
}

/**
 * Open a saved project: resolve the token, and refresh the slug and name from `get_project_overview`.
 * Calls always use the stored project id, so a rename in the studio does not break the path.
 * A write is refused from the saved scope before any request, so a read token never posts a save.
 */
export async function openProject(name: string, opts: { write?: boolean; signal?: AbortSignal } = {}): Promise<OpenedProject> {
  const saved = getProject(name);
  if (!saved) throw new MxError(`no MX Studio project named "${name}"`, 'pf mx add');
  if (opts.write && saved.scope !== 'write') {
    throw new MxError(`project "${name}" has a read-only token`, 'create a write token under Project > Settings > Agents, then pf mx add the project again');
  }
  const token = await resolveToken(name, saved.token);
  const client = new ToolsClient(saved.origin, saved.projectId, token);
  const overview = overviewOf(await client.call('get_project_overview', {}, opts.signal));
  if (overview.id !== saved.projectId) {
    throw new MxError(`project "${name}" is ${saved.projectId}, but ${saved.origin} returned ${overview.id}`);
  }
  if (overview.slug === saved.slug && overview.name === saved.name && overview.description === saved.description) {
    return { project: saved, client };
  }
  const project: MxProject = { ...saved, slug: overview.slug, name: overview.name, description: overview.description };
  putProject(name, project);
  return { project, client };
}
