/**
 * Chrome's native messaging framing: each message is a 4-byte little-endian length and then that many bytes of
 * UTF-8 JSON. The browser accepts at most 1 MiB from a host and sends at most 64 MiB to one (we take 32).
 */
export const MAX_IN = 32 * 1024 * 1024;
export const MAX_OUT = 1024 * 1024;

export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > MAX_OUT) throw new Error(`message of ${body.length} bytes is over the 1 MiB the browser accepts`);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Collects stdin chunks and hands back every complete message. Throws on an oversize frame or invalid JSON. */
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const messages: unknown[] = [];
    for (;;) {
      if (this.buffer.length < 4) break;
      const size = this.buffer.readUInt32LE(0);
      if (size > MAX_IN) throw new Error(`message of ${size} bytes is too large`);
      if (this.buffer.length < 4 + size) break;
      const text = this.buffer.subarray(4, 4 + size).toString('utf8');
      this.buffer = this.buffer.subarray(4 + size);
      try {
        messages.push(JSON.parse(text));
      } catch {
        throw new Error('message is not valid JSON');
      }
    }
    return messages;
  }
}
