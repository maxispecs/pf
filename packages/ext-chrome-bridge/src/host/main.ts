/**
 * The native messaging host Chrome starts (through a small script pf writes) when the bridge extension opens its
 * port: `node chrome-bridge-host.mjs <absolute run folder>`. Reads framed messages on stdin, writes framed ones to
 * stdout, and ends when stdin closes (Chrome closed the port), removing its socket.
 */
import path from 'node:path';
import { encodeFrame, FrameReader } from './framing.ts';
import { BridgeHost } from './relay.ts';

const dir = process.argv[2];
if (!dir || !path.isAbsolute(dir)) {
  process.stderr.write('usage: chrome-bridge-host <absolute run folder>\n');
  process.exitCode = 2;
} else {
  const host = new BridgeHost({ dir, send: (message) => process.stdout.write(encodeFrame(message)) });
  const reader = new FrameReader();
  let chain: Promise<void> = Promise.resolve();
  const stop = (code: number): void => {
    host.close();
    process.exit(code);
  };
  process.stdin.on('data', (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = reader.push(chunk);
    } catch {
      stop(1);
      return;
    }
    for (const message of messages) chain = chain.then(() => host.onExtensionMessage(message)).catch(() => undefined);
  });
  process.stdin.on('end', () => stop(0));
  process.stdin.on('close', () => stop(0));
  process.on('SIGTERM', () => stop(0));
  process.on('SIGINT', () => stop(0));
}
