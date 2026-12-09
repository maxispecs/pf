import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sign } from '../src/sigv4.js';

/**
 * An in-memory S3 on loopback (path style) that verifies every request's SigV4 signature and payload hash
 * the way S3 does: it rebuilds the signature from the request it received and compares. Supports listing
 * with pages, get, put (with `If-None-Match: *`), and multipart upload. `throttle` answers the first N
 * requests with 503 SlowDown.
 */

export const ACCESS_KEY = 'AKIDEXAMPLE';
export const SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
export const SESSION = 'FAKESESSIONTOKEN';

export interface FakeS3 {
  endpoint: string;
  objects: Map<string, Buffer>;
  /** `METHOD /path?query` of every request, in order. */
  log: string[];
  throttle: number;
  pageSize: number;
  close(): Promise<void>;
}

const xmlError = (code: string, message: string): string => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const urlKey = (k: string): string => encodeURIComponent(k).replace(/%2F/g, '/').replace(/%20/g, '+');

export async function startFakeS3(bucket: string, opts: { region?: string } = {}): Promise<FakeS3> {
  const region = opts.region ?? 'us-east-1';
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const state: FakeS3 = { endpoint: '', objects, log: [], throttle: 0, pageSize: 1000, close: async () => undefined };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const reply = (status: number, text = '', headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-length': String(Buffer.byteLength(text)), ...headers });
        res.end(text);
      };
      const url = new URL(req.url ?? '/', 'http://x');
      const rawPath = (req.url ?? '/').split('?')[0]!;
      state.log.push(`${req.method} ${req.url}`);

      if (state.throttle > 0) {
        state.throttle--;
        return reply(503, xmlError('SlowDown', 'Please reduce your request rate.'));
      }

      // verify the signature
      const auth = String(req.headers.authorization ?? '');
      const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
      if (!m) return reply(403, xmlError('AccessDenied', 'no valid authorization'));
      const [, key, , reg, signed, signature] = m;
      if (key !== ACCESS_KEY) return reply(403, xmlError('InvalidAccessKeyId', 'unknown key'));
      if (reg !== region) return reply(400, xmlError('AuthorizationHeaderMalformed', `the region is ${region}`));
      const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '');
      if (payloadHash !== createHash('sha256').update(body).digest('hex')) return reply(400, xmlError('XAmzContentSHA256Mismatch', 'the payload hash is wrong'));
      const given: Record<string, string> = {};
      for (const name of signed!.split(';')) {
        if (['host', 'x-amz-date', 'x-amz-content-sha256', 'x-amz-security-token'].includes(name)) continue;
        given[name] = String(req.headers[name] ?? '');
      }
      const amz = String(req.headers['x-amz-date']);
      const now = new Date(`${amz.slice(0, 4)}-${amz.slice(4, 6)}-${amz.slice(6, 8)}T${amz.slice(9, 11)}:${amz.slice(11, 13)}:${amz.slice(13, 15)}Z`);
      const query: Record<string, string> = {};
      for (const [k, v] of url.searchParams) query[k] = v;
      const again = sign({
        method: req.method ?? 'GET',
        host: String(req.headers.host),
        path: rawPath,
        query,
        headers: given,
        payloadHash,
        region,
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
        ...(req.headers['x-amz-security-token'] ? { sessionToken: String(req.headers['x-amz-security-token']) } : {}),
        now,
      });
      if (!again.authorization!.endsWith(`Signature=${signature}`)) return reply(403, xmlError('SignatureDoesNotMatch', 'the signature does not match'));

      const prefixPath = `/${bucket}/`;
      if (!rawPath.startsWith(prefixPath)) return reply(404, xmlError('NoSuchBucket', 'no such bucket'));
      const objectKey = decodeURIComponent(rawPath.slice(prefixPath.length));

      if (req.method === 'GET' && objectKey === '' && query['list-type'] === '2') {
        const prefix = query.prefix ?? '';
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const start = query['continuation-token'] ? Number(query['continuation-token']) : 0;
        const page = all.slice(start, start + state.pageSize);
        const more = start + state.pageSize < all.length;
        const contents = page.map((k) => `<Contents><Key>${esc(urlKey(k))}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('');
        return reply(200, `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + state.pageSize}</NextContinuationToken>` : ''}${contents}</ListBucketResult>`);
      }
      if (req.method === 'GET') {
        const data = objects.get(objectKey);
        if (!data) return reply(404, xmlError('NoSuchKey', 'The specified key does not exist.'));
        res.writeHead(200, { 'content-length': String(data.length) });
        return void res.end(data);
      }
      if (req.method === 'POST' && 'uploads' in query) {
        const id = `up-${uploads.size + 1}`;
        uploads.set(id, { key: objectKey, parts: new Map() });
        return reply(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (req.method === 'PUT' && query.uploadId) {
        const up = uploads.get(query.uploadId);
        if (!up) return reply(404, xmlError('NoSuchUpload', 'no such upload'));
        up.parts.set(Number(query.partNumber), body);
        return reply(200, '', { etag: `"part-${query.partNumber}"` });
      }
      if (req.method === 'POST' && query.uploadId) {
        const up = uploads.get(query.uploadId);
        if (!up) return reply(404, xmlError('NoSuchUpload', 'no such upload'));
        if (req.headers['if-none-match'] === '*' && objects.has(up.key)) return reply(412, xmlError('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold'));
        const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((x) => Number(x[1]));
        objects.set(up.key, Buffer.concat(numbers.map((n) => up.parts.get(n)!)));
        uploads.delete(query.uploadId);
        return reply(200, '<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>');
      }
      if (req.method === 'DELETE' && query.uploadId) {
        uploads.delete(query.uploadId);
        return reply(204);
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && objects.has(objectKey)) return reply(412, xmlError('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold'));
        objects.set(objectKey, body);
        return reply(200, '', { etag: '"etag"' });
      }
      return reply(405, xmlError('MethodNotAllowed', 'not supported'));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
  return state;
}
