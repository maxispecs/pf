import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';

/**
 * How the pulpfixer service app is signed. macOS keeps a permission (Automation for Chrome, Login Items) against the
 * app's code signature. An ad hoc signature has no certificate behind it, so a rebuilt app cannot be matched to the
 * entry the old one left: System Settings still shows the permission on, and the app is refused. Signing every build
 * with the same certificate (the way a vendor's releases share one Developer ID) keeps the match, so pf makes a
 * self-signed code signing certificate once and signs with that. `codesign` only accepts a certificate macOS trusts,
 * and changing trust always needs an authorization (Touch ID or the password): that is the one prompt, and it is
 * asked by a small helper named `pulpfixer` (`TRUST_HELPER_SOURCE`), not by `/usr/bin/security`. The key lives in a
 * keychain of its own (`signingKeychain`, empty password, 0700 folder) and not in the login keychain, so signing never
 * asks for the login password. Nothing here reads or prints key material: it is in a 0700 temp folder for the length
 * of one import and in that keychain after it.
 */

/** The common name of the certificate pf makes. */
export const IDENTITY_NAME = 'pulpfixer service (local)';
/** Part of the service's build stamp: raise it when the way the app is signed changes, so installed apps are rebuilt. */
export const SIGN_SCHEME = 'local-cert-1';
/** The `openssl` that macOS ships (LibreSSL): its `pkcs12` files are the ones `security import` reads on every macOS. */
export const OPENSSL = '/usr/bin/openssl';
const CODESIGN = '/usr/bin/codesign';
const SECURITY = '/usr/bin/security';

export type SigningKind = 'local' | 'custom' | 'adhoc';

export interface Identity {
  /** SHA-1 of the certificate, 40 hex digits, uppercase. */
  hash: string;
  name: string;
  /** The keychain file it lives in when it is not in the search list (pf's own `signingKeychain`); `codesign --keychain` names it. */
  keychain?: string;
}

export interface Signing {
  kind: SigningKind;
  identity?: Identity;
}

/** Parse `security find-identity -v -p codesigning`: lines like `  1) 0123...ABCD "name" (CSSMERR_...)`. */
export function parseIdentities(text: string): Identity[] {
  const found: Identity[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"/.exec(line);
    if (m) found.push({ hash: m[1]!.toUpperCase(), name: m[2]! });
  }
  return found;
}

/**
 * Pick the identity to sign with from the valid ones: `override` (`PF_SIGN_IDENTITY`: a name or a hash, e.g. a
 * Developer ID) wins and is `custom`; else the certificate pf made is `local`. Null when there is none.
 */
export function pickIdentity(identities: Identity[], override?: string): { kind: 'local' | 'custom'; identity: Identity } | null {
  const wanted = override?.trim();
  if (wanted) {
    const hit = identities.find((i) => i.hash === wanted.toUpperCase() || i.name === wanted);
    return hit ? { kind: 'custom', identity: hit } : null;
  }
  const local = identities.find((i) => i.name === IDENTITY_NAME);
  return local ? { kind: 'local', identity: local } : null;
}

/**
 * The designated requirement of a build signed with the local certificate: the app's identifier and that one
 * certificate, so it is the same for every build and no other code with the identifier matches it.
 */
export function signRequirement(label: string, certHash: string): string {
  return `designated => identifier "${label}" and certificate leaf = H"${certHash.toLowerCase()}"`;
}

/** Does a `codesign -d -r-` line name this certificate? (The tool prints the hash in lowercase.) */
export function requirementHasCertificate(requirement: string, certHash: string): boolean {
  return requirement.toLowerCase().includes(`h"${certHash.toLowerCase()}"`);
}

/** The `codesign` command for one build. A custom identity keeps codesign's own requirement (a Developer ID has a stable one). */
export function codesignArgv(label: string, signing: Signing, requirement: string, target: string): string[] {
  const argv = ['codesign', '--force', '--sign', signing.identity?.hash ?? '-', '--identifier', label];
  if (signing.identity?.keychain) argv.push('--keychain', signing.identity.keychain);
  if (signing.kind === 'local' || signing.kind === 'adhoc') argv.push('--requirements', `=${requirement}`);
  argv.push(target);
  return argv;
}

/** Forget the Automation grants macOS holds for the app (per user; no admin rights). */
export function tccResetArgv(label: string): string[] {
  return ['tccutil', 'reset', 'AppleEvents', label];
}

/**
 * Should the Automation entry be reset before the rebuilt app is loaded? An ad hoc build is a new binary each time
 * (the entry no longer matches, though Settings shows it on), so always; a certificate-signed build matches the old
 * entry when the requirement is the same, so only when it changed (the switch from ad hoc, a new certificate).
 */
export function shouldResetPermissions(opts: { kind: SigningKind; hadApp: boolean; oldRequirement: string; newRequirement: string }): boolean {
  if (opts.kind === 'adhoc') return true;
  if (!opts.hadApp) return false;
  return opts.oldRequirement !== opts.newRequirement;
}

/**
 * After a rebuild, should the new app re-check Chrome Automation? Only when the Chrome category is on and this build
 * replaced an existing helper. A refresh that keeps the executable, and a first install, do not: a Don't Allow stays
 * until a later rebuild. The requirement text can be unchanged while macOS still refuses the new binary.
 */
export function shouldAskAutomation(opts: { chrome: boolean; replaced: boolean }): boolean {
  return opts.chrome && opts.replaced;
}

export type SigningPlan = 'use' | 'create' | 'adhoc';

/** What to do about the identity: use the one that exists, create it (a terminal and not turned off), or fall back to ad hoc. */
export function planSigning(opts: { found: boolean; canCreate: boolean; override?: string }): SigningPlan {
  if (opts.found) return 'use';
  if (opts.override?.trim()) return 'adhoc'; // a named identity that is not there is never replaced by a made one
  return opts.canCreate ? 'create' : 'adhoc';
}

/** The `[req]` config that makes a code signing certificate (`openssl req -x509 -config`). */
export function opensslConfig(): string {
  return `[req]
distinguished_name = dn
x509_extensions = ext
prompt = no

[dn]
CN = ${IDENTITY_NAME}

[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
`;
}

/** SHA-1 (uppercase hex) of the DER certificate inside a PEM text. */
export function pemCertHash(pem: string): string {
  const body = pem
    .split('\n')
    .filter((l) => l && !l.startsWith('-----'))
    .join('');
  return createHash('sha1').update(Buffer.from(body, 'base64')).digest('hex').toUpperCase();
}

export interface Exec {
  (argv: string[], opts?: { env?: NodeJS.ProcessEnv; timeout?: number }): { ok: boolean; stdout: string; stderr: string };
}

const run: Exec = (argv, opts = {}) => {
  try {
    const r = spawnSync(argv[0]!, argv.slice(1), {
      encoding: 'utf8',
      timeout: opts.timeout ?? 30_000,
      env: { ...process.env, ...(opts.env ?? {}), NO_COLOR: '1' },
    });
    return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } catch (e) {
    return { ok: false, stdout: '', stderr: String(e) };
  }
};

/** pf's own keychain for the signing key (`~/.pf/service/signing.keychain-db`): an empty password, so signing never prompts. */
export function signingKeychain(): string {
  return path.join(pfHome(), 'service', 'signing.keychain-db');
}

/** The valid code signing identities in the search list, or in one keychain file. */
export function listIdentities(exec: Exec = run, keychain?: string): Identity[] {
  const argv = [SECURITY, 'find-identity', '-v', '-p', 'codesigning'];
  if (keychain) argv.push(keychain);
  const r = exec(argv, { timeout: 20_000 });
  if (!r.ok) return [];
  const found = parseIdentities(r.stdout);
  return keychain ? found.map((i) => ({ ...i, keychain })) : found;
}

/** pf's own keychain first, then the search list (a Developer ID, or a certificate an earlier pf put in the login keychain). */
export function allIdentities(exec: Exec = run, keychain: string = signingKeychain()): Identity[] {
  const own = fs.existsSync(keychain) ? listIdentities(exec, keychain) : [];
  const seen = new Set(own.map((i) => i.hash));
  return [...own, ...listIdentities(exec).filter((i) => !seen.has(i.hash))];
}

/** The identity to sign with, or null: `PF_SIGN_IDENTITY` or the certificate pf made. */
export function findIdentity(
  exec: Exec = run,
  env: NodeJS.ProcessEnv = process.env,
  keychain: string = signingKeychain(),
): { kind: 'local' | 'custom'; identity: Identity } | null {
  return pickIdentity(allIdentities(exec, keychain), env.PF_SIGN_IDENTITY);
}

/** The user's keychain search list (`security list-keychains -d user`), as file paths. */
export function userKeychains(exec: Exec = run): string[] {
  const r = exec([SECURITY, 'list-keychains', '-d', 'user'], { timeout: 20_000 });
  if (!r.ok) return [];
  return r.stdout
    .split('\n')
    .map((l) => /^\s*"(.*)"\s*$/.exec(l)?.[1])
    .filter((l): l is string => !!l);
}

/**
 * Run `fn` with pf's keychain in the user's search list, then put the list back as it was. `codesign --sign <hash>`
 * only finds an identity in the search list (`--keychain` does not widen it), and a lasting change to the list is
 * more than pf should make. An identity in the search list already (`keychain` unset) needs nothing.
 */
export function withSigningKeychain<T>(identity: Identity | undefined, fn: () => T, exec: Exec = run): T {
  const kc = identity?.keychain;
  if (!kc) return fn();
  exec([SECURITY, 'unlock-keychain', '-p', '', kc], { timeout: 20_000 });
  const before = userKeychains(exec);
  if (before.includes(kc)) return fn();
  const set = exec([SECURITY, 'list-keychains', '-d', 'user', '-s', ...before, kc], { timeout: 20_000 });
  try {
    return fn();
  } finally {
    if (set.ok && before.length) exec([SECURITY, 'list-keychains', '-d', 'user', '-s', ...before], { timeout: 20_000 });
  }
}

/** Where the last failed attempt to make or use the certificate is noted, so `pf update` does not ask again every time. */
export function signingFailurePath(): string {
  return path.join(pfHome(), 'service', 'signing-failure.json');
}

export const SIGNING_RETRY_MS = 24 * 60 * 60 * 1000;

export function recordSigningFailure(reason: string, file: string = signingFailurePath()): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), reason: reason.slice(0, 300) }) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // a note that cannot be written only means the next update tries again
  }
}

export function clearSigningFailure(file: string = signingFailurePath()): void {
  fs.rmSync(file, { force: true });
}

/** Did an attempt fail in the last `SIGNING_RETRY_MS`? (Then an update does not try on its own; `pf service sign` always does.) */
export function recentSigningFailure(now: number = Date.now(), file: string = signingFailurePath()): boolean {
  try {
    const at = (JSON.parse(fs.readFileSync(file, 'utf8')) as { at?: number }).at;
    return typeof at === 'number' && now - at < SIGNING_RETRY_MS;
  } catch {
    return false;
  }
}

export type CreateResult = { ok: true; identity: Identity } | { ok: false; reason: string };

const tail = (s: string): string => s.trim().split('\n').slice(-3).join(' ').slice(0, 300);

/** The DER bytes of the certificate inside a PEM text. */
export function pemToDer(pem: string): Buffer {
  return Buffer.from(
    pem
      .split('\n')
      .filter((l) => l && !l.startsWith('-----'))
      .join(''),
    'base64',
  );
}

/**
 * The trust helper: a few lines of Swift that ask macOS to trust one certificate for code signing (user trust
 * domain). pf compiles it with `swiftc` into an executable called `pulpfixer`, so the authorization dialog says
 * "pulpfixer wants to make changes" instead of naming `security`. Exit 3 is "the user cancelled".
 */
export const TRUST_HELPER_SOURCE = `import Foundation
import Security

func fail(_ message: String, _ code: Int32) -> Never {
    FileHandle.standardError.write(Data((message + "\\n").utf8))
    exit(code)
}

guard CommandLine.arguments.count == 2, let der = FileManager.default.contents(atPath: CommandLine.arguments[1]) else {
    fail("usage: pulpfixer <certificate.der>", 2)
}
guard let cert = SecCertificateCreateWithData(nil, der as CFData) else { fail("not a certificate", 2) }
guard let policy = SecPolicyCreateWithProperties(kSecPolicyAppleCodeSigning, nil) else { fail("no code signing policy", 1) }
let settings: [[String: Any]] = [[
    kSecTrustSettingsPolicy as String: policy,
    kSecTrustSettingsResult as String: NSNumber(value: SecTrustSettingsResult.trustRoot.rawValue),
]]
let status = SecTrustSettingsSetTrustSettings(cert, .user, settings as CFTypeRef)
if status == errAuthorizationCanceled || status == -128 { fail("cancelled", 3) }
if status != errSecSuccess { fail("SecTrustSettingsSetTrustSettings failed: \\(status)", 1) }
`;

/**
 * Trust the certificate for code signing. The helper (named `pulpfixer`) asks; when it cannot be compiled or fails
 * for another reason than the user cancelling, `security add-trusted-cert` does the same under its own name.
 */
export function trustCertificate(certPem: string, certFile: string, dir: string, exec: Exec = run): { ok: true } | { ok: false; reason: string } {
  const der = path.join(dir, 'cert.der');
  const source = path.join(dir, 'trust.swift');
  const helper = path.join(dir, 'pulpfixer');
  fs.writeFileSync(der, pemToDer(certPem), { mode: 0o600 });
  fs.writeFileSync(source, TRUST_HELPER_SOURCE, { mode: 0o600 });
  const built = exec(['swiftc', '-O', '-o', helper, source, '-framework', 'Security'], { timeout: 120_000 });
  if (built.ok) {
    const r = exec([helper, der], { timeout: 180_000 });
    if (r.ok) return { ok: true };
    if (/cancelled/.test(r.stderr)) return { ok: false, reason: 'authorization was cancelled' };
  }
  const r = exec([SECURITY, 'add-trusted-cert', '-p', 'codeSign', certFile], { timeout: 180_000 });
  return r.ok ? { ok: true } : { ok: false, reason: tail(r.stderr) || 'authorization was cancelled' };
}

/**
 * Make the certificate: `openssl` makes a key and a 10 year self-signed code signing certificate in a private temp
 * folder; `security` puts them into pf's own keychain (created with an empty password, `codesign` allowed to use the
 * key without a prompt: `set-key-partition-list`); `trustCertificate` is the one step macOS asks Touch ID or the
 * password for. An old keychain of pf's is replaced. The temp folder is removed whatever happens, and a keychain
 * whose certificate could not be trusted is deleted again.
 */
export function createIdentity(
  exec: Exec = run,
  keychain: string = signingKeychain(),
  trust: typeof trustCertificate = trustCertificate,
): CreateResult {
  if (process.platform !== 'darwin') return { ok: false, reason: 'macOS only' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-sign-'));
  fs.chmodSync(dir, 0o700);
  const dropKeychain = (): void => {
    exec([SECURITY, 'delete-keychain', keychain], { timeout: 30_000 });
    fs.rmSync(keychain, { force: true });
  };
  try {
    const cfg = path.join(dir, 'req.cnf');
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    const p12 = path.join(dir, 'id.p12');
    fs.writeFileSync(cfg, opensslConfig(), { mode: 0o600 });
    const made = exec([OPENSSL, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '3650', '-config', cfg]);
    if (!made.ok) return { ok: false, reason: `openssl could not make the certificate: ${tail(made.stderr)}` };
    const pass = randomBytes(18).toString('hex');
    const packed = exec([OPENSSL, 'pkcs12', '-export', '-inkey', key, '-in', cert, '-name', IDENTITY_NAME, '-out', p12, '-passout', 'env:PF_P12_PASS'], {
      env: { PF_P12_PASS: pass },
    });
    if (!packed.ok) return { ok: false, reason: `openssl could not pack the certificate: ${tail(packed.stderr)}` };
    const pem = fs.readFileSync(cert, 'utf8');
    const hash = pemCertHash(pem);

    fs.mkdirSync(path.dirname(keychain), { recursive: true, mode: 0o700 });
    if (fs.existsSync(keychain)) dropKeychain();
    const step = (argv: string[], what: string, timeout = 60_000): string | null => {
      const r = exec(argv, { timeout });
      return r.ok ? null : `${what}: ${tail(r.stderr)}`;
    };
    // the passphrase only protects a file that is deleted a moment later; the keychain's own password is empty
    const failed =
      step([SECURITY, 'create-keychain', '-p', '', keychain], 'could not create the signing keychain') ??
      step([SECURITY, 'set-keychain-settings', keychain], 'could not set up the signing keychain') ??
      step([SECURITY, 'unlock-keychain', '-p', '', keychain], 'could not unlock the signing keychain') ??
      step([SECURITY, 'import', p12, '-k', keychain, '-P', pass, '-T', CODESIGN], 'the keychain refused the certificate') ??
      step([SECURITY, 'set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', '', keychain], 'could not let codesign use the key');
    if (failed) {
      dropKeychain();
      return { ok: false, reason: failed };
    }
    const trusted = trust(pem, cert, dir, exec);
    if (!trusted.ok) {
      dropKeychain();
      return { ok: false, reason: `the certificate was not trusted (${trusted.reason})` };
    }
    const identity = listIdentities(exec, keychain).find((i) => i.hash === hash);
    if (!identity) {
      dropKeychain();
      return { ok: false, reason: 'the certificate was imported but macOS does not list it as a valid signing identity' };
    }
    return { ok: true, identity };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
