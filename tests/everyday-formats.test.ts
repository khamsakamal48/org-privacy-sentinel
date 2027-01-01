/** Contacts the way people really write and store them, and ordinary text that looks similar. Every contact here is invented. */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, test } from '@jest/globals';
import { findContacts, replaceContacts } from '../src/sentinel/contacts';
import { embeddedFiles, extractBuffer, largeTextPieces } from '../src/sentinel/extract';
import { collect } from '../src/sentinel/guard';
import { locate } from '../src/sentinel/locate';
import * as os from 'os';

const values = (t: string, printed = false) => findContacts(t, { printed }).map((c) => c.value);
const formats = path.join(__dirname, 'fixtures', 'formats');
const xlsx = fs.readFileSync(path.join(formats, 'donors.xlsx'));
const png = fs.readFileSync(path.join(formats, 'donors.png'));
const fold = (b: Buffer): string => b.toString('base64').replace(/.{76}/g, '$&\n');

describe('found', () => {
  test.each([
    ['US number in a phone column', 'name,phone\nAsha,4155552671', '4155552671'],
    ['below an introduction', 'Here is the list:\n\nname,phone\nAsha,4155552671', '4155552671'],
    ['Markdown table', '| Name | Phone |\n|---|---|\n| Asha | 4155552671 |', '4155552671'],
    ['list under a heading', 'Phone numbers\n4155552671', '4155552671'],
    ['cell with a line break before it', 'name,address,phone\nAsha,"12 Park\nPune",4155552671', '4155552671'],
    ['US number after a label', 'phone: 4155552671', '4155552671'],
    ['JSON field', '{"contact_number": "4155552671"}', '4155552671'],
    ['JSON inside JSON', '{\\"homePhone\\":\\"4155552671\\"}', '4155552671'],
    ['HTML table row', '<td>Phone</td><td>4155552671</td>', '4155552671'],
    ['foreign number without +', 'mobile 971501234567', '971501234567'],
    ['landline without its leading 0', 'name,phone\nAsha,2225767890', '2225767890'],
    ['landline, no gap', 'name,phone\nAsha,02225767890', '02225767890'],
    ['landline 91-22-', '91-22-25767890', '02225767890'],
    ['landline with a slash', '022/25767890', '02225767890'],
    ['STD code in its own column', 'std code,phone\n022,25767890', '25767890'],
    ['local number after a label', 'Tel: 25767890', '25767890'],
    ['5-3-2', '98765 012 34', '9876501234'],
    ['4-4-2', '9876-5012-34', '9876501234'],
    ['comma in the middle', 'call 98765, 01234', '9876501234'],
    ['comma after a label', 'mobile 98765,43210', '9876543210'],
    ['two lines', '+91 98765\n01234', '9876501234'],
    ['commas as in an amount', 'name\tphone\nAsha\t9,876,501,234', '9876501234'],
    ['name in front', 'Asha9876501234', '9876501234'],
    ['name behind', '9876501234Asha', '9876501234'],
    ['at the rate', 'asha.k at the rate gmail dot com', 'asha.k@gmail.com'],
    ['at the rate, real dot', 'asha at the rate donormail.in', 'asha@donormail.in'],
    ['word at, real dot', 'asha.k at gmail.com', 'asha.k@gmail.com'],
    ['bold part', 'asha.k@<b>donormail.in</b>', 'asha.k@donormail.in'],
    ['bold half of a number', '98765<b>01234</b>', '9876501234'],
    ['quoted-printable', 'EMAIL;ENCODING=QUOTED-PRINTABLE:asha.k=40donor=\nmail.in', 'asha.k@donormail.in'],
  ])('%s', (_n, text, value) => expect(values(text)).toContain(value));

  test('the word before an address is not part of it', () => {
    expect(values('Many thanks. asha.k@donormail.in')).toEqual(['asha.k@donormail.in']);
    expect(findContacts('Hello. me@ourteam.in', { allowedValues: ['me@ourteam.in'] })).toEqual([]);
  });
  test('an address and a number written as one', () => {
    expect(values('asha.k@donormail.in9876501234').sort()).toEqual(['9876501234', 'asha.k@donormail.in']);
  });
  test('printed table: phones by column, amounts left alone', () => {
    const t = '       name       phone      amount\n0      Asha  4155552671  12345678.5\n1      Ravi  2225767890        12.0';
    expect(values(t, true)).toEqual(['4155552671', '2225767890']);
  });
  test('an address folded over two lines of encoded text', () => {
    for (let pad = 30; pad < 60; pad++) expect(values(fold(Buffer.from(`${'x '.repeat(pad)}asha.k@donormail.in and more text after it`)))).toContain('asha.k@donormail.in');
  });
  test('connector fields keep their name', () => {
    expect(values(collect({ donor: { phone: 4155552671, phones: ['2225767890'], amount: 4155552672 } }).text)).toEqual(['4155552671', '2225767890']);
  });
});

test.each([
  'Phone Type,Count\nHome,12345678', 'Last Contact Date,Name\n2024-03-31,Asha', 'Contact ID,Name\n10023456,Asha', 'Mobile Revenue,Year\n12345678,2024', 'mobile: 12,500,000 users',
  'mobile 2023-24 2024-25', 'phone 2019 2020 2021', 'iPhone 4155552671', 'automobile 12345678', 'hotel: 12345678', 'Order9876501234', 'chunk9876501234', '/p/Shoe9876501234', 'order 7123 12 2024',
  'interest at the rate of 12.5 in 2024', 'grew at the rate of inflation. In 2024', 'sold at amazon.in', 'sign in at gmail.com', '<b>61234</b> <b>54321</b>', '<span>98765</span><span>43210</span>',
  'amounts 61234, 54321, 99887', 'ids 98765,43210', '98765\n43210\n61234', 'width=40px.in', 'name,phone\nAsha,555-0100', 'name,phone\nAsha,1234567890', 'phone,city,amount\n,Pune,12345678',
  '"phone_count": 12345678', '"telephone_verified_at": 1733700000', 'ph 7.4 1234567', 'Contact,Amount\nAsha,12345678', 'phone    1499\nid       1499\namount   12345678', '4155552671', 'total 2225767890',
])('not a contact: %s', (t) => expect(values(t)).toEqual([]));

test('safe copy covers phone columns and keeps the rest', () => {
  const out = replaceContacts('id,phone,amount\n4155552671,4155552671,7\n2,"2,225,767,890",5\n3,PO No 9812345670,6', (k) => k.toUpperCase());
  expect(out).toBe('id,phone,amount\nPHONE,PHONE,7\n2,"PHONE",5\n3,PO No 9812345670,6');
  expect(replaceContacts('phone: 4155552671\nAsha9876501234\na.k@donormail.in9876501234', (k) => k.toUpperCase())).toBe('phone: PHONE\nAsha PHONE\nEMAIL PHONE');
});

test('the alert names the column of such a phone', () => {
  const t = 'Name,Phone\nAsha,4155552671\nRavi,2225767890';
  expect(locate([t], findContacts(t), false)).toMatchObject([{ column: 'B', columnName: 'Phone', cells: 2, rows: [2, 3] }]);
});

describe('files inside files', () => {
  const stopped = async (b: Buffer, ext = '') => {
    const x = await extractBuffer(b, ext);
    return findContacts(x.text ?? '', { tables: x.status === 'opaque' ? undefined : x.tables }).length > 0 ? 'contacts' : x.status;
  };
  const tar = (name: string, data: Buffer): Buffer => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(data.length.toString(8).padStart(11, '0'), 124);
    h.write('        ', 148);
    h.write('ustar', 257);
    h.write(h.reduce((a, c) => a + c, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512), Buffer.alloc(1024)]);
  };
  const mail = (b: Buffer): string => `Subject: list\nMIME-Version: 1.0\nContent-Transfer-Encoding: base64\n\n${fold(b)}\n`;

  test('workbook attached to a saved email, in a tar, and in JSON', async () => {
    expect(await stopped(Buffer.from(mail(xlsx)), 'eml')).toBe('contacts');
    expect(await stopped(tar('donors.xlsx', xlsx), 'tar')).toBe('contacts');
    expect(await stopped(Buffer.from(JSON.stringify({ data: fold(xlsx) })), 'json')).toBe('contacts');
  });
  test('a clean tar passes, a damaged one does not', async () => {
    const good = tar('a.txt', Buffer.from('hello'));
    expect(await stopped(good)).toBe('ok');
    good.write('77777777777', 124);
    good.write('        ', 148);
    good.write(good.subarray(0, 512).reduce((a, c) => a + c, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    expect(await stopped(good)).toBe('unscannable');
  });
  test('pictures in web pages are found, icons are not', () => {
    const page = (b: Buffer) => `<img src="data:image/png;base64,${b.toString('base64')}">`;
    expect(embeddedFiles(page(png))).toHaveLength(1);
    expect(embeddedFiles(page(png.subarray(0, 900)))).toHaveLength(0);
  });
  test('an attachment of several MB', async () => {
    const big = Buffer.concat([xlsx, Buffer.alloc(9_000_000, 65)]);
    expect(embeddedFiles(mail(big))[0]).toHaveLength(big.length);
  });
  test('a saved email is never read in pieces', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-mail-'));
    fs.writeFileSync(path.join(d, 'm.eml'), mail(xlsx));
    expect(largeTextPieces(path.join(d, 'm.eml'), 100)).toBeNull();
    fs.rmSync(d, { recursive: true });
  });
  test('UTF-32 text', async () => {
    const b = Buffer.from([0xff, 0xfe, 0, 0, ...[...'a.k@donormail.in'].flatMap((c) => [c.charCodeAt(0), 0, 0, 0])]);
    expect(await stopped(b)).toBe('contacts');
  });
});
