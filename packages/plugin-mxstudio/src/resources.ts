import type { Row } from '@pulpfixer/kit/io';
import { ToolsClient } from './client.js';
import { MxError } from './errors.js';

/**
 * How a project's modeled landscape becomes rows. The canvas layout (landscape groups, nodes, edges) is not
 * on the tools API, so it is not a resource. Writes are the entity tools only; domains and stores are read
 * here and changed with `pf mx call`.
 */

export const READ_RESOURCES = ['entity', 'entity-field', 'entity-relation', 'domain', 'store'] as const;
export const WRITE_RESOURCES = ['entity', 'entity-field', 'entity-relation'] as const;

export type ReadResource = (typeof READ_RESOURCES)[number];
export type WriteResource = (typeof WRITE_RESOURCES)[number];

export function isReadResource(v: string): v is ReadResource {
  return (READ_RESOURCES as readonly string[]).includes(v);
}

export function isWriteResource(v: string): v is WriteResource {
  return (WRITE_RESOURCES as readonly string[]).includes(v);
}

export interface ReadOptions {
  domainId?: string;
  /** An entity id or name. Limits `entity-field` and `entity-relation` to that one. */
  entity?: string;
}

function record(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MxError(`${what} is not an object`);
  return v as Record<string, unknown>;
}

function text(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function list(data: unknown, tool: string): Record<string, unknown>[] {
  if (!Array.isArray(data)) throw new MxError(`${tool} did not return a list`);
  return data.map((row, i) => record(row, `${tool} row ${i + 1}`));
}

function entityRow(o: Record<string, unknown>): Row {
  return {
    id: text(o.id),
    name: text(o.name),
    description: o.description ?? null,
    domainId: o.domainId ?? null,
    storeId: o.storeId ?? null,
    keyPrefix: o.keyPrefix ?? null,
    fieldCount: typeof o.fieldCount === 'number' ? o.fieldCount : 0,
    relationCount: typeof o.relationCount === 'number' ? o.relationCount : 0,
  };
}

async function entities(client: ToolsClient, domainId: string | undefined, signal?: AbortSignal): Promise<Row[]> {
  const data = await client.call('list_entities', domainId ? { domainId } : {}, signal);
  return list(data, 'list_entities').map(entityRow);
}

function findEntity(rows: readonly Row[], entity: string): Row {
  const hit = rows.find((r) => r.id === entity || r.name === entity);
  if (!hit) throw new MxError(`no entity "${entity}" in this project`);
  return hit;
}

async function children(client: ToolsClient, rows: readonly Row[], key: 'fields' | 'relations', signal: AbortSignal | undefined, map: (entity: Row, row: Record<string, unknown>) => Row): Promise<Row[]> {
  const out: Row[] = [];
  for (const entity of rows) {
    if (signal?.aborted) throw new MxError('the request was cancelled');
    if (typeof entity.id !== 'string' || entity.id === '') throw new MxError(`entity "${String(entity.name)}" has no id`);
    const data = record(await client.call('get_entity', { entityId: entity.id }, signal), 'get_entity');
    const nested = data[key];
    if (!Array.isArray(nested)) throw new MxError(`get_entity did not return ${key}`);
    for (const row of nested) out.push(map(entity, record(row, key)));
  }
  return out;
}

/** One row per item of `resource`. Every row of a resource has the same keys. */
export async function readResource(client: ToolsClient, resource: ReadResource, opts: ReadOptions = {}, signal?: AbortSignal): Promise<Row[]> {
  if (resource === 'entity') return entities(client, opts.domainId, signal);
  if (resource === 'domain') {
    const rows = list(await client.call('list_domains', {}, signal), 'list_domains').map((o) => ({
      id: text(o.id),
      name: text(o.name),
      key: text(o.key),
      description: o.description ?? null,
      isDefault: o.isDefault === true,
    }));
    return opts.domainId ? rows.filter((r) => r.id === opts.domainId) : rows;
  }
  if (resource === 'store') {
    return list(await client.call('list_stores', opts.domainId ? { domainId: opts.domainId } : {}, signal), 'list_stores').map((o) => ({
      id: text(o.id),
      name: text(o.name),
      kind: text(o.kind),
      provider: text(o.provider),
      domainId: o.domainId ?? null,
    }));
  }
  const all = await entities(client, opts.domainId, signal);
  const chosen = opts.entity ? [findEntity(all, opts.entity)] : all;
  if (resource === 'entity-field') {
    return children(client, chosen, 'fields', signal, (entity, o) => ({
      id: text(o.id),
      entityId: entity.id,
      entity: entity.name,
      name: text(o.name),
      type: text(o.type),
      isRequired: o.isRequired === true,
      isNullable: o.isNullable === true,
      defaultValue: o.defaultValue ?? null,
    }));
  }
  return children(client, chosen, 'relations', signal, (entity, o) => ({
    id: text(o.id),
    entityId: entity.id,
    entity: entity.name,
    relationType: text(o.relationType),
    relatedEntityId: text(o.relatedEntityId),
    name: o.name ?? null,
  }));
}

function idOf(row: Row): string | undefined {
  return typeof row.id === 'string' && row.id !== '' ? row.id : undefined;
}

function requireText(row: Row, key: string, label: string): string {
  const v = row[key];
  if (typeof v !== 'string' || v === '') throw new MxError(`a new ${label} needs ${key}`);
  return v;
}

/**
 * The tool call for one row. Omit `id` to create; pass `id` to update. An entity row with `storeId` is a
 * store table (`save_store_table`); the others are `save_entity`. Null `domainId` and `keyPrefix` are sent,
 * because null clears them. A null description is left out: the API treats an empty description as unchanged.
 */
export function saveCall(resource: WriteResource, row: Row): { tool: string; body: Record<string, unknown> } {
  const id = idOf(row);
  if (resource === 'entity') {
    const storeId = typeof row.storeId === 'string' && row.storeId !== '' ? row.storeId : undefined;
    if (storeId) {
      const body: Record<string, unknown> = {};
      if (id) body.id = id;
      else body.storeId = storeId;
      if (!id) body.name = requireText(row, 'name', 'store table');
      else if (typeof row.name === 'string') body.name = row.name;
      if (typeof row.description === 'string') body.description = row.description;
      if (typeof row.keyPrefix === 'string' || row.keyPrefix === null) body.keyPrefix = row.keyPrefix;
      return { tool: 'save_store_table', body };
    }
    const body: Record<string, unknown> = {};
    if (id) body.id = id;
    if (!id) body.name = requireText(row, 'name', 'entity');
    else if (typeof row.name === 'string') body.name = row.name;
    if (typeof row.description === 'string') body.description = row.description;
    if (typeof row.domainId === 'string' || row.domainId === null) body.domainId = row.domainId;
    return { tool: 'save_entity', body };
  }
  if (resource === 'entity-field') {
    const body: Record<string, unknown> = {};
    if (id) body.id = id;
    else {
      body.entityId = requireText(row, 'entityId', 'field');
      body.name = requireText(row, 'name', 'field');
      body.type = requireText(row, 'type', 'field');
    }
    if (id && typeof row.entityId === 'string') body.entityId = row.entityId;
    if (id && typeof row.name === 'string') body.name = row.name;
    if (id && typeof row.type === 'string') body.type = row.type;
    if (typeof row.isRequired === 'boolean') body.isRequired = row.isRequired;
    if (typeof row.isNullable === 'boolean') body.isNullable = row.isNullable;
    if (typeof row.defaultValue === 'string' || row.defaultValue === null) body.defaultValue = row.defaultValue;
    return { tool: 'save_entity_field', body };
  }
  const body: Record<string, unknown> = {};
  if (id) body.id = id;
  else {
    body.entityId = requireText(row, 'entityId', 'relation');
    body.relatedEntityId = requireText(row, 'relatedEntityId', 'relation');
    body.relationType = requireText(row, 'relationType', 'relation');
  }
  if (id && typeof row.entityId === 'string') body.entityId = row.entityId;
  if (id && typeof row.relatedEntityId === 'string') body.relatedEntityId = row.relatedEntityId;
  if (id && typeof row.relationType === 'string') body.relationType = row.relationType;
  if (typeof row.name === 'string' || row.name === null) body.name = row.name;
  return { tool: 'save_entity_relation', body };
}
