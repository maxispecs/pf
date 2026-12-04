import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { encodeFrame, FrameReader, MAX_OUT } from '../src/host/framing.ts';
import { BridgeHost, MAX_PENDING, parseClientRequest } from '../src/host/relay.ts';

/** A short folder: a Unix socket path is limited to about 100 bytes (macOS's tmpdir is already long). */
const tmpRun = (): string => path.join(fs.mkdtempSync('/tmp/pfb-'), 'run');

/** One request to a socket: write a line, read the answer line. */
function ask(file: string, line: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(file);
    let buf = '';
    s.on('connect', () => s.write(line));
    s.on('data', (d) => (buf += d.toString('utf8')));
    s.on('error', reject);
    s.on('close', () => {
      try {
        resolve(JSON.parse(buf.trim()));
      } catch {
        reject(new Error(`no JSON answer: ${JSON.stringify(buf)}`));
      }
    });
  });
}

/** A host wired to a fake extension that answers what `answer` returns (undefined = never answers). */
async function started(answer: (m: { id: number; op: string }) => unknown, opts: { timeoutMs?: number } = {}) {
  const dir = tmpRun();
  const sent: unknown[] = [];
  const host: BridgeHost = new BridgeHost({
    dir,
    token: 'abc123def456',
    timeoutMs: opts.timeoutMs,
    send: (m) => {
      sent.push(m);
      const x = m as { id?: number; op: string };
      if (typeof x.id === 'number') {
        const reply = answer(x as { id: number; op: string });
        if (reply !== undefined) setImmediate(() => void host.onExtensionMessage({ id: x.id, ...(reply as object) }));
      }
    },
  });
  await host.onExtensionMessage({ op: 'hello', protocol: 1, version: '1.0.0' });
  return { host, dir, sent, file: host.socketPath! };
}

test('frames: a 4-byte length then JSON, split across chunks, several in one chunk', () => {
  const a = encodeFrame({ op: 'hello' });
  const b = encodeFrame({ id: 1 });
  assert.equal(a.readUInt32LE(0), a.length - 4);
  const reader = new FrameReader();
  const joined = Buffer.concat([a, b]);
  assert.deepEqual(reader.push(joined.subarray(0, 3)), []);
  assert.deepEqual(reader.push(joined.subarray(3, a.length + 2)), [{ op: 'hello' }]);
  assert.deepEqual(reader.push(joined.subarray(a.length + 2)), [{ id: 1 }]);
});

test('frames: oversize and invalid input are errors, an oversize message is refused', () => {
  const big = Buffer.alloc(4);
  big.writeUInt32LE(40 * 1024 * 1024, 0);
  assert.throws(() => new FrameReader().push(big), /too large/);
  assert.throws(() => new FrameReader().push(Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.from('{x}')])), /not valid JSON/);
  assert.throws(() => encodeFrame({ text: 'x'.repeat(MAX_OUT) }), /1 MiB/);
});

test('parseClientRequest passes only the fixed operations with digit ids', () => {
  assert.deepEqual(parseClientRequest('{"op":"info"}'), { op: 'info' });
  assert.deepEqual(parseClientRequest('{"op":"list"}'), { op: 'list' });
  assert.deepEqual(parseClientRequest('{"op":"focus","window":"4","tab":"8","x":1}'), { op: 'focus', window: '4', tab: '8' });
  for (const bad of ['', 'nope', '[]', 'null', '{"op":"exec","cmd":"id"}', '{"op":"focus"}', '{"op":"focus","window":"a"}', '{"op":"focus","window":"1","tab":"-2"}', '{"op":"focus","window":1}']) {
    assert.ok('error' in parseClientRequest(bad), bad);
  }
});

test('hello opens a 0600 socket in a 0700 folder and says so; closing removes it', async () => {
  const { host, dir, sent, file } = await started(() => ({ ok: true }));
  assert.deepEqual(sent[0], { op: 'hello', ok: true, protocol: 1 });
  assert.equal(path.basename(file), 'abc123def456.sock');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  host.close();
  assert.ok(!fs.existsSync(file));
  host.close(); // twice is fine
});

test('hello with another protocol or an unusable folder is refused, not a crash', async () => {
  const sent: unknown[] = [];
  const host = new BridgeHost({ dir: tmpRun(), send: (m) => void sent.push(m) });
  await host.onExtensionMessage({ op: 'hello', protocol: 2 });
  assert.deepEqual((sent[0] as { ok: boolean }).ok, false);
  assert.match((sent[0] as { error: string }).error, /protocol 2/);
  assert.equal(host.socketPath, null);

  const long = new BridgeHost({ dir: path.join('/tmp', 'x'.repeat(120)), send: (m) => void sent.push(m) });
  await long.onExtensionMessage({ op: 'hello', protocol: 1 });
  assert.match((sent[1] as { error: string }).error, /longer than a Unix socket allows/);
  assert.equal(long.socketPath, null);
});

test('info is answered by the host itself', async () => {
  const { host, sent, file } = await started(() => ({ ok: true }));
  const reply = (await ask(file, '{"op":"info"}\n')) as { ok: boolean; protocol: number; version: string; pid: number };
  assert.deepEqual({ ok: reply.ok, protocol: reply.protocol, version: reply.version, pid: reply.pid }, { ok: true, protocol: 1, version: '1.0.0', pid: process.pid });
  assert.equal(sent.length, 1, 'only the hello went to the extension');
  host.close();
});

test('list and focus go to the extension and its answer comes back without the id', async () => {
  const { host, sent, file } = await started((m) => (m.op === 'list' ? { ok: true, protocol: 1, windows: [{ id: '1' }] } : { ok: true, protocol: 1 }));
  assert.deepEqual(await ask(file, '{"op":"list"}\n'), { ok: true, protocol: 1, windows: [{ id: '1' }] });
  assert.deepEqual(await ask(file, '{"op":"focus","window":"4","tab":"8"}\n'), { ok: true, protocol: 1 });
  assert.deepEqual(sent.slice(1), [{ id: 1, op: 'list' }, { id: 2, op: 'focus', window: '4', tab: '8' }]);
  host.close();
});

test('a bad request never reaches the extension', async () => {
  const { host, sent, file } = await started(() => ({ ok: true }));
  for (const line of ['{"op":"eval","code":"1"}\n', 'garbage\n', '{"op":"focus","window":"../x"}\n']) {
    const reply = (await ask(file, line)) as { ok: boolean; error: string };
    assert.deepEqual({ ok: reply.ok, error: reply.error }, { ok: false, error: 'bad-request' });
  }
  assert.equal(sent.length, 1);
  host.close();
});

test('a long line without a newline is refused', async () => {
  const { host, file } = await started(() => ({ ok: true }));
  const reply = (await ask(file, 'x'.repeat(5000))) as { error: string };
  assert.equal(reply.error, 'too-large');
  host.close();
});

test('an extension that does not answer times out', async () => {
  const { host, file } = await started(() => undefined, { timeoutMs: 50 });
  const reply = (await ask(file, '{"op":"list"}\n')) as { ok: boolean; error: string };
  assert.deepEqual({ ok: reply.ok, error: reply.error }, { ok: false, error: 'timeout' });
  host.close();
});

test('too many requests in flight are refused, and closing fails the ones waiting', async () => {
  const { host, file } = await started(() => undefined, { timeoutMs: 10_000 });
  const waiting = Array.from({ length: MAX_PENDING }, () => ask(file, '{"op":"list"}\n'));
  await new Promise((r) => setTimeout(r, 100));
  const refused = (await ask(file, '{"op":"list"}\n')) as { error: string };
  assert.equal(refused.error, 'busy');
  host.close();
  for (const w of await Promise.all(waiting)) assert.equal((w as { error: string }).error, 'closed');
});

test('the process: hello on stdin opens the socket, a request round-trips through stdout, ending stdin removes it', async () => {
  const dir = tmpRun();
  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve(import.meta.dirname, '..', 'src', 'host', 'main.ts'), dir], { stdio: ['pipe', 'pipe', 'inherit'] });
  const reader = new FrameReader();
  const inbox: unknown[] = [];
  const waiters: Array<() => void> = [];
  child.stdout.on('data', (chunk: Buffer) => {
    inbox.push(...reader.push(chunk));
    waiters.splice(0).forEach((w) => w());
  });
  const next = async (): Promise<unknown> => {
    while (!inbox.length) await new Promise<void>((r) => waiters.push(r));
    return inbox.shift();
  };
  try {
    child.stdin.write(encodeFrame({ op: 'hello', protocol: 1, version: '9.9.9' }));
    assert.deepEqual(await next(), { op: 'hello', ok: true, protocol: 1 });
    const [name] = fs.readdirSync(dir);
    assert.match(name!, /^[0-9a-f]{12}\.sock$/);
    const file = path.join(dir, name!);

    const answer = ask(file, '{"op":"focus","window":"5"}\n');
    const forwarded = (await next()) as { id: number; op: string; window: string };
    assert.deepEqual({ op: forwarded.op, window: forwarded.window }, { op: 'focus', window: '5' });
    child.stdin.write(encodeFrame({ id: forwarded.id, ok: true, protocol: 1 }));
    assert.deepEqual(await answer, { ok: true, protocol: 1 });

    const closed = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    child.stdin.end();
    assert.equal(await closed, 0);
    assert.ok(!fs.existsSync(file), 'the socket is removed');
  } finally {
    child.kill();
  }
});

test('the process refuses a missing or relative folder', async () => {
  const code = await new Promise<number | null>((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', path.resolve(import.meta.dirname, '..', 'src', 'host', 'main.ts'), 'relative/dir'], { stdio: 'ignore' });
    c.on('exit', (x) => resolve(x));
  });
  assert.equal(code, 2);
});
