import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { amzDate, canonicalQuery, EMPTY_SHA256, sign, uriEncode } from '../src/sigv4.js';
import { checkBucket, checkKey, requestPath, resolveRegion, resolveTarget, S3Error } from '../src/target.js';
import { decodeXml, parseError, parseListing } from '../src/xml.js';

// AWS's documented example "GET Object" (Signature Version 4 header-based authentication for S3).
test('matches the AWS S3 GET Object example', () => {
  const h = sign({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: { range: 'bytes=0-9' },
    payloadHash: EMPTY_SHA256,
    region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(
    h.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

// AWS's documented example "GET Bucket (List Objects)" with a query string.
test('matches the AWS S3 list objects example (query string)', () => {
  const h = sign({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/',
    query: { 'max-keys': '2', prefix: 'J' },
    headers: {},
    payloadHash: EMPTY_SHA256,
    region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(h.authorization!, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
});

test('amzDate, uriEncode and canonicalQuery follow the AWS rules', () => {
  assert.equal(amzDate(new Date('2015-08-30T12:36:00Z')), '20150830T123600Z');
  assert.equal(uriEncode("a b/c!'()*~é"), 'a%20b%2Fc%21%27%28%29%2A~%C3%A9');
  assert.equal(uriEncode('a b/c', true), 'a%20b/c');
  assert.equal(canonicalQuery({ b: '2 x', a: '', 'list-type': '2' }), 'a=&b=2%20x&list-type=2');
  assert.equal(canonicalQuery(undefined), '');
});

test('a session token is sent and signed', () => {
  const h = sign({ method: 'GET', host: 'h', path: '/', headers: {}, payloadHash: EMPTY_SHA256, region: 'eu-west-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'x', sessionToken: 'TOKEN', now: new Date(0) });
  assert.equal(h['x-amz-security-token'], 'TOKEN');
  assert.match(h.authorization!, /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/);
});

test('listings: entities, url-encoded keys, folder markers and the next token', () => {
  const xml =
    '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;1</NextContinuationToken>' +
    '<Contents><Key>a+b/c%26d.csv</Key><Size>12</Size></Contents><Contents><Key>x/</Key><Size>0</Size></Contents></ListBucketResult>';
  const l = parseListing(xml);
  assert.equal(l.truncated, true);
  assert.equal(l.next, 'tok&1');
  assert.deepEqual(l.objects, [
    { key: 'a b/c&d.csv', size: 12 },
    { key: 'x/', size: 0 },
  ]);
  assert.equal(parseListing('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>').truncated, false);
});

test('errors and entities', () => {
  assert.deepEqual(parseError('<Error><Code>NoSuchKey</Code><Message>gone &lt;x&gt;</Message></Error>'), { code: 'NoSuchKey', message: 'gone <x>' });
  assert.equal(parseError('<html>bad gateway</html>'), undefined);
  assert.equal(decodeXml('&amp;&lt;&gt;&quot;&apos;&#65;&#x42;'), '&<>"\'AB');
});

test('buckets and keys are checked', () => {
  assert.equal(checkBucket('my-bucket.data'), 'my-bucket.data');
  for (const bad of ['UPPER', 'a', '-x-', 'a..b', '10.0.0.1', 'has space']) assert.throws(() => checkBucket(bad), S3Error, bad);
  assert.equal(checkKey('a/b c.csv'), 'a/b c.csv');
  assert.throws(() => checkKey(''), /empty/);
  assert.throws(() => checkKey('a\nb'), /control/);
  assert.throws(() => checkKey('x'.repeat(1025)), /longer/);
});

test('targets: virtual-hosted on AWS, path style for dots and custom endpoints, no clear text over the network', () => {
  const a = resolveTarget('data', 'eu-west-1');
  assert.deepEqual([a.host, a.pathStyle, requestPath(a, 'p/q r.csv')], ['data.s3.eu-west-1.amazonaws.com', false, '/p/q%20r.csv']);
  const dots = resolveTarget('my.data', 'us-east-1');
  assert.deepEqual([dots.host, dots.pathStyle, requestPath(dots, 'k')], ['s3.us-east-1.amazonaws.com', true, '/my.data/k']);
  assert.equal(resolveTarget('data', 'cn-north-1').host, 'data.s3.cn-north-1.amazonaws.com.cn');
  const local = resolveTarget('data', 'us-east-1', 'http://localhost:9000');
  assert.deepEqual([local.host, local.port, requestPath(local), local.protocol], ['localhost:9000', 9000, '/data/', 'http:']);
  assert.throws(() => resolveTarget('data', 'us-east-1', 'http://example.com'), /localhost/);
  assert.throws(() => resolveTarget('data', 'us-east-1', 'https://u:p@example.com'), /user or password/);
  assert.throws(() => resolveTarget('data', 'us-east-1', 'https://example.com/path'), /scheme, host and port/);
  assert.throws(() => resolveTarget('data', 'Not A Region'), /region/);
});

test('the region comes from the config, the environment, then the profile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3region-'));
  const configFile = path.join(dir, 'config');
  fs.writeFileSync(configFile, '[default]\nregion = us-west-2\n\n[profile staging]\nregion = eu-central-1\n');
  try {
    assert.equal(resolveRegion({ region: 'ap-south-1', env: {}, configFile }), 'ap-south-1');
    assert.equal(resolveRegion({ env: { AWS_REGION: 'eu-north-1' }, configFile }), 'eu-north-1');
    assert.equal(resolveRegion({ env: {}, configFile }), 'us-west-2');
    assert.equal(resolveRegion({ profile: 'staging', env: {}, configFile }), 'eu-central-1');
    assert.throws(() => resolveRegion({ profile: 'other', env: {}, configFile }), /no AWS region/);
    assert.throws(() => resolveRegion({ region: 'NOPE', env: {}, configFile }), /not a valid AWS region/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
