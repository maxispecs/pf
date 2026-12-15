import fs from 'node:fs';
import type { Context } from '@pulpfixer/kit/context';
import type { Row } from '@pulpfixer/kit/io';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { DEFAULT_ORIGIN, parseOrigin, scopeOf, ToolsClient, overviewOf } from '../client.js';
import { MxError } from '../errors.js';
import { readResource } from '../resources.js';
import { describeRef, keychain, parseSecretRef, resolveToken, type SecretRef } from '../secrets.js';
import { openProject } from '../session.js';
import { checkName, getProject, loadProjects, putProject, removeProject, type MxProject } from '../store.js';

const USAGE_LIST = 'pf mx [list] [--json]';
const USAGE_ADD = 'pf mx add <name> --project <slug-or-id> [--origin url] [--secret-from keychain|env:NAME|prompt] [--dry-run]';
const USAGE_RM = 'pf mx remove <name>';
const USAGE_SHOW = 'pf mx show <name> [--json]';
const USAGE_ENTITIES = 'pf mx entities <name> [--domain <id>] [--json]';
const USAGE_ENTITY = 'pf mx entity <name> <id-or-name> [--json]';
const USAGE_CALL = 'pf mx call <name> <tool> [--body <file|->] [--yes] [--dry-run] [--json]';
const USAGE = [USAGE_LIST, USAGE_ADD, USAGE_RM, USAGE_SHOW, USAGE_ENTITIES, USAGE_ENTITY, USAGE_CALL].join('\n');

/** Raise it when a field of `--json` changes meaning. */
export const MX_SCHEMA = 1;

const MAX_BODY = 8 * 1024 * 1024;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

const usageError = (message: string): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  return 2;
};

function failure(e: unknown): number {
  const c = err();
  if (e instanceof MxError) {
    process.stderr.write(`${badgeLabel('error', c)} ${e.message}\n${e.hint ? `${c.dim('try:')} ${termLine(e.hint, c)}\n` : ''}`);
    return 1;
  }
  throw e;
}

/** What `--json` may show. The token reference is not included. */
function view(name: string, project: MxProject) {
  return {
    name,
    origin: project.origin,
    projectId: project.projectId,
    slug: project.slug,
    studioName: project.name,
    description: project.description,
    scope: project.scope,
  };
}

const cell = (v: unknown): string => (v === null || v === undefined || v === '' ? err().dim('-') : String(v));

function list(args: string[]): number {
  const json = takeFlag(args, '--json');
  if (args.length) return usageError(`unexpected argument "${args[0]}". ${termLine(USAGE_LIST, err())}`);
  const projects = loadProjects();
  const names = Object.keys(projects).sort();
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: MX_SCHEMA, projects: names.map((name) => view(name, projects[name]!)) }, null, 2)}\n`);
    return 0;
  }
  const c = err();
  if (!names.length) {
    process.stderr.write(`${c.dim('no MX Studio projects yet:')} ${termLine('pf mx add', c)}\n`);
    return 0;
  }
  const rows = names.map((name) => {
    const p = projects[name]!;
    return [name, p.name, p.slug, p.origin, p.scope];
  });
  process.stdout.write(`${table(['Name', 'Studio', 'Slug', 'Origin', 'Scope'], rows, out())}\n`);
  return 0;
}

function readBody(spec: string): Record<string, unknown> {
  let text: string;
  try {
    text = spec === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(spec, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new MxError(`no file ${spec}`);
    throw e;
  }
  if (Buffer.byteLength(text) > MAX_BODY) throw new MxError('the body is larger than 8 MiB');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MxError('the body is not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MxError('the body must be a JSON object');
  return parsed as Record<string, unknown>;
}

async function tokenForAdd(name: string, ref: SecretRef): Promise<string> {
  if (ref.from === 'keychain') {
    const k = keychain();
    if (!k) throw new MxError('no keychain is available here', `pf mx add ${name} --secret-from env:NAME`);
    if (!k.store(name)) throw new MxError('the token was not saved to the keychain');
  }
  return resolveToken(name, ref);
}

async function add(args: string[]): Promise<number> {
  const dryRun = takeFlag(args, '--dry-run', '-n');
  const originArg = takeOption(args, '--origin');
  const projectRef = takeOption(args, '--project');
  const secretFrom = takeOption(args, '--secret-from');
  const name = args.shift();
  const c = err();
  if (args.length) return usageError(`unexpected argument "${args[0]}". ${termLine(USAGE_ADD, c)}`);
  if (!name) return usageError(`usage: ${termLine(USAGE_ADD, c)}`);
  const problem = checkName(name);
  if (problem) return usageError(`"${name}" is not a project name: ${problem}`);
  if (!projectRef) return usageError(`add needs --project <slug-or-id>. ${termLine(USAGE_ADD, c)}`);
  if (!secretFrom) return usageError(`add needs --secret-from keychain, env:NAME or prompt. ${termLine(USAGE_ADD, c)}`);
  const ref = parseSecretRef(secretFrom);
  if (typeof ref === 'string') return usageError(ref);
  const origin = parseOrigin(originArg ?? DEFAULT_ORIGIN).origin;
  if (dryRun) {
    process.stderr.write(`would save ${name}: project ${projectRef} at ${origin} (${describeRef(ref)})\n`);
    return 0;
  }
  if (getProject(name)) throw new MxError(`project "${name}" already exists`, `pf mx remove ${name}`);
  let storedKeychain = false;
  try {
    if (ref.from === 'keychain') storedKeychain = true;
    const token = await tokenForAdd(name, ref);
    const client = new ToolsClient(origin, projectRef, token);
    const overview = overviewOf(await client.call('get_project_overview', {}));
    const scope = scopeOf(await client.catalog());
    putProject(name, {
      origin,
      projectId: overview.id,
      slug: overview.slug,
      name: overview.name,
      description: overview.description,
      scope,
      token: ref,
    });
    process.stderr.write(`${c.green('✓')} saved ${name}: ${overview.name} (${overview.slug}) at ${origin}, ${scope}\n`);
    return 0;
  } catch (e) {
    if (storedKeychain) keychain()?.remove(name);
    throw e;
  }
}

function remove(args: string[]): number {
  const name = args.shift();
  const c = err();
  if (!name || args.length) return usageError(`usage: ${termLine(USAGE_RM, c)}`);
  const gone = removeProject(name);
  if (!gone) throw new MxError(`no MX Studio project named "${name}"`, 'pf mx list');
  if (gone.token.from === 'keychain') keychain()?.remove(name);
  process.stderr.write(`${c.green('✓')} removed ${name}\n`);
  return 0;
}

async function show(args: string[]): Promise<number> {
  const json = takeFlag(args, '--json');
  const name = args.shift();
  if (!name || args.length) return usageError(`usage: ${termLine(USAGE_SHOW, err())}`);
  const { project } = await openProject(name);
  const shown = view(name, project);
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: MX_SCHEMA, project: shown }, null, 2)}\n`);
    return 0;
  }
  const c = err();
  process.stdout.write(`${shown.studioName} ${c.dim(`(${shown.slug})`)}\n`);
  process.stdout.write(`${c.dim('id')}      ${shown.projectId}\n`);
  process.stdout.write(`${c.dim('origin')}  ${shown.origin}\n`);
  process.stdout.write(`${c.dim('scope')}   ${shown.scope}\n`);
  if (shown.description) process.stdout.write(`${shown.description}\n`);
  return 0;
}

async function entities(args: string[]): Promise<number> {
  const json = takeFlag(args, '--json');
  const domain = takeOption(args, '--domain');
  const name = args.shift();
  if (!name || args.length) return usageError(`usage: ${termLine(USAGE_ENTITIES, err())}`);
  const { client } = await openProject(name);
  const list = await readResource(client, 'entity', domain ? { domainId: domain } : {});
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: MX_SCHEMA, project: name, entities: list }, null, 2)}\n`);
    return 0;
  }
  if (!list.length) {
    process.stderr.write(`${err().dim('no entities')}\n`);
    return 0;
  }
  const rows = list.map((r) => [cell(r.name), cell(r.domainId), cell(r.storeId), cell(r.fieldCount), cell(r.relationCount)]);
  process.stdout.write(`${table(['Name', 'Domain', 'Store', 'Fields', 'Relations'], rows, out())}\n`);
  return 0;
}

async function entity(args: string[]): Promise<number> {
  const json = takeFlag(args, '--json');
  const name = args.shift();
  const ref = args.shift();
  if (!name || !ref || args.length) return usageError(`usage: ${termLine(USAGE_ENTITY, err())}`);
  const { client } = await openProject(name);
  const list = await readResource(client, 'entity');
  const hit = list.find((r) => r.id === ref || r.name === ref);
  if (!hit || typeof hit.id !== 'string') throw new MxError(`no entity "${ref}" in "${name}"`);
  const data = await client.call('get_entity', { entityId: hit.id });
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: MX_SCHEMA, project: name, entity: data }, null, 2)}\n`);
    return 0;
  }
  const o = data as { name?: unknown; description?: unknown; fields?: unknown; relations?: unknown };
  const c = err();
  process.stdout.write(`${String(o.name ?? hit.name)}\n`);
  if (typeof o.description === 'string' && o.description) process.stdout.write(`${c.dim(o.description)}\n`);
  const fields = Array.isArray(o.fields) ? (o.fields as Row[]) : [];
  const relations = Array.isArray(o.relations) ? (o.relations as Row[]) : [];
  if (fields.length) {
    process.stdout.write(`\n${table(['Field', 'Type', 'Required'], fields.map((f) => [cell(f.name), cell(f.type), f.isRequired === true ? 'yes' : 'no']), out())}\n`);
  }
  if (relations.length) {
    process.stdout.write(`\n${table(['Relation', 'Type', 'Related'], relations.map((r) => [cell(r.name), cell(r.relationType), cell(r.relatedEntityId)]), out())}\n`);
  }
  return 0;
}

async function call(args: string[]): Promise<number> {
  const json = takeFlag(args, '--json');
  const dryRun = takeFlag(args, '--dry-run', '-n');
  const yes = takeFlag(args, '--yes');
  const bodySpec = takeOption(args, '--body');
  const name = args.shift();
  const tool = args.shift();
  const c = err();
  if (!name || !tool || args.length) return usageError(`usage: ${termLine(USAGE_CALL, c)}`);
  if (!TOOL_NAME.test(tool)) return usageError(`"${tool}" is not a tool name. ${termLine(USAGE_CALL, c)}`);
  const saved = getProject(name);
  if (!saved) throw new MxError(`no MX Studio project named "${name}"`, 'pf mx add');
  const body = bodySpec === undefined ? {} : readBody(bodySpec);
  if (dryRun) {
    process.stderr.write(`would call ${tool} on ${name} at ${saved.origin}\n`);
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return 0;
  }
  const { client } = await openProject(name);
  const info = (await client.catalog()).find((t) => t.name === tool);
  if (!info) throw new MxError(`unknown tool "${tool}" for this token`, 'a read token cannot call write tools');
  if (!info.readOnly && !yes) {
    if (!(await confirm(`Call ${tool} on "${name}"? This writes to the studio project.`, false, { flag: '--yes' }))) return 1;
  }
  const data = await client.call(tool, body);
  const payload = json ? { schema: MX_SCHEMA, data } : data;
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  return 0;
}

export const mxCommand: Command = {
  name: 'mx',
  summary: 'MX Studio projects: list, add, and read or write entities through the tools API',
  group: 'Tools',
  usage: USAGE,
  async run(_ctx: Context, args: string[]) {
    const rest = [...args];
    const sub = rest[0];
    if (sub === 'help' || sub === '--help' || sub === '-h') {
      process.stderr.write(
        `${termLine(USAGE, err())}\n${err().dim(
          'A project is a name for one studio project on the tools API (pnpm api, port 3474, not the studio on 3477).\nThe token is a keychain entry, an environment variable or a prompt. It is never saved in the file and never passed as a flag.\n',
        )}`,
      );
      return 0;
    }
    try {
      if (sub === undefined || sub === 'list' || (sub.startsWith('--') && sub !== '--help')) {
        if (sub === 'list') rest.shift();
        return list(rest);
      }
      rest.shift();
      if (sub === 'add') return await add(rest);
      if (sub === 'remove' || sub === 'rm') return remove(rest);
      if (sub === 'show') return await show(rest);
      if (sub === 'entities') return await entities(rest);
      if (sub === 'entity') return await entity(rest);
      if (sub === 'call') return await call(rest);
      return usageError(`unknown command "${sub}". ${termLine(USAGE, err())}`);
    } catch (e) {
      return failure(e);
    }
  },
};
