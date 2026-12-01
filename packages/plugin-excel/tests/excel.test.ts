import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { buildContext } from '@pulpfixer/kit/context';
import { validateIoAdapter, type IoContext, type Row } from '@pulpfixer/kit/io';
import { EXCEL_MODES, ExcelError, excelAdapter, excelSink, excelSource, listSheets, type ExcelSinkConfig, type ExcelSourceConfig } from '../src/adapter.js';
import { excelCommand } from '../src/commands/excel.js';
import { excelPlugin } from '../src/index.js';
import { dateToSerial, serialToDate } from '../src/read/sheet.js';
import { isDateFormat } from '../src/read/styles.js';
import { xmlText } from '../src/write/sheet.js';
import { XmlParser } from '../src/xml.js';
import { ZipReader, ZipWriter, crc32 } from '../src/zip.js';

const ctx = buildContext(os.tmpdir());
const io = (over: Partial<IoContext> = {}): IoContext => ({ ctx, dryRun: false, log: () => undefined, batchSize: 2, ...over });
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pf-excel-'));
const leftovers = (d: string): string[] => fs.readdirSync(d).filter((n) => n.endsWith('.tmp'));

/** Build a zip with the plugin's own writer. */
async function makeZip(file: string, parts: Record<string, string>): Promise<string> {
  const handle = await fs.promises.open(file, 'w');
  const zip = new ZipWriter(handle);
  for (const [name, content] of Object.entries(parts)) await zip.add(name, content);
  await zip.finish();
  await handle.close();
  return file;
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';

interface Fixture {
  sheets: { name: string; xml: string; state?: string }[];
  shared?: string;
  styles?: string;
  date1904?: boolean;
  /** Use prefixes (`x:`) on every element of the sheets. */
  extra?: Record<string, string>;
}

const STYLES = `<styleSheet ${NS}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/></numFmts><cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="10"/></cellXfs></styleSheet>`;

async function makeBook(file: string, f: Fixture): Promise<string> {
  const sheetEntries = f.sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${NS}>${s.xml}</worksheet>`] as const);
  const parts: Record<string, string> = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': `<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook ${NS}>${f.date1904 ? '<workbookPr date1904="1"/>' : ''}<sheets>${f.sheets
      .map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PKG}">${f.sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
      .join('')}<Relationship Id="rIdS" Type="${REL}/styles" Target="styles.xml"/>${f.shared ? `<Relationship Id="rIdSS" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>` : ''}</Relationships>`,
    'xl/styles.xml': f.styles ?? STYLES,
    ...Object.fromEntries(sheetEntries),
    ...(f.shared ? { 'xl/sharedStrings.xml': `<sst ${NS}>${f.shared}</sst>` } : {}),
    ...f.extra,
  };
  return makeZip(file, parts);
}

async function readAll(config: ExcelSourceConfig, over: Partial<IoContext> = {}): Promise<{ rows: Row[]; sizes: number[] }> {
  const source = await excelAdapter.source!(config, io(over));
  const rows: Row[] = [];
  const sizes: number[] = [];
  try {
    for await (const b of source.batches()) {
      sizes.push(b.length);
      rows.push(...b);
    }
  } finally {
    await source.close();
  }
  return { rows, sizes };
}

async function writeAll(config: ExcelSinkConfig, batches: Row[][], ok = true, over: Partial<IoContext> = {}): Promise<void> {
  const sink = await excelAdapter.sink!(config, io(over));
  try {
    for (const b of batches) await sink.write(b);
  } catch (e) {
    await sink.close(false); // what a pipe does when it fails
    throw e;
  }
  await sink.close(ok);
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (typeof s === 'string' ? chunks.push(s) : original(s), true)) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join('');
}

const SHARED =
  '<si><t>id</t></si><si><t>name</t></si><si><t>born</t></si><si><t>ok</t></si>' +
  '<si><t>Ann</t></si>' +
  '<si><r><t>Bo</t></r><r><rPr><b/></rPr><t xml:space="preserve">b &amp; Co</t></r><rPh><t>PHONETIC</t></rPh></si>' +
  '<si><t>line_x000D_break</t></si>';

const MAIN_SHEET =
  '<dimension ref="A1:D4"/><sheetData>' +
  '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' +
  '<row r="2"><c r="A2"><v>1</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" s="1"><v>45000</v></c><c r="D2" t="b"><v>1</v></c></row>' +
  '<row r="3" spans="1:4"><c r="A3"><v>2.5</v></c><c r="B3" t="s"><v>5</v></c><c r="C3" s="2"><v>45000.5</v></c><c r="D3" t="b"><v>0</v></c></row>' +
  '<row r="4"><c r="A4"><f>A2+A3</f><v>3.5</v></c><c r="B4" t="inlineStr"><is><t>inline</t></is></c><c r="D4" t="e"><v>#N/A</v></c></row>' +
  '<row r="5"/><row r="6"><c r="A6"><v></v></c></row>' +
  '</sheetData>';

test('the plugin carries a valid excel adapter and the builders fill in the mode', () => {
  assert.deepEqual(excelPlugin.ioAdapters!.map((a) => a.id), ['excel']);
  assert.equal(validateIoAdapter(excelAdapter), null);
  assert.equal(excelPlugin.api, 3);
  assert.deepEqual(excelPlugin.commands!.map((c) => c.name), ['excel']);
  assert.deepEqual(EXCEL_MODES, ['create', 'overwrite']);
  assert.deepEqual(excelSource({ path: 'a.xlsx' }), { adapter: 'excel', config: { path: 'a.xlsx' } });
  assert.deepEqual(excelSink({ path: 'a.xlsx' }), { adapter: 'excel', config: { mode: 'create', path: 'a.xlsx' } });
  assert.equal(excelAdapter.describe({ path: 'out.xlsx', sheet: 'Data', mode: 'overwrite' } as never), 'excel file out.xlsx sheet Data (overwrite)');
  assert.equal(excelAdapter.describe({ path: 'in.xlsx' }), 'excel file in.xlsx');
});

// -- zip ----------------------------------------------------------------------------------------------

test('crc32 matches the known value', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.from('6789'), crc32(Buffer.from('12345'))), 0xcbf43926);
});

test('zip: what the writer wrote the reader reads back, entry by entry, with the checks on', async () => {
  const d = dir();
  const big = 'x'.repeat(200000);
  const f = await makeZip(path.join(d, 'a.zip'), { 'one.txt': 'hello', 'dir/two.txt': big, empty: '' });
  const zip = await ZipReader.open(f);
  assert.deepEqual(zip.names(), ['one.txt', 'dir/two.txt', 'empty']);
  assert.equal((await zip.read('one.txt', 100)).toString(), 'hello');
  assert.equal((await zip.read('dir/two.txt', 1e6)).toString(), big);
  assert.equal((await zip.read('empty', 10)).length, 0);
  assert.equal(zip.has('ONE.TXT'), true);
  await assert.rejects(zip.read('dir/two.txt', 1000), /too large/);
  await assert.rejects(zip.read('missing', 10), /has no missing/);
});

test('zip: a damaged archive is refused with a message, never a crash', async () => {
  const d = dir();
  const f = await makeZip(path.join(d, 'a.zip'), { 'one.txt': 'hello world '.repeat(100) });
  const bytes = fs.readFileSync(f);
  fs.writeFileSync(path.join(d, 'short.zip'), bytes.subarray(0, 10));
  await assert.rejects(ZipReader.open(path.join(d, 'short.zip')), /not a zip file/);
  fs.writeFileSync(path.join(d, 'nodir.zip'), bytes.subarray(0, bytes.length - 30));
  await assert.rejects(ZipReader.open(path.join(d, 'nodir.zip')), /not a zip file/);
  // flip a byte of the compressed data: the entry no longer matches
  const bad = Buffer.from(bytes);
  const at = bad.indexOf(Buffer.from('one.txt')) + 7 + 4;
  bad[at] = bad[at]! ^ 0xff;
  fs.writeFileSync(path.join(d, 'bad.zip'), bad);
  const zip = await ZipReader.open(path.join(d, 'bad.zip'));
  await assert.rejects(zip.read('one.txt', 1e6), /damaged/);
});

test('zip: a lying size cannot make an entry inflate past the limit', async () => {
  const d = dir();
  const f = await makeZip(path.join(d, 'a.zip'), { 'bomb.txt': 'a'.repeat(1000) });
  const bytes = fs.readFileSync(f);
  // the central directory says the entry is 10 bytes
  const cd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE(10, cd + 24);
  fs.writeFileSync(f, bytes);
  const zip = await ZipReader.open(f);
  await assert.rejects(zip.read('bomb.txt', 50), /too large/);
});

test('zip: encrypted and zip64 archives are refused', async () => {
  const d = dir();
  const f = await makeZip(path.join(d, 'a.zip'), { 'one.txt': 'hello' });
  const bytes = fs.readFileSync(f);
  const enc = Buffer.from(bytes);
  enc.writeUInt16LE(enc.readUInt16LE(enc.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8) | 1, enc.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8);
  fs.writeFileSync(path.join(d, 'enc.zip'), enc);
  await assert.rejects((await ZipReader.open(path.join(d, 'enc.zip'))).read('one.txt', 100), /encrypted/);
  const z64 = Buffer.from(bytes);
  z64.writeUInt32LE(0xffffffff, z64.length - 22 + 16);
  fs.writeFileSync(path.join(d, 'z64.zip'), z64);
  await assert.rejects(ZipReader.open(path.join(d, 'z64.zip')), /zip64/);
});

// -- xml ----------------------------------------------------------------------------------------------

function events(parts: string[]): string[] {
  const out: string[] = [];
  const p = new XmlParser({
    open: (n, a) => out.push(`<${n}${Object.entries(a).map(([k, v]) => ` ${k}=${v}`).join('')}>`),
    close: (n) => out.push(`</${n}>`),
    text: (t) => (out.length && out[out.length - 1]!.startsWith('#') ? (out[out.length - 1] += t) : out.push(`#${t}`)),
  });
  for (const s of parts) p.write(s);
  p.end();
  return out;
}

test('xml: elements, attributes, entities, CDATA, comments and prefixes; chunks may split anywhere', () => {
  const xml = '<?xml version="1.0"?><!-- c --><x:a r:id="1" b=\'q"\'><b/>t&amp;&#65;&#x42;<![CDATA[<raw>]]></x:a>';
  const whole = events([xml]);
  assert.deepEqual(whole, ['<a id=1 b=q">', '<b>', '</b>', '#t&AB<raw>', '</a>']);
  for (let cut = 1; cut < xml.length; cut++) assert.deepEqual(events([xml.slice(0, cut), xml.slice(cut)]), whole, `cut at ${cut}`);
});

test('xml: a DOCTYPE, an unknown entity and a cut-off element are refused', () => {
  assert.throws(() => events(['<!DOCTYPE x [<!ENTITY e "boom">]><a>&e;</a>']), /DOCTYPE/);
  assert.throws(() => events(['<a>&e;</a>']), /entity/);
  assert.throws(() => events(['<a><b']), /middle of an element/);
});

test('xml: a byte order mark and multi-byte characters split between chunks are fine', () => {
  const bytes = Buffer.from('\ufeff<a>héllo €</a>', 'utf8');
  const out: string[] = [];
  const p = new XmlParser({ text: (t) => out.push(t) });
  for (let i = 0; i < bytes.length; i++) p.write(bytes.subarray(i, i + 1));
  p.end();
  assert.equal(out.join(''), 'héllo €');
});

// -- values -------------------------------------------------------------------------------------------

test('dates: serials convert both ways and the 1900 leap year bug is honored', () => {
  assert.equal(serialToDate(45000, false)!.toISOString(), '2023-03-15T00:00:00.000Z');
  assert.equal(serialToDate(45000.5, false)!.toISOString(), '2023-03-15T12:00:00.000Z');
  assert.equal(serialToDate(1, false)!.toISOString(), '1900-01-01T00:00:00.000Z');
  assert.equal(serialToDate(61, false)!.toISOString(), '1900-03-01T00:00:00.000Z');
  assert.equal(serialToDate(0.25, false)!.toISOString(), '1899-12-30T06:00:00.000Z');
  assert.equal(serialToDate(0, true)!.toISOString(), '1904-01-01T00:00:00.000Z');
  assert.equal(serialToDate(-1, false), null);
  assert.equal(serialToDate(1e9, false), null);
  assert.equal(dateToSerial(new Date('2023-03-15T12:00:00Z')), 45000.5);
  assert.equal(dateToSerial(new Date('1900-03-01T00:00:00Z')), 61);
  assert.equal(dateToSerial(new Date('1850-01-01T00:00:00Z')), null);
  assert.equal(dateToSerial(new Date('nope')), null);
});

test('date formats: built-in ids are in the style table; custom codes are read for y, m, d, h and s outside quotes', () => {
  assert.equal(isDateFormat('yyyy-mm-dd'), true);
  assert.equal(isDateFormat('[h]:mm:ss'), true);
  assert.equal(isDateFormat('d\\ mmm\\ yyyy'), true);
  assert.equal(isDateFormat('[$-409]mmmm d, yyyy'), true);
  assert.equal(isDateFormat('0.00'), false);
  assert.equal(isDateFormat('General'), false);
  assert.equal(isDateFormat('#,##0 "days"'), false);
  assert.equal(isDateFormat('[Red]0.0%'), false);
  assert.equal(isDateFormat('0.00E+00'), false);
});

test('xmlText escapes markup, control characters and text that looks like an escape', () => {
  assert.equal(xmlText('a<b>&c'), 'a&lt;b&gt;&amp;c');
  assert.equal(xmlText('x\u0001y\r\nz\tw'), 'x_x0001_y_x000D_\nz\tw');
  assert.equal(xmlText('_x000D_'), '_x005F_x000D_');
  assert.equal(xmlText('a\ud800b'), 'a_xD800_b');
  assert.equal(xmlText('😀'), '😀');
});

// -- source -------------------------------------------------------------------------------------------

test('a source reads typed cells: text, numbers, booleans, dates, formulas, errors, rich text and escapes', async () => {
  const d = dir();
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'Main', xml: MAIN_SHEET }], shared: SHARED });
  const { rows, sizes } = await readAll({ path: f });
  assert.deepEqual(rows, [
    { id: 1, name: 'Ann', born: new Date('2023-03-15T00:00:00Z'), ok: true },
    { id: 2.5, name: 'Bob & Co', born: new Date('2023-03-15T12:00:00Z'), ok: false },
    { id: 3.5, name: 'inline', born: null, ok: '#N/A' },
  ]);
  assert.deepEqual(sizes, [2, 1]);
});

test('a source gives raw serial numbers with dates: false, and a 1904 workbook has its own epoch', async () => {
  const d = dir();
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'Main', xml: MAIN_SHEET }], shared: SHARED });
  assert.equal((await readAll({ path: f, dates: false })).rows[0]!.born, 45000);
  const g = await makeBook(path.join(d, '1904.xlsx'), { sheets: [{ name: 'Main', xml: MAIN_SHEET }], shared: SHARED, date1904: true });
  assert.equal(((await readAll({ path: g })).rows[0]!.born as Date).toISOString(), '2027-03-16T00:00:00.000Z');
});

test('a source takes no header and column names; a sparse row is padded with null', async () => {
  const d = dir();
  const sheet = '<sheetData><row r="1"><c r="B1"><v>5</v></c><c r="D1" t="inlineStr"><is><t>x</t></is></c></row><row r="3"><c r="A3"><v>1</v></c></row></sheetData>';
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'S', xml: sheet }] });
  assert.deepEqual((await readAll({ path: f, header: false })).rows, [{ column1: null, column2: 5, column3: null, column4: 'x' }, { column1: 1, column2: null, column3: null, column4: null }]);
  assert.deepEqual((await readAll({ path: f, header: false, columns: ['a', 'b', 'c', 'd'] })).rows[1], { a: 1, b: null, c: null, d: null });
  await assert.rejects(readAll({ path: f, header: false, columns: ['a', 'b'] }), /row 1 has a value in column 4, but there are 2 columns/);
  const h = await makeBook(path.join(d, 'h.xlsx'), { sheets: [{ name: 'S', xml: '<sheetData><row r="1"><c t="inlineStr"><is><t>A</t></is></c><c t="inlineStr"><is><t>B</t></is></c></row><row r="2"><c><v>1</v></c><c><v>2</v></c></row></sheetData>' }] });
  assert.deepEqual((await readAll({ path: h, columns: ['x', 'y'] })).rows, [{ x: 1, y: 2 }]);
  await assert.rejects(readAll({ path: h, columns: ['x'] }), /header of .* has 2 columns, columns lists 1/);
});

test('a source picks the sheet by name, by position and by name without regard to case', async () => {
  const d = dir();
  const one = '<sheetData><row r="1"><c t="inlineStr"><is><t>a</t></is></c></row><row r="2"><c><v>1</v></c></row></sheetData>';
  const two = '<sheetData><row r="1"><c t="inlineStr"><is><t>b</t></is></c></row><row r="2"><c><v>2</v></c></row></sheetData>';
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'First', xml: one }, { name: 'Second &amp; more', xml: two, state: 'hidden' }] });
  assert.deepEqual((await readAll({ path: f })).rows, [{ a: 1 }]);
  assert.deepEqual((await readAll({ path: f, sheet: 2 })).rows, [{ b: 2 }]);
  assert.deepEqual((await readAll({ path: f, sheet: 'second & more' })).rows, [{ b: 2 }]);
  assert.deepEqual((await readAll({ path: f, sheet: '2' })).rows, [{ b: 2 }]);
  await assert.rejects(readAll({ path: f, sheet: 'Third' }), /no sheet "Third" \(it has: "First", "Second & more"\)/);
  await assert.rejects(readAll({ path: f, sheet: 3 }), /no sheet number 3/);
  const sheets = await listSheets(f);
  assert.deepEqual(sheets.map((s) => [s.index, s.name, s.state]), [[1, 'First', 'visible'], [2, 'Second & more', 'hidden']]);
});

test('a source says what is wrong with the file', async () => {
  const d = dir();
  await assert.rejects(excelAdapter.source!({ path: path.join(d, 'nope.xlsx') }, io()), /does not exist/);
  await assert.rejects(excelAdapter.source!({ path: d }, io()), /not a file/);
  await assert.rejects(excelAdapter.source!({ path: '-' }, io()), /standard input or output/);
  await assert.rejects(excelAdapter.source!(null as never, io()), /configuration object/);
  await assert.rejects(excelAdapter.source!({ path: '' }, io()), /needs a path/);
  await assert.rejects(excelAdapter.source!({ path: 'x', columns: ['a', 'a'] }, io()), /twice/);
  await assert.rejects(excelAdapter.source!({ path: 'x', columns: [] }, io()), /list of column names/);
  await assert.rejects(excelAdapter.source!({ path: 'x', header: 'yes' as never }, io()), /true or false/);

  const xls = path.join(d, 'old.xls');
  fs.writeFileSync(xls, Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]));
  await assert.rejects(excelAdapter.source!({ path: xls }, io()), /old Excel file \(\.xls\) or a password-protected workbook/);
  const csv = path.join(d, 'a.csv');
  fs.writeFileSync(csv, 'a,b\n1,2\n');
  await assert.rejects(excelAdapter.source!({ path: csv }, io()), /not an \.xlsx workbook \(use the csv adapter/);
  const plainZip = await makeZip(path.join(d, 'plain.xlsx'), { 'a.txt': 'x' });
  await assert.rejects(excelAdapter.source!({ path: plainZip }, io()), /not an Excel workbook: it has no xl\/workbook\.xml/);

  const dup = await makeBook(path.join(d, 'dup.xlsx'), { sheets: [{ name: 'S', xml: '<sheetData><row r="1"><c t="inlineStr"><is><t>a</t></is></c><c t="inlineStr"><is><t>a</t></is></c></row></sheetData>' }] });
  await assert.rejects(readAll({ path: dup }), /"a" is in the header twice/);
  const noname = await makeBook(path.join(d, 'noname.xlsx'), { sheets: [{ name: 'S', xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1" t="inlineStr"><is><t>c</t></is></c></row></sheetData>' }] });
  await assert.rejects(readAll({ path: noname }), /column 2 of the header has no name/);
  const badRef = await makeBook(path.join(d, 'ref.xlsx'), { sheets: [{ name: 'S', xml: '<sheetData><row r="1"><c t="inlineStr"><is><t>a</t></is></c></row><row r="2"><c t="s"><v>9</v></c></row></sheetData>' }] });
  await assert.rejects(readAll({ path: badRef }), /shared string 9, which does not exist/);
});

test('a source refuses an XML bomb (a DOCTYPE with entities) in any part', async () => {
  const d = dir();
  const f = await makeBook(path.join(d, 'in.xlsx'), {
    sheets: [{ name: 'S', xml: '<sheetData/>' }],
    shared: '<si><t>x</t></si>',
    extra: { 'xl/sharedStrings.xml': '<!DOCTYPE sst [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><sst><si><t>&b;</t></si></sst>' },
  });
  await assert.rejects(readAll({ path: f }), /DOCTYPE/);
});

test('a source stops cleanly when the reader stops early, and can be read once', async () => {
  const d = dir();
  const rows = Array.from({ length: 50 }, (_, i) => `<row r="${i + 2}"><c><v>${i}</v></c></row>`).join('');
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'S', xml: `<sheetData><row r="1"><c t="inlineStr"><is><t>n</t></is></c></row>${rows}</sheetData>` }] });
  const source = await excelAdapter.source!({ path: f }, io({ batchSize: 5 }));
  for await (const b of source.batches()) {
    assert.equal(b.length, 5);
    break;
  }
  await source.close();
  const again = await excelAdapter.source!({ path: f }, io({ batchSize: 100 }));
  const it = again.batches()[Symbol.asyncIterator]();
  assert.equal((await it.next()).value!.length, 50);
  await assert.rejects(Promise.resolve(again.batches()[Symbol.asyncIterator]().next()), /read once/);
  await again.close();
});

test('a damaged sheet is an ExcelError that names the file', async () => {
  const d = dir();
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'S', xml: '<sheetData/>' }], extra: { 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c' } });
  await assert.rejects(readAll({ path: f }), (e: unknown) => e instanceof ExcelError && /in\.xlsx: the XML ends in the middle of an element/.test(e.message));
});

// -- sink ---------------------------------------------------------------------------------------------

const SAMPLE: Row[] = [
  { id: 1, name: 'Ann', born: new Date('2023-03-15T00:00:00Z'), at: new Date('2023-03-15T12:30:15Z'), ok: true, note: null },
  { id: 2.5, name: '=SUM(A1)', born: null, at: null, ok: false, note: 'line\nbreak <&> "q" _x000D_' },
  { id: 12345678901234567890n, name: '  spaced  ', born: new Date('1850-01-01T00:00:00Z'), at: null, ok: null, note: { a: 1 } },
];

test('a sink writes a workbook the source reads back with the same types', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await writeAll({ path: f, sheet: 'People' }, [SAMPLE.slice(0, 2), SAMPLE.slice(2)]);
  assert.deepEqual(leftovers(d), []);
  assert.equal((await listSheets(f))[0]!.name, 'People');
  const { rows } = await readAll({ path: f });
  assert.deepEqual(rows, [
    { id: 1, name: 'Ann', born: new Date('2023-03-15T00:00:00Z'), at: new Date('2023-03-15T12:30:15Z'), ok: true, note: null },
    { id: 2.5, name: '=SUM(A1)', born: null, at: null, ok: false, note: 'line\nbreak <&> "q" _x000D_' },
    { id: '12345678901234567890', name: '  spaced  ', born: '1850-01-01T00:00:00.000Z', at: null, ok: null, note: '{"a":1}' },
  ]);
  const [sheet] = await listSheets(f);
  assert.equal(sheet!.name, 'People');
});

test('a sink writes the parts Excel needs: content types, relationships, styles, a frozen bold header and a filter', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await writeAll({ path: f }, [[{ a: 'x', b: 1 }, { a: 'y', b: 2 }]]);
  const zip = await ZipReader.open(f);
  assert.deepEqual(zip.names(), ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']);
  const sheet = (await zip.read('xl/worksheets/sheet1.xml', 1e6)).toString();
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<c r="A1" s="1" t="inlineStr">/);
  assert.match(sheet, /<autoFilter ref="A1:B3"\/>/);
  assert.match(sheet, /<c r="B3"><v>2<\/v><\/c>/);
  assert.match((await zip.read('xl/workbook.xml', 1e6)).toString(), /<sheet name="Sheet1" sheetId="1" r:id="rId1"\/>/);
  // every entry passes its checksum (read() verifies it) and has the data descriptor flag
  for (const n of zip.names()) await zip.read(n, 1e6);
  assert.equal(fs.readFileSync(f).readUInt16LE(6), 0x0808);
});

test('a sink without a header writes only the data; columns set the order and a missing key is an empty cell', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await writeAll({ path: f, header: false, columns: ['b', 'a'] }, [[{ a: 'x', b: 1 }, { a: 'y' }]]);
  assert.deepEqual((await readAll({ path: f, header: false })).rows, [{ column1: 1, column2: 'x' }, { column2: 'y', column1: null }]);
  const zip = await ZipReader.open(f);
  const sheet = (await zip.read('xl/worksheets/sheet1.xml', 1e6)).toString();
  assert.doesNotMatch(sheet, /autoFilter|pane/);
});

test('a sink with no rows writes the header when the columns are known, an empty sheet otherwise', async () => {
  const d = dir();
  await writeAll({ path: path.join(d, 'a.xlsx'), columns: ['id', 'name'] }, []);
  assert.deepEqual((await readAll({ path: path.join(d, 'a.xlsx') })).rows, []);
  assert.equal((await readAll({ path: path.join(d, 'a.xlsx'), header: false })).rows.length, 1);
  await writeAll({ path: path.join(d, 'b.xlsx') }, []);
  assert.deepEqual((await readAll({ path: path.join(d, 'b.xlsx') })).rows, []);
});

test('a sink never replaces a file in create mode, replaces one in overwrite mode and keeps its permissions', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await writeAll({ path: f }, [[{ a: 1 }]]);
  await assert.rejects(writeAll({ path: f }, [[{ a: 2 }]]), /already exists: mode "create" never replaces a file/);
  assert.deepEqual((await readAll({ path: f })).rows, [{ a: 1 }]);
  fs.chmodSync(f, 0o640);
  await writeAll({ path: f, mode: 'overwrite' }, [[{ a: 3 }]]);
  assert.deepEqual((await readAll({ path: f })).rows, [{ a: 3 }]);
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  assert.deepEqual(leftovers(d), []);
});

test('a failed pipe leaves the target as it was and no temporary file', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await writeAll({ path: f }, [[{ a: 1 }]]);
  await writeAll({ path: f, mode: 'overwrite' }, [[{ a: 99 }]], false);
  assert.deepEqual((await readAll({ path: f })).rows, [{ a: 1 }]);
  await writeAll({ path: path.join(d, 'new.xlsx') }, [[{ a: 1 }]], false);
  assert.equal(fs.existsSync(path.join(d, 'new.xlsx')), false);
  assert.deepEqual(leftovers(d), []);
});

test('a sink on a dry run writes nothing but checks columns and limits and says what it would do', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  const log: string[] = [];
  await writeAll({ path: f }, [[{ a: 1 }, { a: 2 }]], true, { dryRun: true, log: (l) => log.push(l) });
  assert.equal(fs.existsSync(f), false);
  assert.deepEqual(log, [`would write 2 rows to ${f}`]);
  await assert.rejects(writeAll({ path: f }, [[{ a: 1 }], [{ b: 2 }]], true, { dryRun: true }), /column "b", which is not in the header/);
  fs.writeFileSync(f, 'x');
  log.length = 0;
  await writeAll({ path: f, mode: 'overwrite' }, [[{ a: 1 }]], true, { dryRun: true, log: (l) => log.push(l) });
  assert.deepEqual(log, [`would replace ${f} with 1 row`]);
  assert.equal(fs.readFileSync(f, 'utf8'), 'x');
});

test('a sink says what is wrong with its configuration and its rows', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await assert.rejects(excelAdapter.sink!({ path: f, mode: 'append' as never }, io()), /"append" is not supported: a workbook is always written whole/);
  await assert.rejects(excelAdapter.sink!({ path: f, mode: 'x' as never }, io()), /mode must be one of create, overwrite/);
  await assert.rejects(excelAdapter.sink!({ path: path.join(d, 'out.csv') }, io()), /ends in \.xlsx/);
  await assert.rejects(excelAdapter.sink!({ path: path.join(d, 'no/such/out.xlsx') }, io()), /folder .* does not exist/);
  await assert.rejects(excelAdapter.sink!({ path: '-' }, io()), /standard input or output/);
  await assert.rejects(excelAdapter.sink!({ path: f, sheet: 'a/b' }, io()), /character Excel does not allow/);
  await assert.rejects(excelAdapter.sink!({ path: f, sheet: 'x'.repeat(32) }, io()), /longer than 31/);
  await assert.rejects(excelAdapter.sink!({ path: f, sheet: '' }, io()), /sheet name is empty/);
  await assert.rejects(writeAll({ path: f }, [[{ a: 1 }], [{ a: 1, b: 2 }]]), /column "b", which is not in the header \(a\)/);
  assert.deepEqual(leftovers(d), []);
  assert.equal(fs.existsSync(f), false);
  await assert.rejects(writeAll({ path: f }, [[{ a: Number.NaN }]]), /NaN, which Excel cannot hold/);
  await assert.rejects(writeAll({ path: f }, [[{ a: 'x'.repeat(32768) }]]), /longer than 32767 characters/);
  await assert.rejects(excelAdapter.sink!({ path: path.join(d, 'z.xlsx'), columns: ['a', 'a'] }, io()), /twice/);
});

test('a sink refuses more rows than a sheet holds', async () => {
  const d = dir();
  const sink = await excelAdapter.sink!({ path: path.join(d, 'big.xlsx'), header: false }, io({ dryRun: true }));
  const batch = Array.from({ length: 1048576 }, () => ({ a: 1 }));
  await sink.write(batch);
  await assert.rejects(sink.write([{ a: 1 }]), /more than 1048576 rows/);
});

test('a sink streams a large sheet in batches and the source reads every row back', async () => {
  const d = dir();
  const f = path.join(d, 'big.xlsx');
  const sink = await excelAdapter.sink!({ path: f }, io());
  const total = 30000;
  for (let i = 0; i < total; i += 1000) await sink.write(Array.from({ length: 1000 }, (_, k) => ({ n: i + k, s: `row ${i + k}`, d: new Date(Date.UTC(2020, 0, 1) + (i + k) * 86400000) })));
  await sink.close(true);
  let count = 0;
  let last: Row | undefined;
  const source = await excelAdapter.source!({ path: f }, io({ batchSize: 4096 }));
  for await (const b of source.batches()) {
    count += b.length;
    last = b[b.length - 1];
  }
  await source.close();
  assert.equal(count, total);
  assert.deepEqual(last, { n: total - 1, s: `row ${total - 1}`, d: new Date(Date.UTC(2020, 0, 1) + (total - 1) * 86400000) });
});

test('the written file is a valid zip that unzip accepts', async () => {
  const d = dir();
  const f = path.join(d, 'out.xlsx');
  await writeAll({ path: f }, [SAMPLE]);
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync('unzip', ['-t', f], { encoding: 'utf8' });
  if (r.error) return; // no unzip here
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /No errors detected/);
  // and the sheet inflates with plain zlib too
  const raw = fs.readFileSync(f);
  assert.ok(zlib.inflateRawSync(raw.subarray(raw.indexOf(Buffer.from('[Content_Types].xml')) + 19, raw.indexOf(Buffer.from('[Content_Types].xml')) + 19 + 200), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).length > 0);
});

// -- command ------------------------------------------------------------------------------------------

async function run(...args: string[]): Promise<{ code: number; stdout: string }> {
  let code = -1;
  const stdout = await captureStdout(async () => {
    code = await excelCommand.run(ctx, args);
  });
  return { code, stdout };
}

test('pf excel show, columns and sheets', async () => {
  const d = dir();
  const f = await makeBook(path.join(d, 'in.xlsx'), { sheets: [{ name: 'Main', xml: MAIN_SHEET }, { name: 'Other', xml: '<dimension ref="A1:B5"/><sheetData/>' }], shared: SHARED });
  const columns = await run('columns', f);
  assert.equal(columns.code, 0);
  assert.equal(columns.stdout, 'id\nname\nborn\nok\n');
  assert.deepEqual(JSON.parse((await run('columns', f, '--json')).stdout), ['id', 'name', 'born', 'ok']);

  const shown = await run('show', f, '--json');
  assert.equal(shown.code, 0);
  assert.deepEqual(JSON.parse(shown.stdout)[0], { id: 1, name: 'Ann', born: '2023-03-15T00:00:00.000Z', ok: true });
  const text = await run('show', f);
  assert.match(text.stdout, /Bob & Co/);
  assert.match(text.stdout, /2023-03-15T12:00:00\.000Z/);
  assert.equal(JSON.parse((await run('show', f, '--limit', '1', '--json')).stdout).length, 1);
  assert.equal(JSON.parse((await run('show', f, '--sheet', 'Other', '--json')).stdout).length, 0);

  const sheets = JSON.parse((await run('sheets', f, '--json')).stdout);
  assert.deepEqual(sheets, [
    { name: 'Main', index: 1, state: 'visible', dimension: 'A1:D4', rows: 4, columns: 4 },
    { name: 'Other', index: 2, state: 'visible', dimension: 'A1:B5', rows: 5, columns: 2 },
  ]);
  assert.match((await run('sheets', f)).stdout, /Other/);
});

test('pf excel: usage errors exit 2, a bad file exits 1, bare shows the usage', async () => {
  const d = dir();
  assert.equal((await run()).code, 0);
  assert.match((await run()).stdout, /pf excel show/);
  assert.equal((await run('bogus')).code, 2);
  assert.equal((await run('show')).code, 2);
  assert.equal((await run('show', 'a', 'b')).code, 2);
  assert.equal((await run('show', 'a.xlsx', '--limit', '0')).code, 2);
  assert.equal((await run('sheets', 'a.xlsx', '--sheet', 'x')).code, 2);
  assert.equal((await run('show', path.join(d, 'missing.xlsx'))).code, 1);
  fs.writeFileSync(path.join(d, 'a.csv'), 'a\n1\n');
  assert.equal((await run('sheets', path.join(d, 'a.csv'))).code, 1);
});
