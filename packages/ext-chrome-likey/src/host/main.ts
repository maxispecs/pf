/**
 * The native messaging host Chrome starts (through a small script pf writes) when Likey hands over a save:
 * `node likey-host.mjs <state folder>`. Reads framed requests on stdin, answers each on stdout, and ends when
 * stdin closes. It only ever touches the state folder it was given.
 */
import path from 'node:path';
import { encodeFrame, FrameReader } from './framing.ts';
import { handleMessage } from './state.ts';

const dir = process.argv[2];
if (!dir || !path.isAbsolute(dir)) {
  process.stderr.write('usage: likey-host <absolute state folder>\n');
  process.exitCode = 2;
} else {
  const reader = new FrameReader();
  process.stdin.on('data', (chunk: Buffer) => {
    try {
      for (const message of reader.push(chunk)) process.stdout.write(encodeFrame(handleMessage(dir, message)));
    } catch (e) {
      process.stdout.write(encodeFrame({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      process.exitCode = 1;
      process.stdin.destroy();
    }
  });
}
