import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { parseOrigin } from './client.js';
import { MxError } from './errors.js';
import { isSecretRef, type SecretRef } from './secrets.js';

/**
 * Saved MX Studio projects: `~/.pf/mxstudio/projects.json` (mode 0600). A project holds where its tools API
 * lives, the studio's stable project id, and a reference to the agent token. The file never holds the token.
 * The local name is what pipes use. Two studios can both have a project called Billing; origin + projectId
 * is what tells them apart.
 */
export interface MxProject {
  origin: string;
  projectId: string;
  slug: string;
  name: string;
  description: string;
  scope: 'read' | 'write';
  token: SecretRef;
}

interface FileShape {
  version: 1;
  projects: Record<string, MxProject>;
}

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function projectsPath(): string {
  return path.join(pfHome(), 'mxstudio', 'projects.json');
}

export function checkName(name: string): string | null {
  return NAME_RE.test(name) ? null : 'use lowercase letters, digits, - and _ (at most 40, starting with a letter or digit)';
}

function parseProject(name: string, v: unknown, file: string): MxProject {
  if (checkName(name)) throw new MxError(`project "${name}" in ${file} has a name pf will not use`, 'fix or delete the file');
  const o = v as Partial<MxProject> | null;
  if (!o || typeof o !== 'object') throw new MxError(`project "${name}" in ${file} is malformed`, 'fix or delete the file');
  let origin: string;
  try {
    origin = typeof o.origin === 'string' ? parseOrigin(o.origin).origin : '';
  } catch (e) {
    throw new MxError(`project "${name}" in ${file} has an origin pf will not use${e instanceof MxError ? `: ${e.message}` : ''}`, 'fix or delete the file');
  }
  if (
    origin === '' ||
    typeof o.projectId !== 'string' ||
    o.projectId === '' ||
    typeof o.slug !== 'string' ||
    o.slug === '' ||
    typeof o.name !== 'string' ||
    (o.scope !== 'read' && o.scope !== 'write') ||
    !isSecretRef(o.token)
  ) {
    throw new MxError(`project "${name}" in ${file} is malformed`, 'fix or delete the file');
  }
  return {
    origin,
    projectId: o.projectId,
    slug: o.slug,
    name: o.name,
    description: typeof o.description === 'string' ? o.description : '',
    scope: o.scope,
    token: o.token,
  };
}

/** Every saved project. A missing file is none; an unreadable one is an error (never silently replaced). */
export function loadProjects(): Record<string, MxProject> {
  const file = projectsPath();
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new MxError(`cannot read ${file}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MxError(`${file} is not valid JSON`, 'fix or delete the file');
  }
  const body = parsed as Partial<FileShape> | null;
  if (!body || typeof body !== 'object' || body.version !== 1 || !body.projects || typeof body.projects !== 'object' || Array.isArray(body.projects)) {
    throw new MxError(`${file} is not a projects file`, 'fix or delete the file');
  }
  const out: Record<string, MxProject> = {};
  for (const [name, v] of Object.entries(body.projects)) out[name] = parseProject(name, v, file);
  return out;
}

function save(projects: Record<string, MxProject>): void {
  const file = projectsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const body: FileShape = { version: 1, projects };
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function getProject(name: string): MxProject | undefined {
  return loadProjects()[name];
}

/** The local name that already stores this origin and project id, if there is one. */
export function findByIdentity(origin: string, projectId: string): string | undefined {
  const canonical = parseOrigin(origin).origin;
  for (const [name, project] of Object.entries(loadProjects())) {
    if (project.origin === canonical && project.projectId === projectId) return name;
  }
  return undefined;
}

export function putProject(name: string, project: MxProject): void {
  const problem = checkName(name);
  if (problem) throw new MxError(`"${name}" is not a project name: ${problem}`);
  const origin = parseOrigin(project.origin).origin;
  const all = loadProjects();
  for (const [other, saved] of Object.entries(all)) {
    if (other !== name && saved.origin === origin && saved.projectId === project.projectId) {
      throw new MxError(`that studio project is already saved as "${other}"`, `pf mx show ${other}`);
    }
  }
  all[name] = { ...project, origin, description: project.description };
  save(all);
}

/** Remove a project. Returns the removed one (to clean up its keychain entry) or undefined. */
export function removeProject(name: string): MxProject | undefined {
  const all = loadProjects();
  const gone = all[name];
  if (!gone) return undefined;
  delete all[name];
  save(all);
  return gone;
}
