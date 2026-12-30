import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  IDENTITY_NAME,
  OPENSSL,
  TRUST_HELPER_SOURCE,
  allIdentities,
  findIdentity,
  trustCertificate,
  userKeychains,
  withSigningKeychain,
  recordSigningFailure,
  recentSigningFailure,
  clearSigningFailure,
  SIGNING_RETRY_MS,
  codesignArgv,
  createIdentity,
  opensslConfig,
  parseIdentities,
  pemCertHash,
  pickIdentity,
  planSigning,
  requirementHasCertificate,
  shouldAskAutomation,
  shouldResetPermissions,
  signRequirement,
  tccResetArgv,
  type Exec,
} from '../src/service/signing.js';
import { LABEL, SIGN_REQUIREMENT, binaryStamp } from '../src/service/install.js';

const HASH = '0123456789ABCDEF0123456789ABCDEF01234567';
const FIND = `  1) ${HASH} "${IDENTITY_NAME}"
  2) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Someone (TEAM123)"
     2 valid identities found
`;

test('parseIdentities reads find-identity lines and ignores the rest', () => {
  const found = parseIdentities(FIND);
  assert.deepEqual(found.map((i) => i.name), [IDENTITY_NAME, 'Developer ID Application: Someone (TEAM123)']);
  assert.equal(found[0]!.hash, HASH);
  assert.deepEqual(parseIdentities('     0 valid identities found\n'), []);
});

test('pickIdentity prefers the override (name or hash) and otherwise the pf certificate', () => {
  const ids = parseIdentities(FIND);
  assert.deepEqual(pickIdentity(ids)?.kind, 'local');
  assert.equal(pickIdentity(ids)?.identity.hash, HASH);
  assert.equal(pickIdentity(ids, 'Developer ID Application: Someone (TEAM123)')?.kind, 'custom');
  assert.equal(pickIdentity(ids, 'a'.repeat(40))?.identity.name, 'Developer ID Application: Someone (TEAM123)');
  assert.equal(pickIdentity(ids, 'nope'), null);
  assert.equal(pickIdentity([]), null);
});

test('the requirement names the app and the one certificate', () => {
  const req = signRequirement(LABEL, HASH);
  assert.equal(req, `designated => identifier "com.pulpfixer.service" and certificate leaf = H"${HASH.toLowerCase()}"`);
  assert.ok(requirementHasCertificate(`designated => identifier "x" and certificate leaf = H"${HASH.toUpperCase()}"`, HASH));
  assert.ok(!requirementHasCertificate(SIGN_REQUIREMENT, HASH));
});

test('codesignArgv: local keeps our requirement, custom uses the identity default, ad hoc signs with -', () => {
  const id = { hash: HASH, name: IDENTITY_NAME };
  const req = signRequirement(LABEL, HASH);
  assert.deepEqual(codesignArgv(LABEL, { kind: 'local', identity: id }, req, '/t.app'), [
    'codesign', '--force', '--sign', HASH, '--identifier', LABEL, '--requirements', `=${req}`, '/t.app',
  ]);
  assert.deepEqual(codesignArgv(LABEL, { kind: 'custom', identity: id }, req, '/t.app'), ['codesign', '--force', '--sign', HASH, '--identifier', LABEL, '/t.app']);
  assert.deepEqual(codesignArgv(LABEL, { kind: 'adhoc' }, SIGN_REQUIREMENT, '/t.app'), [
    'codesign', '--force', '--sign', '-', '--identifier', LABEL, '--requirements', `=${SIGN_REQUIREMENT}`, '/t.app',
  ]);
});

test('tccutil resets the Automation entry of the service only', () => {
  assert.deepEqual(tccResetArgv(LABEL), ['tccutil', 'reset', 'AppleEvents', 'com.pulpfixer.service']);
});

test('decision table: when permissions are reset', () => {
  const base = { hadApp: true, oldRequirement: 'a', newRequirement: 'a' };
  assert.equal(shouldResetPermissions({ ...base, kind: 'adhoc' }), true);
  assert.equal(shouldResetPermissions({ ...base, kind: 'adhoc', hadApp: false }), true);
  assert.equal(shouldResetPermissions({ ...base, kind: 'local' }), false);
  assert.equal(shouldResetPermissions({ ...base, kind: 'local', newRequirement: 'b' }), true);
  assert.equal(shouldResetPermissions({ ...base, kind: 'local', hadApp: false, newRequirement: 'b' }), false);
  assert.equal(shouldResetPermissions({ ...base, kind: 'custom' }), false);
});

test('decision table: the Chrome ask flag is only for a replaced helper with the category on', () => {
  assert.equal(shouldAskAutomation({ chrome: true, replaced: true }), true);
  assert.equal(shouldAskAutomation({ chrome: true, replaced: false }), false);
  assert.equal(shouldAskAutomation({ chrome: false, replaced: true }), false);
  assert.equal(shouldAskAutomation({ chrome: false, replaced: false }), false);
});

test('decision table: use, create or fall back to ad hoc', () => {
  assert.equal(planSigning({ found: true, canCreate: true }), 'use');
  assert.equal(planSigning({ found: true, canCreate: false }), 'use');
  assert.equal(planSigning({ found: false, canCreate: true }), 'create');
  assert.equal(planSigning({ found: false, canCreate: false }), 'adhoc');
  assert.equal(planSigning({ found: false, canCreate: true, override: 'My Identity' }), 'adhoc');
});

test('the signing scheme is part of the build stamp (so installed apps are signed again once)', () => {
  assert.ok(binaryStamp().length > 0);
});

const hasOpenssl = process.platform === 'darwin' && fs.existsSync(OPENSSL);

test('opensslConfig makes a code signing certificate that pemCertHash fingerprints', { skip: !hasOpenssl }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-sigtest-'));
  try {
    fs.writeFileSync(path.join(dir, 'req.cnf'), opensslConfig());
    const made = spawnSync(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '3650', '-config', path.join(dir, 'req.cnf')], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const pem = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
    const text = spawnSync(OPENSSL, ['x509', '-in', path.join(dir, 'c.pem'), '-noout', '-text', '-fingerprint', '-sha1'], { encoding: 'utf8' }).stdout;
    assert.match(text, /Code Signing/);
    assert.match(text, /CN\s*=\s*pulpfixer service \(local\)/);
    const fp = /SHA1 Fingerprint=([0-9A-F:]+)/i.exec(text)![1]!.replace(/:/g, '').toUpperCase();
    assert.equal(pemCertHash(pem), fp);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createIdentity: private keychain with an empty password, key usable by codesign, trust asked once; failures delete the keychain', { skip: process.platform !== 'darwin' }, () => {
  const calls: string[][] = [];
  let tmpDir = '';
  const kcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-kc-'));
  const keychain = path.join(kcDir, 'signing.keychain-db');
  const fakePem = `-----BEGIN CERTIFICATE-----\n${Buffer.from('fake certificate bytes').toString('base64')}\n-----END CERTIFICATE-----\n`;
  const exec: Exec = (argv) => {
    calls.push(argv);
    if (argv[0] === OPENSSL && argv[1] === 'req') {
      const out = argv[argv.indexOf('-out') + 1]!;
      tmpDir = path.dirname(out);
      fs.writeFileSync(out, fakePem);
    }
    if (argv[1] === 'create-keychain') fs.writeFileSync(keychain, '');
    if (argv[1] === 'find-identity') return { ok: true, stdout: `  1) ${pemCertHash(fakePem)} "${IDENTITY_NAME}"\n`, stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  try {
    let trusted = 0;
    const good = createIdentity(exec, keychain, () => (trusted++, { ok: true }));
    assert.ok(good.ok);
    assert.equal(trusted, 1);
    assert.equal(good.ok && good.identity.hash, pemCertHash(fakePem));
    assert.equal(good.ok && good.identity.keychain, keychain, 'the identity says which keychain holds it');
    assert.ok(!fs.existsSync(tmpDir), 'temp folder removed');
    const create = calls.find((c) => c[1] === 'create-keychain')!;
    assert.deepEqual(create.slice(1), ['create-keychain', '-p', '', keychain]);
    const imp = calls.find((c) => c[1] === 'import')!;
    assert.ok(imp.includes(keychain) && imp.includes('-T') && imp.includes('/usr/bin/codesign'));
    assert.ok(!imp.includes('login.keychain-db'), 'never the login keychain');
    const part = calls.find((c) => c[1] === 'set-key-partition-list')!;
    assert.ok(part.includes('apple-tool:,apple:') && part.includes(keychain));
    assert.ok(calls.find((c) => c[1] === 'pkcs12')!.includes('env:PF_P12_PASS'), 'the passphrase is not an openssl argument');
    const order = ['create-keychain', 'unlock-keychain', 'import', 'set-key-partition-list', 'find-identity'].map((n) => calls.findIndex((c) => c[1] === n));
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'steps run in order');

    calls.length = 0;
    const bad = createIdentity(exec, keychain, () => ({ ok: false, reason: 'authorization was cancelled' }));
    assert.ok(!bad.ok && /cancelled/.test(bad.reason));
    assert.ok(calls.some((c) => c[1] === 'delete-keychain' && c.includes(keychain)));
    assert.ok(!fs.existsSync(keychain) && !fs.existsSync(tmpDir));
  } finally {
    fs.rmSync(kcDir, { recursive: true, force: true });
  }
});

test('trustCertificate asks through the helper named pulpfixer and falls back to security only when it cannot', { skip: process.platform !== 'darwin' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-trust-'));
  const pem = `-----BEGIN CERTIFICATE-----\n${Buffer.from('x').toString('base64')}\n-----END CERTIFICATE-----\n`;
  try {
    assert.match(TRUST_HELPER_SOURCE, /SecTrustSettingsSetTrustSettings/);
    const run = (compileOk: boolean, helper: { ok: boolean; stderr: string }) => {
      const calls: string[][] = [];
      const r = trustCertificate(pem, '/c.pem', dir, (argv) => {
        calls.push(argv);
        if (argv[0] === 'swiftc') return { ok: compileOk, stdout: '', stderr: '' };
        if (path.basename(argv[0]!) === 'pulpfixer') return { ...helper, stdout: '' };
        return { ok: true, stdout: '', stderr: '' };
      });
      return { r, calls };
    };
    const ok = run(true, { ok: true, stderr: '' });
    assert.ok(ok.r.ok);
    assert.equal(path.basename(ok.calls[1]![0]!), 'pulpfixer');
    assert.ok(!ok.calls.some((c) => c[1] === 'add-trusted-cert'));
    const cancelled = run(true, { ok: false, stderr: 'cancelled' });
    assert.ok(!cancelled.r.ok);
    assert.ok(!cancelled.calls.some((c) => c[1] === 'add-trusted-cert'), 'a cancel does not open a second dialog');
    const noCompiler = run(false, { ok: true, stderr: '' });
    assert.ok(noCompiler.r.ok);
    assert.ok(noCompiler.calls.some((c) => c[1] === 'add-trusted-cert'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the identity in pf\'s keychain is signed with --keychain and found before the login keychain', () => {
  const id = { hash: HASH, name: IDENTITY_NAME, keychain: '/k/signing.keychain-db' };
  assert.ok(codesignArgv(LABEL, { kind: 'local', identity: id }, 'r', '/t.app').join(' ').includes('--keychain /k/signing.keychain-db'));
  const kc = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-kc2-'));
  const file = path.join(kc, 'signing.keychain-db');
  fs.writeFileSync(file, '');
  try {
    const exec: Exec = (argv) => ({
      ok: true,
      stdout: argv.includes(file) ? `  1) ${'B'.repeat(40)} "${IDENTITY_NAME}"\n` : `  1) ${HASH} "${IDENTITY_NAME}"\n`,
      stderr: '',
    });
    const all = allIdentities(exec, file);
    assert.equal(all[0]!.hash, 'B'.repeat(40));
    assert.equal(all[0]!.keychain, file);
    assert.equal(all[1]!.hash, HASH);
    assert.equal(findIdentity(exec, {}, file)?.identity.hash, 'B'.repeat(40));
    assert.equal(allIdentities(exec, path.join(kc, 'nope')).length, 1, 'no private keychain yet: the search list only');
  } finally {
    fs.rmSync(kc, { recursive: true, force: true });
  }
});

test('userKeychains parses the search list', () => {
  const exec: Exec = () => ({ ok: true, stdout: '    "/Users/w/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain"\n', stderr: '' });
  assert.deepEqual(userKeychains(exec), ['/Users/w/Library/Keychains/login.keychain-db', '/Library/Keychains/System.keychain']);
});

test('withSigningKeychain adds pf\'s keychain to the search list for the call only, and restores the list even on a throw', () => {
  const calls: string[][] = [];
  const exec: Exec = (argv) => {
    calls.push(argv);
    if (argv[1] === 'list-keychains' && !argv.includes('-s')) return { ok: true, stdout: '    "/login.keychain-db"\n', stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  const id = { hash: HASH, name: IDENTITY_NAME, keychain: '/k/signing.keychain-db' };
  let during: string[] | undefined;
  const got = withSigningKeychain(id, () => {
    during = calls.filter((c) => c.includes('-s')).map((c) => c.join(' '));
    return 42;
  }, exec);
  assert.equal(got, 42);
  assert.ok(during!.some((l) => l.endsWith('/login.keychain-db /k/signing.keychain-db')));
  assert.ok(calls.some((c) => c[1] === 'unlock-keychain' && c.includes('/k/signing.keychain-db')));
  const sets = calls.filter((c) => c.includes('-s'));
  assert.equal(sets.at(-1)!.at(-1), '/login.keychain-db', 'the list is put back');

  calls.length = 0;
  assert.throws(() => withSigningKeychain(id, () => { throw new Error('boom'); }, exec), /boom/);
  assert.equal(calls.filter((c) => c.includes('-s')).at(-1)!.at(-1), '/login.keychain-db');

  calls.length = 0;
  assert.equal(withSigningKeychain({ hash: HASH, name: 'x' }, () => 1, exec), 1);
  assert.equal(calls.length, 0, 'an identity already in the search list needs nothing');
});

test('a failed attempt is remembered for a day so an update does not ask again and again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-fail-'));
  const file = path.join(dir, 'service', 'signing-failure.json');
  try {
    assert.equal(recentSigningFailure(Date.now(), file), false);
    recordSigningFailure('cancelled', file);
    assert.equal(recentSigningFailure(Date.now(), file), true);
    assert.equal(recentSigningFailure(Date.now() + SIGNING_RETRY_MS + 1000, file), false);
    clearSigningFailure(file);
    assert.equal(recentSigningFailure(Date.now(), file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
