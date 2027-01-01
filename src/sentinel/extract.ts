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
import { foldedRun } from './base64.js';

export type RawBytes = 'plain' | 'packed';

export type Extracted =
  /** `view` is a tidy version for people to read, when `text` holds duplicates or file internals. */
  | { status: 'ok'; text: string; view?: string; /** Tables inside it, as CSV. */ tables?: string[]; /** Stopped early, because enough was found and the rest was slow. */ partial?: boolean }
  /** A program or other binary with no readable document inside. */
  | { status: 'opaque'; text: string }
  /** `locked`: needs a password, so Claude cannot read it either. */
  | { status: 'unscannable'; reason: string; locked?: boolean; /** `text` is raw bytes of a format that cannot be read, not words someone wrote. `packed`: compressed bytes. */ raw?: RawBytes; /** What could be read before giving up. */ text?: string; tables?: string[] };

export interface ExtractOptions {
  /** Give up at this time, with what was read so far. */
  deadline?: number;
  /** After a while, slow steps (reading pictures) are skipped once this says the text is enough to decide. */
  enough?: (text: string) => boolean;
}
export const EXTRACT_MS = 45_000;
const SLOW_AFTER_MS = 5_000;
/** More pictures than this are not read once contacts were found in the text. */
export const MANY = 5;

/** Decides, before each slow step, whether to go on. `add` collects text; nothing is checked twice. */
export class Progress {
  private readonly started = Date.now();
  private unchecked: string[] = [];
  private found = false;
  constructor(private readonly opts: ExtractOptions) {}
  add(text: string): void { this.unchecked.push(text); }
  outOfTime(): boolean { return Date.now() > (this.opts.deadline ?? this.started + EXTRACT_MS); }
  /** `many`: a lot of slow work is left, so do not even start it. */
  canStop(many = false): boolean {
    if (!this.opts.enough || (!many && Date.now() - this.started < SLOW_AFTER_MS && !this.outOfTime())) return false;
    this.found ||= this.opts.enough(this.unchecked.join('\n'));
    this.unchecked = [];
    return this.found;
  }
}

export type BinaryReader = (data: Buffer, opts: ExtractOptions) => Promise<Extracted>;

/** PDF and image readers need WebAssembly and are supplied by the compiled binary (native/). */
const readers: { pdf?: BinaryReader; image?: BinaryReader } = {};
export function registerReaders(r: { pdf?: BinaryReader; image?: BinaryReader }): void {
  Object.assign(readers, r);
}

/** Larger plain text is read in pieces. */
export const MAX_SCAN_BYTES = 30 * 1024 * 1024;
/** Office files, PDFs, archives and pictures. */
export const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_UNZIPPED = 400 * 1024 * 1024;
const MAX_ENTRIES = 3000;

const unscannable = (reason: string): Extracted => ({ status: 'unscannable', reason });
export const locked = (): Extracted => ({ status: 'unscannable', reason: 'it is password-protected', locked: true });

/** Office files with a password keep the real document in a stream of this name (directory entries sit on 128-byte steps). */
function isEncryptedOffice(b: Buffer): boolean {
  const has = (name: string): boolean => {
    const n = Buffer.from(name + '\0', 'utf16le');
    for (let i = b.indexOf(n); i >= 0; i = b.indexOf(n, i + 2)) if (i % 128 === 0) return true;
    return false;
  };
  return has('EncryptedPackage') && has('EncryptionInfo');
}

const DATA_CONTAINER_EXT = new Set([
  'xls', 'doc', 'ppt', 'xlsb', 'mdb', 'accdb', 'db', 'sqlite', 'sqlite3', 'parquet', 'feather', 'arrow', 'orc', 'avro', 'pkl', 'pickle',
  'npy', 'npz', 'h5', 'hdf5', 'rds', 'rdata', 'sav', 'dta', 'sas7bdat', 'dbf', 'pst', 'ost', 'msg', 'rar', '7z', 'xz', 'bz2', 'zst', 'numbers', 'pages',
  'heic', 'heif', 'avif', 'jxl', 'psd', 'ai', 'xps', 'pub', 'vsd', 'one', 'gpg', 'pgp', 'enc', 'age',
]);

/** Parquet, ORC, Avro and archives: compressed inside. */
// eslint-disable-next-line no-control-regex
const PACKED = /^(?:PAR1|ORC|Obj\x01|Rar!|7z\xbc\xaf|BZh|\xfd7zXZ|\x28\xb5\x2f\xfd)/;

const CHUNK_BYTES = 8 * 1024 * 1024;

export interface TextPiece { text: string; last: boolean }

/** A text file over the normal limit, in pieces cut at line ends; null when it is not plain text. */
export function largeTextPieces(p: string, minBytes = MAX_SCAN_BYTES, chunkBytes = CHUNK_BYTES): Generator<TextPiece> | null {
  let fd: number;
  let size: number;
  let head = Buffer.alloc(8192);
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size <= minBytes) return null;
    size = st.size;
    fd = fs.openSync(p, 'r');
  } catch {
    return null;
  }
  let encoding = 'utf-8';
  try {
    head = head.subarray(0, fs.readSync(fd, head, 0, head.length, 0));
    const container = head.subarray(0, 1024).includes('%PDF-') || isImage(head) || starts(head, 0x50, 0x4b) || starts(head, 0x1f, 0x8b) || starts(head, 0xd0, 0xcf, 0x11, 0xe0) || isTar(head) || isMail(head);
    if (container || decodeText(head) === null) {
      fs.closeSync(fd);
      return null;
    }
    let even = 0;
    let odd = 0;
    head.forEach((c, i) => { if (c === 0) i % 2 ? odd++ : even++; });
    if (starts(head, 0xff, 0xfe) || odd > head.length * 0.15) encoding = 'utf-16le';
    if (starts(head, 0xfe, 0xff) || even > head.length * 0.15) encoding = 'utf-16be';
  } catch {
    fs.closeSync(fd);
    return null;
  }
  return (function* () {
    try {
      const decoder = new TextDecoder(encoding);
      const buf = Buffer.alloc(chunkBytes);
      let rest = '';
      for (let pos = 0; pos < size; ) {
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (n === 0) break;
        pos += n;
        const last = pos >= size;
        const text = rest + decoder.decode(buf.subarray(0, n), { stream: !last }).replace(/\0+/g, '\n');
        const cut = last ? text.length : text.lastIndexOf('\n') + 1;
        // One endless line: overlap the pieces, so nothing is split between them.
        if (cut === 0) {
          yield { text, last };
          rest = text.slice(-2000);
        } else {
          yield { text: text.slice(0, cut), last };
          rest = text.slice(cut);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  })();
}

export async function extractFile(p: string, opts: ExtractOptions = {}): Promise<Extracted> {
  let data: Buffer;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return unscannable('it is not a regular file');
    if (st.size > MAX_FILE_BYTES) return unscannable('it is too large to check (over 200 MB)');
    data = fs.readFileSync(p);
  } catch {
    return unscannable('it could not be opened for checking');
  }
  return extractBuffer(data, path.extname(p).slice(1).toLowerCase(), 0, opts);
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

/** Files that are read by their own reader, never as text. */
export function isContainer(b: Buffer): boolean {
  return isImage(b) || b.subarray(0, 1024).includes('%PDF-') || starts(b, 0x50, 0x4b, 3, 4) || starts(b, 0x1f, 0x8b, 8) || starts(b, 0xd0, 0xcf, 0x11, 0xe0);
}

/** A saved email or mailbox: attachments sit inside it as encoded text, so it is never read in pieces. */
function isMail(head: Buffer): boolean {
  return /^(?:From |(?:Return-Path|Received|Delivered-To|MIME-Version|Message-ID|From|To|Subject|Date|X-[\w-]+):[ \t])/i.test(head.subarray(0, 200).toString('latin1').trimStart());
}

// Base64 of: PDF, PNG, JPEG, GIF, WebP, zip/Office, gzip, old Office.
const EMBEDDED = /(?<![A-Za-z0-9+/])(?:JVBERi0|iVBORw0KGg|\/9j\/|R0lGOD|UklGR|UEsDB|H4sIA|0M8R4KGx)/g;
/** Smaller pictures are icons. */
const MIN_PICTURE = 2000;

/** Files carried inside text as base64: email attachments, pictures in web pages and notebooks. */
export function embeddedFiles(text: string): Buffer[] {
  const out: Buffer[] = [];
  const re = new RegExp(EMBEDDED.source, 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const { data, end } = foldedRun(text, m.index);
    re.lastIndex = Math.max(end, re.lastIndex); // a later line may look like a start
    if (data.length < 150) continue;
    const b = Buffer.from(data, 'base64');
    if (isContainer(b) && (b.length >= MIN_PICTURE || !isImage(b))) out.push(b);
  }
  return out;
}

async function withEmbedded(text: string, depth: number, opts: ExtractOptions): Promise<Extracted> {
  const files = embeddedFiles(text);
  if (!files.length) return { status: 'ok', text };
  const progress = new Progress(opts);
  const parts = [text];
  const tables = [text];
  progress.add(text);
  let failure = '';
  for (const f of files) {
    if (progress.canStop(files.length > MANY)) return { status: 'ok', text: parts.join('\n'), view: text, tables, partial: true };
    if (progress.outOfTime()) { failure ||= 'there was not enough time to check every picture or attachment inside it'; break; }
    const inner = await extractBuffer(f, '', depth + 1, opts);
    if (inner.text) { parts.push(inner.text); progress.add(inner.text); }
    if (inner.status !== 'opaque' && inner.tables) tables.push(...inner.tables);
    if (inner.status === 'unscannable') failure ||= `a picture or attachment inside it: ${inner.reason}`;
  }
  const all = parts.join('\n');
  return failure ? { status: 'unscannable', reason: failure, text: all, tables } : { status: 'ok', text: all, view: text, tables };
}

/** The header of a .tar entry carries a checksum of itself. */
function isTar(b: Buffer, at = 0): boolean {
  if (b.length < at + 512 || b[at] === 0) return false;
  const want = parseInt(b.subarray(at + 148, at + 156).toString('latin1').replace(/\0/g, ' ').trim(), 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : b[at + i];
  return sum === want;
}

async function extractTar(b: Buffer, depth: number, opts: ExtractOptions): Promise<Extracted> {
  const progress = new Progress(opts);
  const parts: string[] = [];
  const tables: string[] = [];
  let failure = '';
  let count = 0;
  for (let at = 0; at + 512 <= b.length && b[at] !== 0; ) {
    const size = parseInt(b.subarray(at + 124, at + 136).toString('latin1').replace(/\0/g, ' ').trim() || '0', 8);
    if (!isTar(b, at) || !Number.isFinite(size) || at + 512 + size > b.length) { failure ||= 'the archive is damaged or in an unsupported format'; break; }
    if (++count > MAX_ENTRIES) { failure ||= 'the archive holds too many files to check'; break; }
    if (progress.canStop()) return { status: 'ok', text: parts.join('\n'), tables, partial: true };
    if (progress.outOfTime()) { failure ||= 'there was not enough time to check everything inside it'; break; }
    const name = b.subarray(at, at + 100).toString('utf-8').replace(/\0.*$/s, '');
    const inner = await extractBuffer(b.subarray(at + 512, at + 512 + size), path.extname(name).slice(1).toLowerCase(), depth + 1, opts);
    for (const t of [name, inner.text ?? '']) if (t) { parts.push(t); progress.add(t); }
    if (inner.status === 'unscannable') failure ||= `"${path.basename(name)}" inside it: ${inner.reason}`;
    tables.push(...((inner.status !== 'opaque' && inner.tables) || (inner.text ? [inner.text] : [])));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  const text = parts.join('\n');
  return failure ? { status: 'unscannable', reason: failure, text, tables } : { status: 'ok', text, tables };
}

export async function extractBuffer(b: Buffer, ext = '', depth = 0, opts: ExtractOptions = {}): Promise<Extracted> {
  if (b.length === 0) return { status: 'ok', text: '' };
  if (depth > 4) return unscannable('it has too many archives nested inside each other');
  if (b.subarray(0, 1024).includes('%PDF-')) return readers.pdf ? readers.pdf(b, opts) : unscannable('PDF reading is not available here');
  if (isImage(b)) return readers.image ? readers.image(b, opts) : unscannable('image reading is not available here');
  if (starts(b, 0x50, 0x4b, 3, 4) || starts(b, 0x50, 0x4b, 5, 6)) return extractZip(b, depth, opts);
  if (starts(b, 0x1f, 0x8b)) {
    try {
      return await extractBuffer(zlib.gunzipSync(b, { maxOutputLength: MAX_UNZIPPED }), '', depth + 1, opts);
    } catch {
      return unscannable('the compressed file could not be opened');
    }
  }
  if (starts(b, 0xd0, 0xcf, 0x11, 0xe0)) {
    if (isEncryptedOffice(b)) return locked();
    // Text in these is stored as is, but numbers are not: contacts seen here are
    // real, while seeing none proves nothing.
    return { status: 'unscannable', reason: 'it is an old-format or password-protected Office file (save it as .xlsx, .docx or .pptx without a password)', raw: 'plain', text: readableStrings(b) };
  }
  if (isTar(b)) return extractTar(b, depth, opts);
  const text = decodeText(b);
  if (text !== null) return withEmbedded(text, depth, opts);
  if (DATA_CONTAINER_EXT.has(ext) || /^(?:SQLite format 3|PAR1|Rar!|7z\xbc\xaf|BZh|\xfd7zXZ|ORC|Obj\x01|BM)/.test(b.subarray(0, 16).toString('latin1')) || b.subarray(4, 8).toString('latin1') === 'ftyp') {
    return { status: 'unscannable', reason: 'its format cannot be checked (.csv and .xlsx files can be)', raw: PACKED.test(b.subarray(0, 8).toString('latin1')) ? 'packed' : 'plain', text: readableStrings(b) };
  }
  if (b.length > MAX_SCAN_BYTES) return unscannable('it is too large to check');
  return { status: 'opaque', text: readableStrings(b) };
}

/** Unknown binary: the readable strings inside it, in both common encodings (UTF-16 may start on an odd byte). */
function readableStrings(b: Buffer): string {
  const part = b.subarray(0, MAX_SCAN_BYTES);
  return [part.toString('latin1'), part.toString('utf16le'), part.subarray(1).toString('utf16le')].map((s) => s.replace(/[^\x20-\x7e\n]+/g, '\n')).join('\n');
}

/** Text in UTF-8, UTF-16 (with or without BOM) or a legacy single-byte encoding; null if binary. */
export function decodeText(b: Buffer): string | null {
  const wide = starts(b, 0xff, 0xfe, 0, 0) ? 'readUInt32LE' : starts(b, 0, 0, 0xfe, 0xff) ? 'readUInt32BE' : null;
  if (wide) {
    const out: string[] = [];
    for (let i = 4; i + 4 <= b.length; i += 4) { const c = b[wide](i); out.push(c <= 0x10ffff ? String.fromCodePoint(c) : '\n'); }
    return out.join('');
  }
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

const columnIndex = (ref = ''): number => [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

const NON_UTF8 = (b: Buffer): boolean => starts(b, 0xff, 0xfe) || starts(b, 0xfe, 0xff) || b.subarray(0, 64).includes(0);
const asUtf8 = (b: Buffer): Buffer => (NON_UTF8(b) ? Buffer.from(decodeText(b) ?? '') : b);
const XML_SLICE = 4 * 1024 * 1024;

/** A large XML part as strings of a few MB, cut after `end` (such as "row>"). */
function* xmlSlices(b: Buffer, end: string): Generator<string> {
  for (let pos = 0; pos < b.length; ) {
    let to = Math.min(pos + XML_SLICE, b.length);
    if (to < b.length) {
      let cut = b.lastIndexOf(end, to);
      if (cut < pos) cut = b.indexOf(end, to);
      to = cut < 0 ? b.length : cut + end.length;
    }
    yield b.toString('utf-8', pos, to);
    pos = to;
  }
}

/** One worksheet as CSV text. Marks the shared strings it uses. */
function sheetText(data: Buffer, shared: string[], used: Uint8Array, outOfTime: () => boolean): { text: string; cut: boolean } {
  const lines: string[] = [];
  let gaps = 0;
  for (const xml of xmlSlices(asUtf8(data), 'row>')) {
    if (outOfTime()) return { text: lines.join('\n'), cut: true };
    for (const row of xml.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
      // Empty rows and cells may be left out of the file: put them back, so that
      // columns line up and row numbers match what Excel shows.
      const at = Number(/\br="(\d+)"/.exec(row[1])?.[1] ?? 0);
      for (; lines.length < at - 1 && gaps < 10_000; gaps++) lines.push('');
      const cells: string[] = [];
      const formulas: string[] = [];
      for (const c of (row[2] ?? '').matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
        const body = c[2] ?? '';
        const v = (/^<v>([^<]*)<\/v>$/.exec(body) ?? /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body))?.[1];
        let cell: string;
        if (v !== undefined && c[1].includes('t="s"')) {
          cell = shared[Number(v)] ?? '';
          used[Number(v)] = 1;
        } else {
          const inline = body.includes('t') ? [...body.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((t) => t[1]).join('') : '';
          cell = decodeXml(inline || v || '');
          if (/^\d(?:\.\d+)?E\+?\d+$/i.test(cell)) cell = String(Number(cell));
        }
        const formula = body.includes('f>') ? /<(?:\w+:)?f\b[^>]*>([\s\S]*?)<\/(?:\w+:)?f>/.exec(body)?.[1] : undefined;
        const col = columnIndex(/\br="([A-Z]{1,3})\d+"/.exec(c[1])?.[1]);
        while (cells.length < col && col < 1000) cells.push('');
        cells.push(cell);
        if (formula) formulas.push(decodeXml(formula));
      }
      cells.push(...formulas);
      lines.push(cells.map((x) => (/[,"\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x)).join(','));
    }
  }
  return { text: lines.join('\n'), cut: false };
}

const SHARED_STRINGS = /(?:^|\/)sharedStrings\.xml$/i;
const WORKSHEET = /(?:^|\/)worksheets\/[^/]+\.xml$/i;

interface Workbook { sheets: string[]; /** Text outside the cells: strings no cell uses, headers, links, lists. */ rest: string; cut: boolean; size: number }

function readWorkbook(entries: ZipEntry[], outOfTime: () => boolean = () => false): Workbook | null {
  const out: Workbook = { sheets: [], rest: '', cut: false, size: 0 };
  const shared: string[] = [];
  const read = (e: ZipEntry): Buffer | null => {
    const b = e.read();
    out.size += b?.length ?? 0;
    return out.size > MAX_UNZIPPED ? null : b;
  };
  for (const e of entries.filter((x) => SHARED_STRINGS.test(x.name))) {
    const b = read(e);
    if (!b) return null;
    for (const xml of xmlSlices(asUtf8(b), 'si>')) {
      for (const si of xml.matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)) {
        shared.push(decodeXml([...(si[1] ?? '').matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((t) => t[1]).join('')));
      }
    }
  }
  const used = new Uint8Array(shared.length);
  const order = (n: string) => Number(/(\d+)\.xml$/.exec(n)?.[1] ?? 0);
  for (const e of entries.filter((x) => WORKSHEET.test(x.name)).sort((a, b) => order(a.name) - order(b.name))) {
    if (out.cut) break;
    const raw = read(e);
    if (!raw) return null;
    const b = asUtf8(raw);
    const s = sheetText(b, shared, used, outOfTime);
    out.sheets.push(s.text);
    out.cut ||= s.cut;
    const from = b.indexOf('sheetData>');
    const to = b.lastIndexOf('sheetData>');
    out.rest += '\n' + xmlText(from < 0 || to === from ? b.toString('utf-8') : b.toString('utf-8', 0, from) + '>' + b.toString('utf-8', to + 10));
  }
  if (shared.length) out.rest += '\n' + shared.filter((_, i) => !used[i]).join('\n');
  return out;
}

/** Worksheets as CSV text, for the safe-copy tool. */
export function xlsxSheets(buf: Buffer): string[] | null {
  const entries = zipEntries(buf);
  return entries && (readWorkbook(entries)?.sheets ?? null);
}

const OFFICE_BODY = /^(?:word\/(?:document|header\d*|footer\d*|comments|footnotes|endnotes)|ppt\/(?:slides|notesSlides)\/[^/]+|content)\.xml$/i;

async function extractZip(buf: Buffer, depth: number, opts: ExtractOptions): Promise<Extracted> {
  const entries = zipEntries(buf);
  if (!entries) return unscannable('the archive is damaged or in an unsupported format');
  if (entries.length > MAX_ENTRIES) return unscannable('the archive holds too many files to check');
  const files = entries.filter((e) => !e.name.endsWith('/'));
  if (files.length && files.every((e) => e.encrypted)) return locked();
  const progress = new Progress(opts);
  const parts: string[] = [];
  const body: string[] = [];
  const tables: string[] = [];
  const add = (t: string): void => { parts.push(t); progress.add(t); };
  add(entries.map((e) => e.name).join('\n'));
  // One part that cannot be read does not hide what is in the others.
  let failure = files.some((e) => e.encrypted) ? 'part of it is password-protected' : '';
  if (files.some((e) => /^xl\/workbook\.bin$/i.test(e.name))) failure ||= 'numbers in an .xlsb workbook cannot be checked (save it as .xlsx)';
  if (files.some((e) => /\.iwa$/i.test(e.name))) failure ||= 'Apple Numbers, Pages and Keynote files cannot be checked (export it as .xlsx, .docx or .pptx)';
  const result = (partial = false): Extracted => {
    const text = parts.join('\n');
    const t = tables.length ? { tables } : {};
    if (failure && !partial) return { status: 'unscannable', reason: failure, text, ...t };
    return { status: 'ok', text, ...(body.length ? { view: body.join('\n\n') } : {}), ...t, ...(partial ? { partial } : {}) };
  };
  const office = entries.some((e) => e.name === '[Content_Types].xml' || e.name === 'mimetype');
  const isXml = (e: ZipEntry): boolean => office && /\.(?:xml|rels|vml)$/i.test(e.name);
  let total = 0;
  const workbook = office && files.some((e) => /^xl\//i.test(e.name));
  if (workbook && !failure) {
    const w = readWorkbook(files, () => progress.outOfTime());
    if (!w) failure = 'it is damaged or too large to check once unpacked';
    else {
      total = w.size;
      tables.push(...w.sheets);
      w.sheets.forEach(add);
      add(w.rest);
      if (w.cut) failure = 'it is too large to check in time';
    }
  }
  // Text first, pictures and attachments last: they are slow, and often not needed to decide.
  const slow = files.filter((x) => !isXml(x));
  for (const e of [...files.filter(isXml), ...slow]) {
    if (e.encrypted) continue;
    // Fonts, themes and styles never carry people's data.
    if (office && /(?:^|\/)(?:theme\d*|styles|fontTable|webSettings|settings)\.xml$|\.(?:odttf|fntdata|ttf|emf|wmf)$/i.test(e.name)) continue;
    if (workbook && (SHARED_STRINGS.test(e.name) || WORKSHEET.test(e.name))) continue;
    if (!isXml(e) && progress.canStop(slow.length > MANY)) return result(true);
    if (progress.outOfTime()) {
      failure ||= 'there was not enough time to check everything inside it';
      break;
    }
    const data = e.read();
    if (!data) {
      failure ||= `"${path.basename(e.name)}" inside it could not be opened`;
      continue;
    }
    total += data.length;
    if (total > MAX_UNZIPPED) {
      failure ||= 'it is too large to check once unpacked';
      break;
    }
    if (isXml(e)) {
      const xml = decodeText(data) ?? '';
      const t = xmlText(xml);
      add(t);
      // A pivot table keeps its own copy of the data, in attributes.
      if (/pivotCache/i.test(e.name)) add(decodeXml([...xml.matchAll(/\sv="([^"]{3,2000})"/g)].map((m) => m[1]).join('\n')));
      if (OFFICE_BODY.test(e.name)) body.push(t.replace(/\n{3,}/g, '\n\n').trim());
      continue;
    }
    const inner = await extractBuffer(data, path.extname(e.name).slice(1).toLowerCase(), depth + 1, opts);
    if (inner.text) add(inner.text);
    if (inner.status === 'unscannable') failure ||= `"${path.basename(e.name)}" inside it: ${inner.reason}`;
    else if (inner.status === 'ok' && inner.partial) return result(true);
    if (!office) tables.push(...((inner.status !== 'opaque' && inner.tables) || (inner.text ? [inner.text] : [])));
  }
  return result();
}
