import http from 'node:http';
import https from 'node:https';
import { MxError } from './errors.js';

/**
 * Client for the standalone MX Studio tools API (`pnpm api`, `apps/api`).
 * That process listens on port 3474. The studio on 3477 serves MCP only and does not serve these routes.
 */

/** Default origin of `pnpm api`. The studio's own default is `http://localhost:3474`; pf uses the loopback address. */
export const DEFAULT_ORIGIN = 'http://127.0.0.1:3474';

const MAX_BYTES = 32 * 1024 * 1024;
const STUDIO_PORT = 3477;

export interface ParsedOrigin {
  protocol: 'http:' | 'https:';
  hostname: string;
  port: number;
  /** Canonical origin, with no path and no trailing slash. This is what a project record stores. */
  origin: string;
}

const isLoopback = (host: string): boolean => host === 'localhost' || host === '127.0.0.1' || host === '::1';

/**
 * Check an origin before a token is sent anywhere. `http:` is only allowed for loopback, and port 3477 is
 * the studio, which does not serve the tools API.
 */
export function parseOrigin(origin: string): ParsedOrigin {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new MxError(`"${origin}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new MxError('the origin must be an https:// (or loopback http://) URL');
  if (u.username || u.password) throw new MxError('the origin must not contain a user or password');
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new MxError('the origin must be just a scheme, host and port');
  const hostname = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol === 'http:' && !isLoopback(hostname)) {
    throw new MxError('http:// origins are only allowed for localhost (the token would travel in clear text)');
  }
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (port === STUDIO_PORT) {
    throw new MxError('port 3477 is the studio, which does not serve the tools API', `start it with pnpm api and use ${DEFAULT_ORIGIN}`);
  }
  return { protocol: u.protocol, hostname, port, origin: u.origin };
}

export interface ToolInfo {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
}

export interface ProjectOverview {
  id: string;
  name: string;
  slug: string;
  description: string;
}

/** A catalog that lists `save_entity` belongs to a write token. A read token never has that tool. */
export function scopeOf(tools: readonly { name: string }[]): 'read' | 'write' {
  return tools.some((t) => t.name === 'save_entity') ? 'write' : 'read';
}

/** The project block of `get_project_overview`. A missing id, name or slug is an error. */
export function overviewOf(data: unknown): ProjectOverview {
  const project = (data as { project?: unknown } | null)?.project;
  if (!project || typeof project !== 'object' || Array.isArray(project)) throw new MxError('get_project_overview did not return a project');
  const p = project as Record<string, unknown>;
  if (typeof p.id !== 'string' || p.id === '' || typeof p.name !== 'string' || typeof p.slug !== 'string' || p.slug === '') {
    throw new MxError('get_project_overview did not return a project id, name and slug');
  }
  return { id: p.id, name: p.name, slug: p.slug, description: typeof p.description === 'string' ? p.description : '' };
}

function toolsOf(data: unknown): ToolInfo[] {
  const tools = (data as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) throw new MxError('the tools catalog is not a list');
  return tools.map((t) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) throw new MxError('a tool in the catalog is not an object');
    const o = t as Record<string, unknown>;
    if (typeof o.name !== 'string' || o.name === '') throw new MxError('a tool in the catalog has no name');
    return {
      name: o.name,
      title: typeof o.title === 'string' ? o.title : o.name,
      description: typeof o.description === 'string' ? o.description : '',
      readOnly: o.readOnly === true,
      destructive: o.destructive === true,
    };
  });
}

interface Answer {
  status: number;
  text: string;
}

function request(target: ParsedOrigin, method: 'GET' | 'POST', path: string, token: string, body: Buffer | undefined, timeoutMs: number, signal?: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new MxError('the request was cancelled'));
      return;
    }
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const lib = target.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (body) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(body.length);
    }
    const req = lib.request({ method, hostname: target.hostname, port: target.port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BYTES) {
          req.destroy();
          finish(() => reject(new MxError('the tools API response is larger than 32 MiB')));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => finish(() => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })));
      res.on('error', (e) => finish(() => reject(e)));
    });
    const onAbort = () => {
      req.destroy();
      finish(() => reject(new MxError('the request was cancelled')));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(() => reject(new MxError('the tools API did not answer in time', `check that pnpm api is running at ${target.origin}`)));
    });
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ECONNREFUSED') finish(() => reject(new MxError(`cannot reach ${target.origin}`, 'start the tools API with pnpm api (port 3474)')));
      else finish(() => reject(new MxError(`cannot reach ${target.origin}: ${e.message}`)));
    });
    if (body) req.end(body);
    else req.end();
  });
}

function unwrap(status: number, text: string): unknown {
  let body: unknown;
  try {
    body = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new MxError(`the tools API answered HTTP ${status} with a body that is not JSON`, undefined, status);
  }
  const o = body as { data?: unknown; error?: unknown } | null;
  if (status >= 200 && status < 300) {
    if (!o || typeof o !== 'object' || !('data' in o)) throw new MxError('the tools API answer has no data', undefined, status);
    return o.data;
  }
  const message = o && typeof o === 'object' && typeof o.error === 'string' ? o.error : `the tools API answered HTTP ${status}`;
  const hint = status === 401 ? 'check the project and the token (pf mx add)' : status === 404 ? 'that tool is not in this token\'s set' : undefined;
  throw new MxError(message, hint, status);
}

const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * One project's tools API. The token is kept off the public fields so a log of the client cannot print it.
 * Calls use the project id (or, while adding, the slug the user typed) in the path.
 */
export class ToolsClient {
  private readonly target: ParsedOrigin;
  constructor(
    origin: string,
    private readonly projectRef: string,
    private readonly token: string,
    private readonly timeoutMs = 30_000,
  ) {
    this.target = parseOrigin(origin);
    if (projectRef === '' || projectRef.includes('/')) throw new MxError('the project reference is not a slug or id');
  }

  private path(tool?: string): string {
    const base = `/api/projects/${encodeURIComponent(this.projectRef)}/tools`;
    return tool === undefined ? base : `${base}/${encodeURIComponent(tool)}`;
  }

  /** `GET …/tools`. */
  async catalog(signal?: AbortSignal): Promise<ToolInfo[]> {
    const answer = await request(this.target, 'GET', this.path(), this.token, undefined, this.timeoutMs, signal);
    return toolsOf(unwrap(answer.status, answer.text));
  }

  /** `POST …/tools/<tool>`. `body` is the tool input (`{}` when it takes none). Returns the `data` value. */
  async call(tool: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (!TOOL_NAME.test(tool)) throw new MxError(`"${tool}" is not a tool name`);
    const raw = Buffer.from(JSON.stringify(body));
    const answer = await request(this.target, 'POST', this.path(tool), this.token, raw, this.timeoutMs, signal);
    return unwrap(answer.status, answer.text);
  }
}
