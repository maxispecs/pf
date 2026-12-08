import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { IoError } from '../errors.js';

/**
 * Anonymization keys. A key is 32 random bytes kept as hex in `pfHome()/io/keys/<name>.key` (folder 0700,
 * file 0600). It is the secret of the keyed rules: the same key gives the same fake for the same value, so
 * rows still join, and nobody without it can reproduce or reverse the fakes. A key is never printed: only a
 * fingerprint (the first 8 hex characters of its SHA-256) is.
 */

export const KEY_BYTES = 32;
const KEY_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const keysDir = (): string => path.join(pfHome(), 'io', 'keys');

export function checkKeyName(name: string): string {
  if (typeof name !== 'string' || !KEY_NAME.test(name)) {
    throw new IoError(`"${String(name)}" is not a key name: use lowercase letters, digits, dashes and underscores (at most 40, starting with a letter or digit)`);
  }
  return name;
}

/** The environment variable that stands in for a key file (CI): `acme-prod` is `PF_ANON_KEY_ACME_PROD`. */
export const keyEnvName = (name: string): string => `PF_ANON_KEY_${name.toUpperCase().replace(/-/g, '_')}`;

const keyFile = (name: string): string => path.join(keysDir(), `${checkKeyName(name)}.key`);

export const fingerprint = (key: Uint8Array): string => crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);

/** The bytes of a hex key, or why it is not one. */
export function parseKeyHex(text: string): Buffer | string {
  const hex = text.trim();
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return 'a key is hexadecimal text';
  if (hex.length < KEY_BYTES * 2) return `a key is at least ${KEY_BYTES} bytes (${KEY_BYTES * 2} hex characters)`;
  return Buffer.from(hex, 'hex');
}

function ensureDir(): string {
  const dir = keysDir();
  const parent = path.dirname(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(parent, 0o700);
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Write the key under a new name, atomically; an existing key is never replaced. */
function writeNew(name: string, key: Buffer): void {
  const dir = ensureDir();
  const target = keyFile(name);
  const tmp = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(tmp, target); // fails when the name exists: no clobber, and never half written
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new IoError(`the key "${name}" already exists`, `pf io key remove ${name}`);
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fs.chmodSync(target, 0o600);
}

/** Make a new random key. Returns its fingerprint. */
export function createKey(name: string): string {
  checkKeyName(name);
  const key = crypto.randomBytes(KEY_BYTES);
  writeNew(name, key);
  return fingerprint(key);
}

/** Save a key made elsewhere (the same key on another machine keeps the fakes the same). Returns its fingerprint. */
export function importKey(name: string, text: string): string {
  checkKeyName(name);
  const key = parseKeyHex(text);
  if (typeof key === 'string') throw new IoError(`the key to import is not valid: ${key}`);
  writeNew(name, key);
  return fingerprint(key);
}

/** The bytes of a key: the environment variable first, then the file. */
export function readKey(name: string): Buffer {
  checkKeyName(name);
  const missing = () => new IoError(`no anonymization key "${name}" (neither the file nor ${keyEnvName(name)})`, `pf io key create ${name}`);
  const fromEnv = process.env[keyEnvName(name)];
  let text: string | undefined = fromEnv;
  if (text === undefined || text.trim() === '') {
    try {
      text = fs.readFileSync(keyFile(name), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw missing();
      throw e;
    }
  }
  const key = parseKeyHex(text);
  if (typeof key === 'string') throw new IoError(`the key "${name}" is not valid: ${key}`);
  return key;
}

export interface KeyInfo {
  name: string;
  fingerprint: string;
  /** `file`, or `env` when the environment variable overrides the file. */
  source: 'file' | 'env';
}

export function listKeys(): KeyInfo[] {
  const names = new Set<string>();
  try {
    for (const f of fs.readdirSync(keysDir())) {
      const m = /^(.+)\.key$/.exec(f);
      if (m && KEY_NAME.test(m[1]!)) names.add(m[1]!);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const out: KeyInfo[] = [];
  for (const name of [...names].sort()) {
    try {
      out.push({ name, fingerprint: fingerprint(readKey(name)), source: process.env[keyEnvName(name)]?.trim() ? 'env' : 'file' });
    } catch {
      out.push({ name, fingerprint: '(unreadable)', source: 'file' });
    }
  }
  return out;
}

/** Delete a key file. Returns false when there was none. */
export function removeKey(name: string): boolean {
  const file = keyFile(name);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}
