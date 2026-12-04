/**
 * A small incremental XML reader for the parts of a workbook. It reports elements and text through a
 * handler as the text arrives, so a big sheet never has to be in memory. Names lose their namespace prefix
 * (`x:row` is `row`). It refuses a DOCTYPE and any entity other than the five named ones and numeric
 * references, so there is nothing to expand.
 */
import { StringDecoder } from 'node:string_decoder';
import { ExcelError } from './errors.js';

export interface XmlHandler {
  open?(name: string, attrs: Record<string, string>): void;
  close?(name: string): void;
  /** Text between tags; adjacent calls are one run of text. */
  text?(text: string): void;
}

const MAX_PENDING = 64 * 1024 * 1024;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Replace `&amp;`, `&#10;` and the like. Anything else is an error. */
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (_m, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
    }
    const v = NAMED[body];
    if (v === undefined) throw new ExcelError(`the XML uses an entity (&${body};) that is not allowed`);
    return v;
  });
}

const stripPrefix = (name: string): string => {
  const i = name.indexOf(':');
  return i < 0 ? name : name.slice(i + 1);
};

const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseTag(inner: string): { name: string; attrs: Record<string, string>; selfClose: boolean } {
  let body = inner;
  let selfClose = false;
  if (body.endsWith('/')) {
    selfClose = true;
    body = body.slice(0, -1);
  }
  const m = /^([^\s/>]+)/.exec(body);
  if (!m) throw new ExcelError('the XML has an element with no name');
  const attrs: Record<string, string> = {};
  const rest = body.slice(m[0].length);
  ATTR.lastIndex = 0;
  for (let a = ATTR.exec(rest); a; a = ATTR.exec(rest)) attrs[stripPrefix(a[1]!)] = decodeEntities(a[2] ?? a[3] ?? '');
  return { name: stripPrefix(m[1]!), attrs, selfClose };
}

export class XmlParser {
  private buf = '';
  private readonly decoder = new StringDecoder('utf8');
  private started = false;

  constructor(private readonly h: XmlHandler) {}

  /** Feed bytes (decoded as UTF-8 across chunk boundaries) or text. */
  write(chunk: Buffer | string): void {
    this.feed(typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
  }

  end(): void {
    this.feed(this.decoder.end());
    if (this.buf.trim() !== '') throw new ExcelError('the XML ends in the middle of an element');
  }

  private feed(text: string): void {
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    this.buf += text;
    let i = 0;
    const buf = this.buf;
    for (;;) {
      const lt = buf.indexOf('<', i);
      if (lt < 0) break;
      // text before the tag is complete
      const end = this.tagEnd(buf, lt);
      if (end < 0) {
        if (lt > i && this.h.text) this.h.text(decodeEntities(buf.slice(i, lt)));
        i = lt;
        break;
      }
      if (lt > i && this.h.text) this.h.text(decodeEntities(buf.slice(i, lt)));
      this.tag(buf, lt, end);
      i = end;
    }
    this.buf = buf.slice(i);
    if (this.buf.length > MAX_PENDING) throw new ExcelError('the XML has a single element or text run that is too large');
  }

  /** Index just past the tag that starts at `lt`, or -1 when more input is needed. */
  private tagEnd(buf: string, lt: number): number {
    if (buf.startsWith('<!--', lt)) {
      const e = buf.indexOf('-->', lt + 4);
      return e < 0 ? -1 : e + 3;
    }
    if (buf.startsWith('<![CDATA[', lt)) {
      const e = buf.indexOf(']]>', lt + 9);
      return e < 0 ? -1 : e + 3;
    }
    if (buf.startsWith('<?', lt)) {
      const e = buf.indexOf('?>', lt + 2);
      return e < 0 ? -1 : e + 2;
    }
    if (buf.startsWith('<!', lt)) {
      const rest = buf.slice(lt);
      if (rest.length < 9 && ('<!--'.startsWith(rest) || '<![CDATA['.startsWith(rest))) return -1;
      throw new ExcelError('the XML has a DOCTYPE or declaration, which is not allowed');
    }
    let quote = '';
    for (let j = lt + 1; j < buf.length; j++) {
      const c = buf[j]!;
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') return j + 1;
    }
    return -1;
  }

  private tag(buf: string, lt: number, end: number): void {
    if (buf.startsWith('<!--', lt) || buf.startsWith('<?', lt)) return;
    if (buf.startsWith('<![CDATA[', lt)) {
      if (this.h.text) this.h.text(buf.slice(lt + 9, end - 3));
      return;
    }
    if (buf[lt + 1] === '/') {
      this.h.close?.(stripPrefix(buf.slice(lt + 2, end - 1).trim()));
      return;
    }
    const { name, attrs, selfClose } = parseTag(buf.slice(lt + 1, end - 1).trim());
    this.h.open?.(name, attrs);
    if (selfClose) this.h.close?.(name);
  }
}

/** Parse a whole entry (a small part: workbook, relationships, styles, shared strings). */
export async function parseXml(chunks: AsyncIterable<Buffer>, handler: XmlHandler): Promise<void> {
  const p = new XmlParser(handler);
  for await (const c of chunks) p.write(c);
  p.end();
}

/** Excel writes characters XML cannot hold as `_x000D_`; `_x005F_` is a literal underscore. */
export const decodeEscapes = (s: string): string => (s.includes('_x') ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))) : s);
