/**
 * Just enough zip for `.xlsx`: a reader that finds entries through the central directory and inflates one
 * at a time (never extracting to disk, so a hostile entry name cannot reach a path), and a streaming
 * writer. No zip64, no encryption, no multi-disk archives: those are refused with a clear message.
 */
import fs from 'node:fs';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { ExcelError, messageOf } from './errors.js';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of `buf`, continuing from `crc` (the value a previous call returned, 0 to start). */
export function crc32(buf: Uint8Array, crc = 0): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const MAX_CENTRAL_DIRECTORY = 64 * 1024 * 1024;

async function readFully(fh: fs.promises.FileHandle, buf: Buffer, position: number, shown: string): Promise<void> {
  let done = 0;
  while (done < buf.length) {
    const { bytesRead } = await fh.read(buf, done, buf.length - done, position + done);
    if (bytesRead === 0) throw new ExcelError(`${shown} is damaged: it ends too early`);
    done += bytesRead;
  }
}

export class ZipReader {
  private readonly lower = new Map<string, ZipEntry>();

  private constructor(
    private readonly file: string,
    private readonly shown: string,
    private readonly entries: Map<string, ZipEntry>,
  ) {
    for (const e of entries.values()) if (!this.lower.has(e.name.toLowerCase())) this.lower.set(e.name.toLowerCase(), e);
  }

  static async open(file: string, shown = file): Promise<ZipReader> {
    const fh = await fs.promises.open(file, 'r');
    try {
      const { size } = await fh.stat();
      if (size < 22) throw new ExcelError(`${shown} is not a zip file (an .xlsx workbook is one)`);
      const tailLen = Math.min(size, 22 + 0xffff);
      const tail = Buffer.alloc(tailLen);
      await readFully(fh, tail, size - tailLen, shown);
      let at = -1;
      for (let i = tailLen - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) <= tailLen) {
          at = i;
          break;
        }
      }
      if (at < 0) throw new ExcelError(`${shown} is not a zip file (an .xlsx workbook is one)`);
      if ((at >= 20 && tail.readUInt32LE(at - 20) === SIG_ZIP64_LOCATOR) || tail.readUInt16LE(at + 10) === 0xffff || tail.readUInt32LE(at + 12) === 0xffffffff || tail.readUInt32LE(at + 16) === 0xffffffff) {
        throw new ExcelError(`${shown} uses zip64, which pf does not read`);
      }
      if (tail.readUInt16LE(at + 4) !== 0 || tail.readUInt16LE(at + 6) !== 0) throw new ExcelError(`${shown} is split over several files, which pf does not read`);
      const count = tail.readUInt16LE(at + 10);
      const cdSize = tail.readUInt32LE(at + 12);
      const cdOffset = tail.readUInt32LE(at + 16);
      if (cdSize > MAX_CENTRAL_DIRECTORY || cdOffset + cdSize > size) throw new ExcelError(`${shown} is damaged: its directory is out of range`);
      const cd = Buffer.alloc(cdSize);
      await readFully(fh, cd, cdOffset, shown);

      const entries = new Map<string, ZipEntry>();
      let p = 0;
      for (let n = 0; n < count; n++) {
        if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new ExcelError(`${shown} is damaged: its directory is broken`);
        const nameLen = cd.readUInt16LE(p + 28);
        const extraLen = cd.readUInt16LE(p + 30);
        const commentLen = cd.readUInt16LE(p + 32);
        if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw new ExcelError(`${shown} is damaged: its directory is broken`);
        const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
        const entry: ZipEntry = {
          name,
          flags: cd.readUInt16LE(p + 8),
          method: cd.readUInt16LE(p + 10),
          crc: cd.readUInt32LE(p + 16),
          compressedSize: cd.readUInt32LE(p + 20),
          size: cd.readUInt32LE(p + 24),
          offset: cd.readUInt32LE(p + 42),
        };
        if (!name.endsWith('/') && !entries.has(name)) entries.set(name, entry);
        p += 46 + nameLen + extraLen + commentLen;
      }
      return new ZipReader(file, shown, entries);
    } finally {
      await fh.close();
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.find(name) !== undefined;
  }

  private find(name: string): ZipEntry | undefined {
    return this.entries.get(name) ?? this.lower.get(name.toLowerCase());
  }

  /** The inflated content of one entry in chunks. It checks the size limit, the declared size and the CRC. */
  async *chunks(name: string, maxSize: number): AsyncGenerator<Buffer> {
    const e = this.find(name);
    if (!e) throw new ExcelError(`${this.shown} has no ${name}`);
    if (e.flags & 1) throw new ExcelError(`${this.shown} is encrypted (${name}); save an unprotected copy as .xlsx`);
    if (e.method !== 0 && e.method !== 8) throw new ExcelError(`${this.shown}: ${name} uses an unsupported compression method (${e.method})`);
    if (e.size > maxSize) throw new ExcelError(`${this.shown}: ${name} is too large (${e.size} bytes inflated, the limit is ${maxSize})`);

    const header = Buffer.alloc(30);
    const fh = await fs.promises.open(this.file, 'r');
    try {
      await readFully(fh, header, e.offset, this.shown);
    } finally {
      await fh.close();
    }
    if (header.readUInt32LE(0) !== SIG_LOCAL) throw new ExcelError(`${this.shown} is damaged: ${name} is not where the directory says`);
    const start = e.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);

    const raw: Readable = e.compressedSize > 0 ? fs.createReadStream(this.file, { start, end: start + e.compressedSize - 1 }) : Readable.from([]);
    const inflate = e.method === 8 ? zlib.createInflateRaw() : null;
    const source: Readable = inflate ? raw.pipe(inflate) : raw;
    raw.on('error', (err) => source.destroy(err));
    let total = 0;
    let crc = 0;
    try {
      for await (const chunk of source) {
        const b = chunk as Buffer;
        total += b.length;
        if (total > maxSize) throw new ExcelError(`${this.shown}: ${name} is too large (more than ${maxSize} bytes inflated)`);
        crc = crc32(b, crc);
        yield b;
      }
    } catch (err) {
      if (err instanceof ExcelError) throw err;
      throw new ExcelError(`${this.shown} is damaged: ${name} cannot be read (${messageOf(err)})`);
    } finally {
      source.destroy();
      raw.destroy();
    }
    if (total !== e.size || crc !== e.crc) throw new ExcelError(`${this.shown} is damaged: ${name} does not match its checksum`);
  }

  async read(name: string, maxSize: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of this.chunks(name, maxSize)) parts.push(c);
    return Buffer.concat(parts);
  }
}

// -- writer ---------------------------------------------------------------------------------------------

interface Written {
  name: Buffer;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
  method: number;
}

const dosStamp = (d: Date): { time: number; date: number } => ({
  time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  date: (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
});

const MAX_ZIP32 = 0xffffffff;

/** Writes a zip through a file handle, entry by entry. Call `finish()` once, after the last entry. */
export class ZipWriter {
  private pos = 0;
  private readonly written: Written[] = [];
  private open = false;
  private readonly stamp = dosStamp(new Date());

  constructor(private readonly handle: fs.promises.FileHandle) {}

  private async put(buf: Buffer): Promise<void> {
    let done = 0;
    while (done < buf.length) {
      const { bytesWritten } = await this.handle.write(buf, done, buf.length - done);
      done += bytesWritten;
    }
    this.pos += buf.length;
    if (this.pos > MAX_ZIP32) throw new ExcelError('the workbook is over 4 GB, which pf cannot write (zip64)');
  }

  /** A whole entry from memory. */
  async add(name: string, content: string | Buffer): Promise<void> {
    const entry = await this.begin(name);
    await entry.write(typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
    await entry.finish();
  }

  /** An entry written in pieces; finish it before starting another. */
  async begin(name: string): Promise<ZipEntryWriter> {
    if (this.open) throw new Error('finish the zip entry before starting another');
    this.open = true;
    const nameBuf = Buffer.from(name, 'utf8');
    const offset = this.pos;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(SIG_LOCAL, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0808, 6); // sizes follow in a data descriptor, name is UTF-8
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt16LE(this.stamp.time, 10);
    head.writeUInt16LE(this.stamp.date, 12);
    head.writeUInt16LE(nameBuf.length, 26);
    await this.put(Buffer.concat([head, nameBuf]));
    return new ZipEntryWriter((buf) => this.put(buf), (crc, compressedSize, size) => {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(SIG_DESCRIPTOR, 0);
      d.writeUInt32LE(crc, 4);
      d.writeUInt32LE(compressedSize, 8);
      d.writeUInt32LE(size, 12);
      this.written.push({ name: nameBuf, crc, compressedSize, size, offset, method: 8 });
      this.open = false;
      return this.put(d);
    });
  }

  /** Write the directory. The caller closes the handle. */
  async finish(): Promise<void> {
    if (this.open) throw new Error('finish the zip entry before finishing the zip');
    const cdStart = this.pos;
    const parts: Buffer[] = [];
    for (const w of this.written) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(SIG_CENTRAL, 0);
      h.writeUInt16LE(20, 4); // made by
      h.writeUInt16LE(20, 6); // needed
      h.writeUInt16LE(0x0808, 8);
      h.writeUInt16LE(w.method, 10);
      h.writeUInt16LE(this.stamp.time, 12);
      h.writeUInt16LE(this.stamp.date, 14);
      h.writeUInt32LE(w.crc, 16);
      h.writeUInt32LE(w.compressedSize, 20);
      h.writeUInt32LE(w.size, 24);
      h.writeUInt16LE(w.name.length, 28);
      h.writeUInt32LE(w.offset, 42);
      parts.push(h, w.name);
    }
    const cd = Buffer.concat(parts);
    await this.put(cd);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(SIG_EOCD, 0);
    end.writeUInt16LE(this.written.length, 8);
    end.writeUInt16LE(this.written.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(cdStart, 16);
    await this.put(end);
  }
}

export class ZipEntryWriter {
  private readonly deflate = zlib.createDeflateRaw();
  private queue: Buffer[] = [];
  private failure: Error | null = null;
  private crc = 0;
  private size = 0;
  private compressed = 0;
  private readonly ended: Promise<void>;

  constructor(
    private readonly put: (buf: Buffer) => Promise<void>,
    private readonly done: (crc: number, compressedSize: number, size: number) => Promise<void>,
  ) {
    this.deflate.on('data', (c: Buffer) => this.queue.push(c));
    this.ended = new Promise<void>((resolve) => {
      this.deflate.on('end', resolve);
      this.deflate.on('error', (e) => {
        this.failure = e;
        resolve();
      });
    });
  }

  private async flush(): Promise<void> {
    const q = this.queue;
    this.queue = [];
    for (const c of q) {
      this.compressed += c.length;
      await this.put(c);
    }
    if (this.failure) throw new ExcelError(`compressing the workbook failed: ${this.failure.message}`);
  }

  async write(buf: Buffer): Promise<void> {
    if (buf.length === 0) return;
    this.crc = crc32(buf, this.crc);
    this.size += buf.length;
    if (this.size > MAX_ZIP32) throw new ExcelError('a part of the workbook is over 4 GB, which pf cannot write (zip64)');
    await new Promise<void>((resolve, reject) => this.deflate.write(buf, (e) => (e ? reject(e) : resolve())));
    await this.flush();
  }

  async finish(): Promise<void> {
    this.deflate.end();
    await this.ended;
    await this.flush();
    await this.done(this.crc, this.compressed, this.size);
  }
}
