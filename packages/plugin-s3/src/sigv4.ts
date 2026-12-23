import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for S3, on `node:crypto` only. Written from AWS's "Signing AWS API requests" and
 * "Authenticating requests (AWS Signature Version 4)" for S3; `tests/sigv4.test.ts` checks it against AWS's
 * published examples. Unlike the generic signer S3 wants `x-amz-content-sha256` (always sent and signed) and
 * a path that is encoded once.
 */

export interface SignInput {
  method: string;
  /** What the `host` header holds (with the port when it is not the default). */
  host: string;
  /** The URI path, already encoded (`uriEncode(key, true)`). */
  path: string;
  /** Query parameters, unencoded. */
  query?: Record<string, string>;
  /** Headers to send and sign, besides `host`, `x-amz-date` and `x-amz-content-sha256`, which this adds. */
  headers: Record<string, string>;
  /** Hex SHA-256 of the body (`EMPTY_SHA256` for none). */
  payloadHash: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const sha256hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Uint8Array, data: string): Buffer => createHmac('sha256', key).update(data).digest();

/** `20150830T123600Z` */
export function amzDate(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** RFC 3986 encoding as AWS wants it: only `A-Za-z0-9-_.~` stay (and `/` in a path). */
export function uriEncode(s: string, keepSlash = false): string {
  const enc = (p: string): string => encodeURIComponent(p).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? s.split('/').map(enc).join('/') : enc(s);
}

/** The query string as it is sorted, encoded and signed (and sent). */
export function canonicalQuery(query: Record<string, string> | undefined): string {
  if (!query) return '';
  return Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
    .join('&');
}

/** The derived signing key for one day, region and service. */
export function signingKey(secretAccessKey: string, day: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
}

/** The headers to send: the given ones plus `host`, `x-amz-date`, `x-amz-content-sha256`, `x-amz-security-token` (with a session) and `authorization`. */
export function sign(input: SignInput): Record<string, string> {
  const date = amzDate(input.now ?? new Date());
  const day = date.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v;
  headers.host = input.host;
  headers['x-amz-date'] = date;
  headers['x-amz-content-sha256'] = input.payloadHash;
  if (input.sessionToken) headers['x-amz-security-token'] = input.sessionToken;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]!.trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [input.method.toUpperCase(), input.path, canonicalQuery(input.query), canonicalHeaders, signedHeaders, input.payloadHash].join('\n');

  const scope = `${day}/${input.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(input.secretAccessKey, day, input.region, 's3')).update(toSign).digest('hex');

  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}
