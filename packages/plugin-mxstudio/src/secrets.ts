import { spawnSync } from 'node:child_process';
import { listenKeys } from '@pulpfixer/kit/ui/keys';
import { err } from '@pulpfixer/kit/ui/palette';
import { which } from '@pulpfixer/kit/util';
import { MxError } from './errors.js';

/**
 * Where a project's agent token comes from. The projects file holds only this reference, never the value:
 *   keychain  the OS keychain (macOS `security`, Linux `secret-tool`), entered once by `pf mx add`
 *   env       an environment variable, read each time
 *   prompt    asked each time (needs a terminal)
 */
export type SecretRef = { from: 'keychain' } | { from: 'env'; name: string } | { from: 'prompt' };

export const KEYCHAIN_SERVICE = 'pulpfixer-mxstudio';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `keychain`, `env:NAME` or `prompt` (the `--secret-from` flag) as a reference, or why it is not one. */
export function parseSecretRef(spec: string): SecretRef | string {
  const s = spec.trim();
  if (s === 'keychain' || s === 'prompt') return { from: s };
  const m = /^env:(.+)$/.exec(s);
  if (m) return ENV_NAME.test(m[1]!) ? { from: 'env', name: m[1]! } : `"${m[1]}" is not an environment variable name`;
  return `"${spec}" is not a secret source: use keychain, env:NAME or prompt`;
}

export function describeRef(ref: SecretRef): string {
  return ref.from === 'env' ? `env:${ref.name}` : ref.from;
}

/** Check a reference read from the projects file. */
export function isSecretRef(v: unknown): v is SecretRef {
  if (!v || typeof v !== 'object') return false;
  const r = v as { from?: unknown; name?: unknown };
  return r.from === 'keychain' || r.from === 'prompt' || (r.from === 'env' && typeof r.name === 'string' && ENV_NAME.test(r.name));
}

/** An OS keychain. The token never goes through argv: `security` and `secret-tool` read it themselves. */
export interface Keychain {
  label: string;
  available(): boolean;
  /** Ask for the token on the terminal and save it under `account`. Returns whether it was saved. */
  store(account: string): boolean;
  read(account: string): string | null;
  remove(account: string): void;
}

const macKeychain: Keychain = {
  label: 'macOS Keychain',
  available: () => which('security') !== null,
  store(account) {
    const r = spawnSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { stdio: 'inherit' });
    return r.status === 0;
  },
  read(account) {
    const r = spawnSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? r.stdout.replace(/\n$/, '') : null;
  },
  remove(account) {
    spawnSync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], { stdio: 'ignore' });
  },
};

const linuxKeychain: Keychain = {
  label: 'the Secret Service keyring',
  available: () => which('secret-tool') !== null,
  store(account) {
    const r = spawnSync('secret-tool', ['store', `--label=pulpfixer ${account}`, 'service', KEYCHAIN_SERVICE, 'account', account], { stdio: 'inherit' });
    return r.status === 0;
  },
  read(account) {
    const r = spawnSync('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 && r.stdout ? r.stdout.replace(/\n$/, '') : null;
  },
  remove(account) {
    spawnSync('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', account], { stdio: 'ignore' });
  },
};

let override: Keychain | null | undefined;

/** Replace the keychain (tests). `null` means none is available; `undefined` restores the real one. */
export function setKeychain(k: Keychain | null | undefined): void {
  override = k;
}

/** The keychain of this machine, or null (Windows, or the tool is missing). */
export function keychain(): Keychain | null {
  if (override !== undefined) return override;
  const k = process.platform === 'darwin' ? macKeychain : process.platform === 'linux' ? linuxKeychain : null;
  return k && k.available() ? k : null;
}

/** Read a line from the terminal without echoing it. Resolves null when cancelled or there is no terminal. */
export function askSecret(question: string): Promise<string | null> {
  const stream = process.stderr;
  if (!process.stdin.isTTY || !stream.isTTY) return Promise.resolve(null);
  const c = err();
  return new Promise((resolve) => {
    let value = '';
    stream.write(`${c.boldBrand('?')} ${c.bold(question)} ${c.dim('(hidden)')} `);
    const stop = listenKeys((str, key) => {
      if ((key.ctrl && key.name === 'c') || key.name === 'escape') {
        stop();
        stream.write('\n');
        return resolve(null);
      }
      if (key.name === 'return' || key.name === 'enter') {
        stop();
        stream.write('\n');
        return resolve(value);
      }
      if (key.name === 'backspace') value = value.slice(0, -1);
      else if (key.ctrl && key.name === 'u') value = '';
      else if (str && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(str)) value += str;
    });
  });
}

/**
 * The token a reference points to. Throws an `MxError` that says how to fix it.
 * The value is never included in the message.
 */
export async function resolveToken(project: string, ref: SecretRef): Promise<string> {
  let value: string | null;
  if (ref.from === 'env') {
    const v = process.env[ref.name];
    if (!v?.trim()) throw new MxError(`project "${project}" needs a token from $${ref.name}, which is not set`, `export ${ref.name}=mxa_...`);
    value = v.trim();
  } else if (ref.from === 'keychain') {
    const k = keychain();
    if (!k) throw new MxError(`project "${project}" keeps its token in the keychain, which is not available here`, `pf mx add ${project} --secret-from env:NAME`);
    value = k.read(project);
    if (value === null || value.trim() === '') throw new MxError(`project "${project}" has no token in ${k.label}`, `pf mx add ${project} --project <id> --secret-from keychain`);
    value = value.trim();
  } else {
    value = await askSecret(`Token for ${project}:`);
    if (value === null || value.trim() === '') throw new MxError(`project "${project}" asks for a token, and there is no terminal to ask on`, `pf mx add ${project} --secret-from env:NAME`);
    value = value.trim();
  }
  if (!value.startsWith('mxa_')) throw new MxError(`the token for "${project}" is not an MX Studio agent token`, 'create one under Project > Settings > Agents');
  return value;
}
