import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  IDENTITY_NAME,
  OPENSSL,
  codesignArgv,
  createIdentity,
  opensslConfig,
  parseIdentities,
  pemCertHash,
  pickIdentity,
  planSigning,
  requirementHasCertificate,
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

test('createIdentity runs openssl, imports, trusts, and removes its temp folder; a failed trust deletes the import', { skip: process.platform !== 'darwin' }, () => {
  const calls: string[][] = [];
  let tmpDir = '';
  const fakePem = `-----BEGIN CERTIFICATE-----\n${Buffer.from('fake certificate bytes').toString('base64')}\n-----END CERTIFICATE-----\n`;
  const exec = (trustOk: boolean): Exec => (argv) => {
    calls.push(argv);
    if (argv[0] === OPENSSL && argv[1] === 'req') {
      const out = argv[argv.indexOf('-out') + 1]!;
      tmpDir = path.dirname(out);
      fs.writeFileSync(out, fakePem);
      return { ok: true, stdout: '', stderr: '' };
    }
    if (argv[1] === 'add-trusted-cert') return { ok: trustOk, stdout: '', stderr: trustOk ? '' : 'cancelled' };
    if (argv[1] === 'find-identity') return { ok: true, stdout: `  1) ${pemCertHash(fakePem)} "${IDENTITY_NAME}"\n`, stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };

  const good = createIdentity(exec(true), '/tmp/login.keychain-db');
  assert.ok(good.ok);
  assert.equal(good.ok && good.identity.hash, pemCertHash(fakePem));
  assert.ok(!fs.existsSync(tmpDir), 'temp folder removed');
  const names = calls.map((c) => c.slice(0, 2).join(' '));
  assert.ok(names.includes(`${OPENSSL} req`) && names.includes(`${OPENSSL} pkcs12`));
  const imp = calls.find((c) => c[1] === 'import')!;
  assert.ok(imp.includes('-T') && imp.includes('/usr/bin/codesign'));
  const pkcs = calls.find((c) => c[1] === 'pkcs12')!;
  assert.ok(pkcs.includes('env:PF_P12_PASS'), 'the passphrase is not an openssl argument');
  assert.ok(calls.some((c) => c[1] === 'add-trusted-cert' && c.includes('codeSign')));

  calls.length = 0;
  const bad = createIdentity(exec(false), '/tmp/login.keychain-db');
  assert.ok(!bad.ok);
  assert.ok(calls.some((c) => c[1] === 'delete-identity' && c.includes(pemCertHash(fakePem))));
  assert.ok(!fs.existsSync(tmpDir));
});
