import { afterAll, describe, expect, test } from '@jest/globals';
import { scanAddresses } from '../src/sentinel/address';
import { findContacts, replaceContacts } from '../src/sentinel/contacts';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractBuffer, largeTextPieces, xlsxSheets } from '../src/sentinel/extract';
import { locate } from '../src/sentinel/locate';
import { columnLetter, readTable, safeColumnName } from '../src/sentinel/table';

const phones = (t: string) => findContacts(t).map((c) => c.value);

/** A minimal uncompressed zip, enough for a worksheet. */
function zip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const n = Buffer.from(name);
    const d = Buffer.from(body);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(d.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    local.push(l, n, d);
    central.push(c, n);
    at += 30 + n.length + d.length;
  }
  const dir = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(dir.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...local, dir, e]);
}
const s = (ref: string, v: string) => `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
const n = (ref: string, v: string) => `<c r="${ref}"><v>${v}</v></c>`;
const workbook = (rows: string) => zip({ '[Content_Types].xml': '<Types/>', 'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${rows}</sheetData></worksheet>` });

describe('amounts and order numbers are not phones', () => {
  test.each(['641.0256410', '6410.256410', 'paid $987.6543210 today', 'PO No 9876501234', 'P.O. Number: 9876501234', 'purchase order # 9876501234', 'Amount USD\tNote\n64102.56410\tx'])('ignores %s', (t) => {
    expect(phones(t)).toEqual([]);
  });
  test.each([
    '9876501234', '98765.01234', 'mob: 987.6501234', 'call Asha on 9876.501234', '9876501234.0', '987.650.1234', 'no 9876501234', 'depot no 9876501234',
    'Name,Phone\nAsha,987.6501234', 'Name,Amount\nAsha,9876501234', 'Name,Contact Amount\nAsha,98765.01234', 'Name,Note\nAsha,98765.01234',
  ])('still flags %s', (t) => {
    expect(phones(t)).toEqual(['9876501234']);
  });
  test('a number seen in both a phone and a money column is a phone', () => {
    expect(phones('Amount,Phone\n98765.01234,98765.01234')).toEqual(['9876501234']);
  });
  test('safe copy keeps amounts and replaces phones', () => {
    const out = replaceContacts('Name,Amount,Mobile\nAsha,641.0256410,987.6501234\nRavi,64102.56410,PO No 9812345670\nMeena,5,9876501234.0', () => 'CODE');
    expect(out).toBe('Name,Amount,Mobile\nAsha,641.0256410,CODE\nRavi,64102.56410,PO No 9812345670\nMeena,5,CODE.0');
  });
});

describe('formats that cannot be read: amounts in the raw bytes are not phones', () => {
  const raw = (t: string) => findContacts(t, { raw: 'plain' }).map((c) => c.value);
  // Alone, and run together the way newer pandas stores text cells.
  test.each(['64102.56410', '641.0256410', '987.650.1234', '12.0064102.564125.5', '5.0044207946.0958'])('ignores %s', (t) => expect(raw(t)).toEqual([]));
  test.each(['9876501234', '98765 01234', '987-650-1234', '+91 98765.01234', 'mob: 98765.01234', '9876501234.0'])('still reports %s', (t) => expect(raw(t)).toEqual(['9876501234']));
  test('the same number in readable text is still a phone', () => expect(phones('64102.56410')).toEqual(['6410256410']));
  const pickle = (cell: string) => Buffer.concat([Buffer.from([0x80, 5, 0x95, 0, 0, 0, 0]), Buffer.from([0x8c, cell.length]), Buffer.from(cell), Buffer.from([0x94, 0x2e])]);
  test('a pickle stays blocked either way, and is marked as raw', async () => {
    for (const cell of ['64102.56410', '9876501234']) expect(await extractBuffer(pickle(cell), 'pkl')).toMatchObject({ status: 'unscannable', raw: 'plain' });
  });
  test('compressed bytes: digits mean nothing, an email is still reported', async () => {
    const r = await extractBuffer(Buffer.from('PAR1\0$9876501234\0asha.k@donormail.in\0'), 'parquet');
    expect(r).toMatchObject({ status: 'unscannable', raw: 'packed' });
    expect(findContacts(r.text!, { raw: 'packed' }).map((c) => c.kind)).toEqual(['email']);
  });
  test('an unknown binary is not marked: it is only blocked when something is found', async () => {
    expect(await extractBuffer(pickle('64102.56410'), 'bin')).not.toHaveProperty('raw');
  });
});

describe('numbers side by side in command output', () => {
  const printed = (t: string) => findContacts(t, { printed: true }).map((c) => c.value);
  test.each(['0  61234  98765.50', '61234 98765.5', '12  6123   456789  2020', '61234\t54321', '2024 6123 456789', '612  345  6789', '0.001234 5678901', '61234 -98765.5'])('columns: %s', (t) => expect(printed(t)).toEqual([]));
  test.each([
    '98765 01234', '0  Asha  98765 01234  5000', '61234  98765 01234', '91  98765 01234', '61234  9876501234', '9876501234  500.5', '9876501234.0', '987 650 1234',
    '+91 98765  01234', 'mobile: 98765  01234', '61234  98765  9876501234',
  ])('still a phone: %s', (t) => expect(printed(t)).toContain('9876501234'));
  test.each(['61234  98765.50', '61234\t54321'])('outside command output nothing changes: %s', (t) => expect(phones(t)).toHaveLength(1));
});

describe('address words in unrelated columns', () => {
  const head = 'Gift ID,Name,Campaign Description,Gift Date\n';
  test('not an address', () => expect(scanAddresses(`${head}G1,Asha Lane,Hostel Street Fund,12-3-2020`).findings).toHaveLength(0));
  test('an address inside one cell still counts', () => expect(scanAddresses(`${head}G1,Asha,"Flat 2, Rose Apts, MG Road",12-3-2020`).findings).toHaveLength(1));
  test('an address spread over address columns still counts', () => expect(scanAddresses('Name,House No,Locality,City,Pincode\nAsha,Flat 2,MG Road,Pune,411001').findings).toHaveLength(1));
  test('a list of addresses without a header still counts', () => expect(scanAddresses('Rose Villa, MG Road, Pune\nFlat 4, MG Road, Pune 411001').findings.length).toBeGreaterThan(0));
});

describe('tables', () => {
  test('quotes, line breaks in cells, CRLF and BOM', () => {
    const t = readTable('\ufeffName,Note\r\n"A ""B"", C","x\ny"\r\nD,z')!;
    expect(t.header).toEqual(['Name', 'Note']);
    expect([...t.rows()].map((r) => [r.row, r.cells])).toEqual([[2, ['A "B", C', 'x\ny']], [3, ['D', 'z']]]);
  });
  test('column letters', () => expect([0, 19, 25, 26, 701, 702].map(columnLetter)).toEqual(['A', 'T', 'Z', 'AA', 'ZZ', 'AAA']));
  test('only real headings are ever named', () => {
    expect(safeColumnName('Amount in US Dollars Description')).toBe('Amount in US Dollars Description');
    for (const v of ['Asha Kulkarni', 'asha@acme.in', 'phone 9876501234', 'Pune', '', undefined]) expect(safeColumnName(v)).toBeNull();
  });
  test('Excel leaves out empty cells and rows: columns and rows still line up', () => {
    const buf = workbook(`<row r="1">${s('A1', 'Name')}${s('B1', 'Note')}${s('C1', 'Amount')}</row><row r="2"/><row r="4">${s('A4', 'Asha')}${n('C4', '64102.56410')}</row>`);
    expect(xlsxSheets(buf)).toEqual(['Name,Note,Amount\n\n\nAsha,,64102.56410']);
  });
});

describe('large text files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-large-'));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pieces = (data: Buffer | string, chunk: number) => {
    const p = path.join(tmp, 'f');
    fs.writeFileSync(p, data);
    const g = largeTextPieces(p, 10, chunk);
    return g && [...g];
  };
  const body = 'name,phone\n' + 'आशा,9876501234\n'.repeat(40);
  test.each([['UTF-8', Buffer.from(body)], ['UTF-16 with BOM', Buffer.from('\ufeff' + body, 'utf16le')], ['UTF-16 without BOM', Buffer.from(body.replace(/आशा/g, 'Asha'), 'utf16le')]])('%s: nothing lost, rows never split', (_n, data) => {
    const got = pieces(data, 101)!;
    expect(got.length).toBeGreaterThan(5);
    expect(got.map((x) => x.text).join('').match(/9876501234/g)).toHaveLength(40);
    for (const x of got.slice(0, -1)) expect(x.text.endsWith('\n')).toBe(true);
    expect(got.map((x) => x.last).lastIndexOf(true)).toBe(got.length - 1);
  });
  test('one endless line: a value on the join is still whole', () => {
    const got = pieces('x '.repeat(3000) + '9876501234' + ' x'.repeat(3000), 6005)!;
    expect(got.some((x) => findContacts(x.text).length === 1)).toBe(true);
  });
  test('small files and binaries are left to the normal route', () => {
    expect(pieces('short', 100)).toBeNull();
    expect(pieces(Buffer.from([0x50, 0x4b, 3, 4, ...Array(50).fill(0)]), 100)).toBeNull();
  });
});

describe('password-protected files', () => {
  const ole = (...names: string[]) => {
    const b = Buffer.alloc(2048);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0]).copy(b);
    names.forEach((x, i) => b.write(x, 512 + i * 128, 'utf16le'));
    return b;
  };
  test('locked Office file', async () => expect(await extractBuffer(ole('EncryptionInfo', 'EncryptedPackage'))).toMatchObject({ status: 'unscannable', locked: true }));
  test('an old .xls is not called locked: Claude could read it', async () => {
    const r = await extractBuffer(ole('Workbook'));
    expect(r.status).toBe('unscannable');
    expect(r).not.toHaveProperty('locked');
  });
});

describe('Office files of any size', () => {
  const doc = (files: Record<string, string>) => zip({ '[Content_Types].xml': '<Types/>', ...files });
  test('contacts found before an unreadable part are kept', async () => {
    const r = await extractBuffer(doc({ 'word/document.xml': '<w:p><w:t>asha.k@donormail.in</w:t></w:p>', 'word/media/a.png': '\x89PNG broken' , 'word/embeddings/x.zip': 'PK\u0003\u0004 broken' }));
    expect(r.status).toBe('unscannable');
    expect(findContacts(r.text!)).toHaveLength(1);
  });
  test('text is read before pictures, and pictures are skipped once it is enough', async () => {
    const media = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`ppt/media/${i}.zip`, 'PK\u0003\u0004 broken']));
    const r = await extractBuffer(doc({ ...media, 'ppt/slides/slide9.xml': '<a:p><a:t>9876501234</a:t></a:p>' }), '', 0, { enough: (t) => findContacts(t).length > 0 });
    expect(r).toMatchObject({ status: 'ok', partial: true });
    expect(findContacts(r.text!)).toHaveLength(1);
  });
  test('out of time is never "clean"', async () => {
    const r = await extractBuffer(doc({ 'word/document.xml': '<w:p/>' }), '', 0, { deadline: Date.now() - 1 });
    expect(r.status).toBe('unscannable');
  });
  test('Excel: strings no cell uses, headers, links and pivot copies are still read', async () => {
    const r = await extractBuffer(doc({
      'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><t>left@donormail.in</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData><headerFooter><oddHeader>head@donormail.in</oddHeader></headerFooter></worksheet>',
      'xl/worksheets/_rels/sheet1.xml.rels': '<R><Relationship Target="mailto:link@donormail.in"/></R>',
      'xl/pivotCache/pivotCacheRecords1.xml': '<r><s v="pivot@donormail.in"/></r>',
    }));
    expect(findContacts(r.status === 'ok' ? r.text : '').map((c) => c.value).sort()).toEqual(['head@donormail.in', 'left@donormail.in', 'link@donormail.in', 'pivot@donormail.in']);
  });
  test('old .xls: readable contacts are reported', async () => {
    const b = Buffer.alloc(2048);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0]).copy(b);
    b.write('asha.k@donormail.in', 701, 'utf16le');
    const r = await extractBuffer(b);
    expect(r.status).toBe('unscannable');
    expect(findContacts(r.text!)).toHaveLength(1);
  });
});

describe('locate', () => {
  test('column, rows and shape, without values', () => {
    const csv = 'Name,Mobile,Comments\nAsha,98765 01234,x\nRavi,,"write to ravi.k@donormail.in"\nMeena,9812345670,"Flat 2, Rose Apts, MG Road"';
    const where = locate([csv], findContacts(csv), true);
    expect(where).toEqual([
      { type: 'Phone Number', table: null, column: 'B', columnName: 'Mobile', cells: 2, rows: [2, 4], shape: '##### #####' },
      { type: 'Email Address', table: null, column: 'C', columnName: 'Comments', cells: 1, rows: [3], shape: null },
      { type: 'Street Address', table: null, column: 'C', columnName: 'Comments', cells: 1, rows: [4], shape: null },
    ]);
    expect(JSON.stringify(where)).not.toMatch(/Asha|ravi|98765|donormail|Rose/);
  });
  test('no header row: letter only', () => {
    const csv = 'Asha,Kulkarni,Pune\nRavi,Iyer,9876501234';
    expect(locate([csv], findContacts(csv), false)).toMatchObject([{ column: 'C', columnName: null, rows: [2] }]);
  });
  test('Excel: 5.5 amounts pass, a real phone is placed correctly', async () => {
    const make = (extra: string) => workbook(`<row r="1">${s('A1', 'Name')}${s('B1', 'Note')}${s('C1', 'Amount')}</row><row r="2">${s('A2', 'Asha')}${n('C2', '64102.56410')}</row>${extra}`);
    const clean = await extractBuffer(make(''));
    const dirty = await extractBuffer(make(`<row r="9">${n('B9', '9876501234')}</row>`));
    if (clean.status !== 'ok' || dirty.status !== 'ok') throw new Error('not read');
    expect(findContacts(clean.text, { tables: clean.tables })).toEqual([]);
    const c = findContacts(dirty.text, { tables: dirty.tables });
    expect(locate(dirty.tables!, c, true)).toMatchObject([{ column: 'B', rows: [9], cells: 1 }]);
  });
});
