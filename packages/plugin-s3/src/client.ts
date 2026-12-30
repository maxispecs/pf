import fs from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { Credentials } from './credentials.js';
import { canonicalQuery, EMPTY_SHA256, sha256hex, sign } from './sigv4.js';
import { checkKey, requestPath, resolveTarget, S3Error, type Target } from './target.js';
import { escapeXml, parseError, parseListing, tagText, type ListedObject } from './xml.js';

/**
 * A small S3 client over `node:https`, signed with SigV4: list, download to a file, upload a file (one request,
 * or a multipart upload for a big one). Only what the `s3` adapter needs. Throttling and one expired-token
 * answer are retried; nothing else is, and a 5xx is never retried (a write may have happened).
 */

export interface S3ClientConfig {
  bucket: string;
  region: string;
  /** Override the endpoint (MinIO, a VPC endpoint). `http:` is only accepted for loopback. */
  endpoint?: string;
  credentials: () => Promise<Credentials>;
  /** Called when AWS says the credentials expired, so the next call resolves new ones. */
  invalidateCredentials?: () => void;
  timeoutMs?: number;
  /** Retries after a throttling answer (default 4). */
  retries?: number;
  /** Bytes per multipart part, and the size above which a file is uploaded in parts (default 16 MiB, at least 5 MiB). */
  partSize?: number;
}

export const DEFAULT_PART_SIZE = 16 * 1024 * 1024;
const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PARTS = 10_000;
const MAX_ERROR_BYTES = 1024 * 1024;
const THROTTLED = new Set(['SlowDown', 'Throttling', 'ThrottlingException', 'RequestLimitExceeded', 'TooManyRequests']);
const EXPIRED = new Set(['ExpiredToken', 'ExpiredTokenException']);

interface Req {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  key?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const readText = (res: IncomingMessage, limit: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });

export class S3Client {
  readonly target: Target;
  constructor(private readonly cfg: S3ClientConfig) {
    this.target = resolveTarget(cfg.bucket, cfg.region, cfg.endpoint);
  }

  /** One request: signs it, retries throttling and one expired token, and hands a 2xx answer to `onOk`. */
  private async run<T>(req: Req, onOk: (res: IncomingMessage) => Promise<T>): Promise<T> {
    const body = req.body === undefined ? Buffer.alloc(0) : Buffer.from(req.body);
    const payloadHash = body.length === 0 ? EMPTY_SHA256 : sha256hex(body);
    let throttles = 0;
    let refreshed = false;
    for (;;) {
      const creds = await this.cfg.credentials();
      const path = requestPath(this.target, req.key ?? '');
      const headers = sign({
        method: req.method,
        host: this.target.host,
        path,
        ...(req.query ? { query: req.query } : {}),
        headers: { ...(req.headers ?? {}), ...(body.length ? { 'content-length': String(body.length) } : {}) },
        payloadHash,
        region: this.cfg.region,
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
      });
      const outcome = await this.once(req, path, headers, body, onOk);
      if (outcome.ok) return outcome.value;
      const err = toError(outcome.status, outcome.text);
      if (THROTTLED.has(err.code) && throttles < (this.cfg.retries ?? 4)) {
        await sleep(50 * 2 ** throttles + Math.random() * 50);
        throttles++;
        continue;
      }
      if (EXPIRED.has(err.code) && !refreshed && this.cfg.invalidateCredentials) {
        refreshed = true;
        this.cfg.invalidateCredentials();
        continue;
      }
      throw err;
    }
  }

  private once<T>(
    req: Req,
    path: string,
    headers: Record<string, string>,
    body: Buffer,
    onOk: (res: IncomingMessage) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; status: number; text: string }> {
    const t = this.target;
    const timeoutMs = this.cfg.timeoutMs ?? 60_000;
    const query = req.query ? `?${canonicalQuery(req.query)}` : '';
    return new Promise((resolve, reject) => {
      const lib = t.protocol === 'https:' ? https : http;
      const r = lib.request({ method: req.method, hostname: t.hostname, port: t.port, path: path + query, headers }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          onOk(res).then((value) => resolve({ ok: true, value }), reject);
        } else {
          readText(res, MAX_ERROR_BYTES).then((text) => resolve({ ok: false, status, text }), reject);
        }
      });
      r.setTimeout(timeoutMs, () => r.destroy(new S3Error('Timeout', `S3 did not answer within ${Math.round(timeoutMs / 1000)}s`)));
      r.on('error', reject);
      r.end(body);
    });
  }

  /** The objects under `prefix`, in key order. More than `max` is an error, never a silent cut. */
  async list(prefix: string, max: number): Promise<ListedObject[]> {
    const out: ListedObject[] = [];
    let token: string | undefined;
    do {
      const xml = await this.run({ method: 'GET', query: { 'list-type': '2', 'encoding-type': 'url', prefix, ...(token ? { 'continuation-token': token } : {}) } }, (res) => readText(res, 64 * 1024 * 1024));
      const page = parseListing(xml);
      for (const o of page.objects) {
        if (o.key.endsWith('/') && o.size === 0) continue; // a "folder" marker
        out.push(o);
        if (out.length > max) throw new S3Error('TooManyObjects', `more than ${max} objects under "${prefix}": narrow the prefix or raise maxObjects`);
      }
      token = page.truncated ? page.next : undefined;
    } while (token);
    return out;
  }

  /** Download one object to `file` (which must not exist), at most `maxBytes`. Resolves with its size. */
  async download(key: string, file: string, maxBytes: number): Promise<number> {
    checkKey(key);
    return this.run({ method: 'GET', key }, async (res) => {
      const declared = Number(res.headers['content-length'] ?? NaN);
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        throw new S3Error('TooLarge', `"${key}" is ${declared} bytes, more than maxBytes (${maxBytes})`);
      }
      const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
      let size = 0;
      return new Promise<number>((resolve, reject) => {
        const fail = (e: Error): void => {
          out.destroy();
          res.destroy();
          reject(e);
        };
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) return fail(new S3Error('TooLarge', `"${key}" is more than maxBytes (${maxBytes})`));
          if (!out.write(c)) {
            res.pause();
            out.once('drain', () => res.resume());
          }
        });
        res.on('error', fail);
        out.on('error', fail);
        res.on('end', () => {
          if (!res.complete) return fail(new S3Error('Incomplete', `the download of "${key}" ended early`));
          if (Number.isFinite(declared) && size !== declared) return fail(new S3Error('Incomplete', `"${key}" is ${declared} bytes, ${size} arrived`));
          out.end(() => resolve(size));
        });
      });
    });
  }

  /** Does the key exist? (a listing with that exact key as prefix) */
  async exists(key: string): Promise<boolean> {
    checkKey(key);
    return (await this.list(key, 1000)).some((o) => o.key === key);
  }

  private async putBody(key: string, body: Buffer, headers: Record<string, string>): Promise<string> {
    return this.run({ method: 'PUT', key, headers, body }, async (res) => {
      await readText(res, 1024);
      return String(res.headers.etag ?? '');
    });
  }

  /**
   * Upload a file as `key`. `create` never replaces an object (`If-None-Match: *`, so two writers cannot both
   * win); anything else replaces it. A file over `partSize` goes up in parts, and a failed upload is aborted.
   */
  async upload(key: string, file: string, opts: { create: boolean; contentType?: string }): Promise<{ bytes: number; parts: number }> {
    checkKey(key);
    const partSize = Math.max(this.cfg.partSize ?? DEFAULT_PART_SIZE, MIN_PART_SIZE);
    const size = (await fs.promises.stat(file)).size;
    const cond: Record<string, string> = opts.create ? { 'if-none-match': '*' } : {};
    const type = { 'content-type': opts.contentType ?? 'application/octet-stream' };
    const exists = (e: unknown): never => {
      if (e instanceof S3Error && (e.status === 412 || e.code === 'PreconditionFailed' || e.code === 'ConditionalRequestConflict')) {
        throw new S3Error('Exists', `"${key}" already exists in ${this.cfg.bucket}: mode "create" never replaces an object (use mode "overwrite")`, e.status);
      }
      throw e;
    };

    const fh = await fs.promises.open(file, 'r');
    try {
      if (size <= partSize) {
        const body = Buffer.alloc(size);
        if (size) await fh.read(body, 0, size, 0);
        await this.putBody(key, body, { ...type, ...cond }).catch(exists);
        return { bytes: size, parts: 1 };
      }
      if (Math.ceil(size / partSize) > MAX_PARTS) throw new S3Error('TooLarge', `${file} needs more than ${MAX_PARTS} parts: raise partSize`);
      const uploadId = await this.run({ method: 'POST', key, query: { uploads: '' }, headers: type }, async (res) => {
        const id = tagText(await readText(res, 64 * 1024), 'UploadId');
        if (!id) throw new S3Error('BadAnswer', 'S3 did not return an upload id');
        return id;
      });
      try {
        const etags: string[] = [];
        for (let offset = 0, n = 1; offset < size; offset += partSize, n++) {
          const len = Math.min(partSize, size - offset);
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, offset);
          const etag = await this.run({ method: 'PUT', key, query: { partNumber: String(n), uploadId }, body: buf }, async (res) => {
            await readText(res, 1024);
            return String(res.headers.etag ?? '');
          });
          if (!etag) throw new S3Error('BadAnswer', `S3 returned no ETag for part ${n}`);
          etags.push(etag);
        }
        const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escapeXml(e)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
        await this.run({ method: 'POST', key, query: { uploadId }, headers: { 'content-type': 'application/xml', ...cond }, body: xml }, async (res) => {
          // S3 may answer 200 and put the error in the body
          const text = await readText(res, 64 * 1024);
          const e = parseError(text);
          if (e) throw new S3Error(e.code, `${e.code}: ${e.message}`, 200);
        }).catch(exists);
        return { bytes: size, parts: etags.length };
      } catch (e) {
        await this.run({ method: 'DELETE', key, query: { uploadId } }, (res) => readText(res, 1024)).catch(() => undefined);
        throw e;
      }
    } finally {
      await fh.close();
    }
  }
}

function toError(status: number, text: string): S3Error {
  const e = parseError(text);
  if (e) return new S3Error(e.code, `${e.code}: ${e.message}`, status);
  return new S3Error(`HTTP${status}`, `S3 answered with HTTP ${status}`, status);
}
