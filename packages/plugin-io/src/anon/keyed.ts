import crypto from 'node:crypto';

/** How a value is written down before it is hashed: the same value always gives the same text. */
export function canonical(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  return JSON.stringify(value) ?? String(value);
}

/**
 * Keyed hashing: `HMAC-SHA256(key, namespace NUL value)`. Without the key nobody can reproduce a fake or
 * check a guess; with it the same value gives the same output in every table and every run, so rows
 * still join. The namespace keeps unrelated uses apart (an email and a phone number never share a digest).
 */
export class Hasher {
  private readonly key: Buffer;

  constructor(key: Uint8Array) {
    this.key = Buffer.from(key);
  }

  /** 32 bytes. */
  digest(namespace: string, value: unknown): Buffer {
    return crypto.createHmac('sha256', this.key).update(namespace).update('\0').update(canonical(value)).digest();
  }

  /** As many bytes as asked, from the digest and a counter. The first 32 are `digest(namespace, value)` blocks. */
  stream(namespace: string, value: unknown, bytes: number): Buffer {
    const blocks: Buffer[] = [];
    for (let i = 0, have = 0; have < bytes; i++) {
      const block = crypto
        .createHmac('sha256', this.key)
        .update(namespace)
        .update('\0')
        .update(canonical(value))
        .update('\0')
        .update(String(i))
        .digest();
      blocks.push(block);
      have += block.length;
    }
    return Buffer.concat(blocks).subarray(0, bytes);
  }
}

/** One of `list`, chosen by the 4 bytes of `digest` at slot `slot` (0 to 7). */
export function pick<T>(list: readonly T[], digest: Buffer, slot: number): T {
  return list[digest.readUInt32BE((slot % 8) * 4) % list.length]!;
}

/** A whole number from 0 up to but not including `n`, from slot `slot` of the digest. */
export const below = (n: number, digest: Buffer, slot: number): number => digest.readUInt32BE((slot % 8) * 4) % n;
