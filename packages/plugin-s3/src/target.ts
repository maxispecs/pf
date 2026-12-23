import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkProfileName, parseIni } from './credentials.js';
import { uriEncode } from './sigv4.js';

/** A problem with an S3 configuration, request or answer. */
export class S3Error extends Error {
  /** The S3 error code (`NoSuchKey`, `AccessDenied`, ...) or one of ours (`InvalidBucket`, ...). */
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'S3Error';
    this.code = code;
    this.status = status;
  }
}

const REGION = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** The longest key S3 takes, in bytes. */
export const MAX_KEY_BYTES = 1024;

export function checkBucket(bucket: string): string {
  if (!BUCKET.test(bucket) || bucket.includes('..') || /^\d+\.\d+\.\d+\.\d+$/.test(bucket)) throw new S3Error('InvalidBucket', `"${bucket}" is not a valid bucket name`);
  return bucket;
}

export function checkKey(key: string, what = 'key'): string {
  if (key === '') throw new S3Error('InvalidKey', `the ${what} is empty`);
  if (Buffer.byteLength(key) > MAX_KEY_BYTES) throw new S3Error('InvalidKey', `the ${what} is longer than ${MAX_KEY_BYTES} bytes`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new S3Error('InvalidKey', `the ${what} has a control character`);
  return key;
}

/**
 * The region to sign for: the config, `AWS_REGION` / `AWS_DEFAULT_REGION`, then the profile's `region` in
 * `~/.aws/config`. There is no guessing beyond that: S3 refuses a request signed for the wrong region.
 */
export function resolveRegion(opts: { region?: string; profile?: string; env?: NodeJS.ProcessEnv; configFile?: string }): string {
  const env = opts.env ?? process.env;
  let region = opts.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  if (!region) {
    const profile = checkProfileName(opts.profile ?? env.AWS_PROFILE ?? 'default');
    const file = opts.configFile ?? env.AWS_CONFIG_FILE ?? path.join(os.homedir(), '.aws', 'config');
    try {
      const ini = parseIni(fs.readFileSync(file, 'utf8'));
      region = (ini[profile === 'default' ? 'default' : `profile ${profile}`] ?? ini[profile])?.region;
    } catch {
      // no config file: the error below says what to do
    }
  }
  if (!region) throw new S3Error('InvalidRegion', 'no AWS region: set region on the s3 end, AWS_REGION, or region in the profile (~/.aws/config)');
  if (!REGION.test(region)) throw new S3Error('InvalidRegion', `"${region}" is not a valid AWS region`);
  return region;
}

export interface Target {
  protocol: 'https:' | 'http:';
  /** What the `host` header holds (with the port when it is not the default). */
  host: string;
  hostname: string;
  port: number;
  bucket: string;
  /** `/bucket/key` (a custom endpoint, a bucket name with dots) instead of `bucket.host/key`. */
  pathStyle: boolean;
}

const isLoopback = (h: string): boolean => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';

/**
 * Where requests go. AWS gets the virtual-hosted address (`bucket.s3.<region>.amazonaws.com`); a bucket name
 * with dots would fail the certificate, so it and every custom endpoint (MinIO, a VPC endpoint) use path style.
 * Refuses anything that would send credentials in clear text or leak them in the URL.
 */
export function resolveTarget(bucket: string, region: string, endpoint?: string): Target {
  checkBucket(bucket);
  if (!REGION.test(region)) throw new S3Error('InvalidRegion', `"${region}" is not a valid AWS region`);
  if (!endpoint) {
    const base = `s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`;
    if (bucket.includes('.')) return { protocol: 'https:', host: base, hostname: base, port: 443, bucket, pathStyle: true };
    const hostname = `${bucket}.${base}`;
    return { protocol: 'https:', host: hostname, hostname, port: 443, bucket, pathStyle: false };
  }
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new S3Error('InvalidEndpoint', 'the endpoint is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new S3Error('InvalidEndpoint', 'the endpoint must be an https:// (or loopback http://) URL');
  if (u.username || u.password) throw new S3Error('InvalidEndpoint', 'the endpoint must not contain a user or password');
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new S3Error('InvalidEndpoint', 'the endpoint must be just a scheme, host and port');
  if (u.protocol === 'http:' && !isLoopback(u.hostname)) throw new S3Error('InvalidEndpoint', 'http:// endpoints are only allowed for localhost (credentials would travel in clear text)');
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  return { protocol: u.protocol, host: u.host, hostname: u.hostname.replace(/^\[|\]$/g, ''), port, bucket, pathStyle: true };
}

/** The encoded request path for an object (or the bucket itself when `key` is empty). */
export function requestPath(t: Target, key = ''): string {
  const k = key === '' ? '' : uriEncode(key, true);
  return t.pathStyle ? `/${t.bucket}/${k}` : `/${k}`;
}
