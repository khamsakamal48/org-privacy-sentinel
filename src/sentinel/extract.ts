/**
 * Turn any file into text for the contact check.
 *
 * The type is decided by the file's CONTENT, never its extension, so renaming
 * donors.xlsx to notes.dat changes nothing. Anything that cannot be read
 * (encrypted, corrupt, too large, unsupported) is reported as `unscannable`,
 * and the caller blocks it: "could not check" is never treated as "clean".
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

export type Extracted =
  /** `view` is a tidy version for people to read, when `text` holds duplicates or file internals. */
  | { status: 'ok'; text: string; view?: string }
  /** A program or other binary with no readable document inside. */
  | { status: 'opaque'; text: string }
  | { status: 'unscannable'; reason: string };

export type BinaryReader = (data: Buffer) => Promise<Extracted>;

/** PDF and image readers need WebAssembly and are supplied by the compiled binary (native/). */
const readers: { pdf?: BinaryReader; image?: BinaryReader } = {};
export function registerReaders(r: { pdf?: BinaryReader; image?: BinaryReader }): void {
  Object.assign(readers, r);
}

export const MAX_SCAN_BYTES = 30 * 1024 * 1024;
const MAX_UNZIPPED = 120 * 1024 * 1024;
const MAX_ENTRIES = 3000;

const unscannable = (reason: string): Extracted => ({ status: 'unscannable', reason });

const DATA_CONTAINER_EXT = new Set([
  'xls', 'doc', 'ppt', 'xlsb', 'mdb', 'accdb', 'db', 'sqlite', 'sqlite3', 'parquet', 'feather', 'arrow', 'orc', 'avro', 'pkl', 'pickle',
  'npy', 'npz', 'h5', 'hdf5', 'rds', 'rdata', 'sav', 'dta', 'sas7bdat', 'dbf', 'pst', 'ost', 'msg', 'rar', '7z', 'xz', 'bz2', 'zst', 'numbers', 'pages',
  'heic', 'heif', 'avif', 'jxl', 'psd', 'ai', 'xps', 'pub', 'vsd', 'one', 'gpg', 'pgp', 'enc', 'age',
]);

export async function extractFile(p: string): Promise<Extracted> {
  let data: Buffer;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return unscannable('it is not a regular file');
    if (st.size > MAX_SCAN_BYTES) return unscannable('it is too large to check (over 30 MB)');
    data = fs.readFileSync(p);
  } catch {
    return unscannable('it could not be opened for checking');
  }
  return extractBuffer(data, path.extname(p).slice(1).toLowerCase());
}

const starts = (b: Buffer, ...bytes: number[]): boolean => bytes.every((x, i) => b[i] === x);

export function isImage(b: Buffer): boolean {
  return (
    starts(b, 0x89, 0x50, 0x4e, 0x47) ||
    starts(b, 0xff, 0xd8, 0xff) ||
    b.subarray(0, 4).toString('latin1') === 'GIF8' ||
    (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') ||
    starts(b, 0x49, 0x49, 0x2a, 0) ||
    starts(b, 0x4d, 0x4d, 0, 0x2a)
  );
}

export async function extractBuffer(b: Buffer, ext = '', depth = 0): Promise<Extracted> {
  if (b.length === 0) return { status: 'ok', text: '' };
  if (depth > 4) return unscannable('it has too many archives nested inside each other');
  if (b.subarray(0, 1024).includes('%PDF-')) return readers.pdf ? readers.pdf(b) : unscannable('PDF reading is not available here');
  if (isImage(b)) return readers.image ? readers.image(b) : unscannable('image reading is not available here');
  if (starts(b, 0x50, 0x4b, 3, 4) || starts(b, 0x50, 0x4b, 5, 6)) return extractZip(b, depth);
  if (starts(b, 0x1f, 0x8b)) {
    try {
      return await extractBuffer(zlib.gunzipSync(b, { maxOutputLength: MAX_UNZIPPED }), '', depth + 1);
    } catch {
      return unscannable('the compressed file could not be opened');
    }
  }
  if (starts(b, 0xd0, 0xcf, 0x11, 0xe0)) {
    return unscannable('it is an old-format or password-protected Office file (save it as .xlsx, .docx or .pptx without a password)');
  }
  const text = decodeText(b);
  if (text !== null) return { status: 'ok', text };
  if (DATA_CONTAINER_EXT.has(ext) || /^(?:SQLite format 3|PAR1|Rar!|7z\xbc\xaf|BZh|\xfd7zXZ|ORC|Obj\x01|BM)/.test(b.subarray(0, 16).toString('latin1')) || b.subarray(4, 8).toString('latin1') === 'ftyp') {
    return unscannable('its format cannot be checked');
  }
  // Unknown binary: look at the readable strings inside it, in both common encodings.
  return { status: 'opaque', text: b.toString('latin1').replace(/[^\x20-\x7e\n]+/g, '\n') + '\n' + b.toString('utf16le').replace(/[^\x20-\x7e\n]+/g, '\n') };
}

/** Text in UTF-8, UTF-16 (with or without BOM) or a legacy single-byte encoding; null if binary. */
export function decodeText(b: Buffer): string | null {
  if (starts(b, 0xff, 0xfe)) return b.subarray(2).toString('utf16le');
  if (starts(b, 0xfe, 0xff)) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString('utf16le');
  const sample = b.subarray(0, 8192);
  let evenNul = 0;
  let oddNul = 0;
  let control = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample[i];
    if (c === 0) i % 2 ? oddNul++ : evenNul++;
    else if (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 27) control++;
  }
  if (oddNul > sample.length * 0.3 && evenNul < sample.length * 0.05) return b.toString('utf16le');
  if (evenNul > sample.length * 0.3 && oddNul < sample.length * 0.05) return Buffer.from(b.subarray(0, b.length - (b.length % 2))).swap16().toString('utf16le');
  if (evenNul + oddNul > 0 && b.subarray(257, 262).toString('latin1') !== 'ustar') return null;
  if (control > sample.length * 0.02) return null;
  return b.toString('utf-8').replace(/\0+/g, '\n');
}

// --- zip, Office and OpenDocument -------------------------------------------

interface ZipEntry { name: string; encrypted: boolean; read: () => Buffer | null }

function zipEntries(buf: Buffer): ZipEntry[] | null {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) return null; // zip64
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf-8');
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    out.push({
      name,
      encrypted: (flags & 1) === 1,
      read: () => {
        try {
          const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
          const data = buf.subarray(start, start + csize);
          if (method === 0) return Buffer.from(data);
          if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED });
        } catch {
          // fall through
        }
        return null;
      },
    });
  }
  return out;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

/**
 * Visible text of an Office/ODF XML part. Word splits one address across many
 * runs, so runs are joined without a gap and only paragraph/cell ends break.
 * Attribute values (hyperlink targets, comments' authors) are appended.
 */
export function xmlText(xml: string): string {
  const attrs = [...xml.matchAll(/\s(?:Target|href|xlink:href|descr|title|office:value|office:string-value)="([^"]{3,2000})"/g)].map((m) => m[1]);
  const body = xml
    .replace(/<\/(?:w:p|a:p|text:p|text:h|w:tc|table:table-cell|si|c|row|t|v|text)>|<(?:w:br|w:tab|a:br|text:line-break|text:tab|text:s)\b[^>]*>/g, (m) => (/^<\/t>|^<\/text>/.test(m) ? '' : '\n'))
    .replace(/<[^>]{1,20000}>/g, '');
  return decodeXml(body + '\n' + attrs.join('\n'));
}

function sheetText(xml: string, shared: string[]): string {
  const lines: string[] = [];
  for (const row of xml.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
    const cells: string[] = [];
    for (const c of row[1].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const body = c[2] ?? '';
      const v = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1];
      const inline = [...body.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((t) => t[1]).join('');
      const formula = /<(?:\w+:)?f\b[^>]*>([\s\S]*?)<\/(?:\w+:)?f>/.exec(body)?.[1];
      let cell = /t="s"/.test(c[1]) && v !== undefined ? shared[Number(v)] ?? '' : decodeXml(inline || v || '');
      if (/^\d(?:\.\d+)?E\+?\d+$/i.test(cell)) cell = String(Number(cell));
      cells.push(cell);
      if (formula) cells.push(decodeXml(formula));
    }
    lines.push(cells.map((x) => (/[,"\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x)).join(','));
  }
  return lines.join('\n');
}

/** Worksheets as CSV text (used by the check and by the safe-copy tool). */
export function xlsxSheets(buf: Buffer): string[] | null {
  const entries = zipEntries(buf);
  if (!entries) return null;
  const read = (re: RegExp) => entries.filter((e) => re.test(e.name));
  const shared: string[] = [];
  for (const e of read(/(?:^|\/)sharedStrings\.xml$/i)) {
    const xml = e.read()?.toString('utf-8') ?? '';
    for (const si of xml.matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)) {
      shared.push(decodeXml([...(si[1] ?? '').matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((t) => t[1]).join('')));
    }
  }
  const order = (n: string) => Number(/(\d+)\.xml$/.exec(n)?.[1] ?? 0);
  return read(/(?:^|\/)worksheets\/[^/]+\.xml$/i)
    .sort((a, b) => order(a.name) - order(b.name))
    .map((e) => sheetText(e.read()?.toString('utf-8') ?? '', shared));
}

const OFFICE_BODY = /^(?:word\/(?:document|header\d*|footer\d*|comments|footnotes|endnotes)|ppt\/(?:slides|notesSlides)\/[^/]+|content)\.xml$/i;

async function extractZip(buf: Buffer, depth: number): Promise<Extracted> {
  const entries = zipEntries(buf);
  if (!entries) return unscannable('the archive is damaged or in an unsupported format');
  if (entries.length > MAX_ENTRIES) return unscannable('the archive holds too many files to check');
  if (entries.some((e) => e.encrypted)) return unscannable('it is password-protected');
  const parts: string[] = entries.map((e) => e.name);
  const body: string[] = [];
  let total = 0;
  if (entries.some((e) => /^xl\//i.test(e.name))) parts.push(...(xlsxSheets(buf) ?? []));
  const office = entries.some((e) => e.name === '[Content_Types].xml' || e.name === 'mimetype');
  for (const e of entries) {
    if (e.name.endsWith('/')) continue;
    // Fonts, themes and styles never carry people's data.
    if (office && /(?:^|\/)(?:theme\d*|styles|fontTable|webSettings|settings)\.xml$|\.(?:odttf|fntdata|ttf|emf|wmf)$/i.test(e.name)) continue;
    const data = e.read();
    if (!data) return unscannable(`"${path.basename(e.name)}" inside it could not be opened`);
    total += data.length;
    if (total > MAX_UNZIPPED) return unscannable('it is too large to check once unpacked');
    if (office && /\.(?:xml|rels|vml)$/i.test(e.name)) {
      const t = xmlText(decodeText(data) ?? '');
      parts.push(t);
      if (OFFICE_BODY.test(e.name)) body.push(t.replace(/\n{3,}/g, '\n\n').trim());
      continue;
    }
    const inner = await extractBuffer(data, path.extname(e.name).slice(1).toLowerCase(), depth + 1);
    if (inner.status === 'unscannable') return unscannable(`"${path.basename(e.name)}" inside it: ${inner.reason}`);
    parts.push(inner.text);
  }
  return { status: 'ok', text: parts.join('\n'), ...(body.length ? { view: body.join('\n\n') } : {}) };
}
