import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A loopback stand-in for the tools API. It checks the bearer token and answers the few tools the plugin calls.
 * A read token (write: false) does not list the save tools, and posting one is 404.
 */

export interface FakePost {
  tool: string;
  body: unknown;
}

export interface FakeEntity {
  id: string;
  name: string;
  description: string | null;
  domainId: string | null;
  storeId: string | null;
  keyPrefix: string | null;
  fieldCount: number;
  relationCount: number;
  fields?: Record<string, unknown>[];
  relations?: Record<string, unknown>[];
}

export interface FakeApi {
  origin: string;
  posts: FakePost[];
  close(): Promise<void>;
}

const PROJECT = { id: 'proj_1', name: 'Billing', slug: 'billing', description: 'Bills' };

const READ_TOOLS = ['get_project_overview', 'list_entities', 'get_entity', 'list_domains', 'list_stores'];
const WRITE_TOOLS = ['save_entity', 'save_entity_field', 'save_entity_relation', 'save_store_table'];

export async function startFakeApi(opts: { token: string; write?: boolean; entities?: FakeEntity[] }): Promise<FakeApi> {
  const entities = opts.entities ?? [
    {
      id: 'ent_user',
      name: 'User',
      description: 'A user',
      domainId: 'dom_core',
      storeId: null,
      keyPrefix: null,
      fieldCount: 1,
      relationCount: 0,
      fields: [{ id: 'fld_email', name: 'email', type: 'string', isRequired: true, isNullable: false, defaultValue: null }],
      relations: [],
    },
  ];
  const posts: FakePost[] = [];
  const tools = [
    ...READ_TOOLS.map((name) => ({ name, title: name, description: '', readOnly: true, destructive: false })),
    ...(opts.write ? WRITE_TOOLS.map((name) => ({ name, title: name, description: '', readOnly: false, destructive: name.startsWith('delete') })) : []),
  ];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, body: unknown): void => {
        const text = JSON.stringify(body);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
        res.end(text);
      };
      if (req.headers.authorization !== `Bearer ${opts.token}`) {
        send(401, { error: 'Invalid or revoked token for this project' });
        return;
      }
      const parts = (req.url ?? '/').split('?')[0]!.split('/').filter(Boolean);
      if (parts[0] !== 'api' || parts[1] !== 'projects' || parts[3] !== 'tools') {
        send(404, { error: 'Unknown tool' });
        return;
      }
      const tool = parts[4];
      if (!tool) {
        if (req.method !== 'GET') {
          send(405, { error: 'Method not allowed' });
          return;
        }
        send(200, { data: { tools } });
        return;
      }
      if (req.method !== 'POST') {
        send(405, { error: 'Method not allowed' });
        return;
      }
      if (!tools.some((t) => t.name === tool)) {
        send(404, { error: 'Unknown tool' });
        return;
      }
      let body: Record<string, unknown> = {};
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            send(400, { error: 'body must be an object' });
            return;
          }
          body = parsed as Record<string, unknown>;
        } catch {
          send(400, { error: 'body is not JSON' });
          return;
        }
      }
      posts.push({ tool, body });
      if (tool === 'get_project_overview') {
        send(200, { data: { project: PROJECT, domains: [], counts: { entities: entities.length } } });
        return;
      }
      if (tool === 'list_entities') {
        const domainId = typeof body.domainId === 'string' ? body.domainId : undefined;
        const rows = entities
          .filter((e) => !domainId || e.domainId === domainId)
          .map(({ fields: _fields, relations: _relations, ...row }) => row);
        send(200, { data: rows });
        return;
      }
      if (tool === 'get_entity') {
        const found = entities.find((e) => e.id === body.entityId);
        if (!found) {
          send(422, { error: 'entity not found' });
          return;
        }
        send(200, { data: { ...found, fields: found.fields ?? [], relations: found.relations ?? [] } });
        return;
      }
      if (tool === 'list_domains') {
        send(200, { data: [{ id: 'dom_core', name: 'Core', key: '', description: null, isDefault: true }] });
        return;
      }
      if (tool === 'list_stores') {
        send(200, { data: [{ id: 'sto_main', name: 'Main', kind: 'relational', provider: 'postgres', domainId: 'dom_core' }] });
        return;
      }
      send(200, { data: { id: typeof body.id === 'string' ? body.id : 'new', ...body } });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    posts,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
