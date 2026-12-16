/**
 * Data files handed to Claude.
 *
 * When a prompt or a command Claude runs refers to a data file (CSV, Excel,
 * JSON, text...), Claude may only ever print aggregates, so scanning tool
 * output alone under-reports. These helpers find such file paths, read the
 * file locally (never uploading it) and return its text for the same PII scan.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

export const DATA_EXTENSIONS = ['csv', 'tsv', 'txt', 'json', 'jsonl', 'ndjson', 'xlsx', 'xml', 'sql', 'log', 'md', 'yaml', 'yml'];

const EXT = DATA_EXTENSIONS.join('|');
// "quoted path.ext" | 'quoted path.ext' | bare-path.ext (no spaces)
const PATH_RE = new RegExp(
  `"([^"\\r\\n]{1,400}?\\.(?:${EXT}))"|'([^'\\r\\n]{1,400}?\\.(?:${EXT}))'|((?:[A-Za-z]:)?[\\w~.\\/\\\\@:-]{1,400}?\\.(?:${EXT}))(?![\\w])`,
  'gi'
);

/** Max file size we are willing to open. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Paths (absolute, existing regular files with a data extension) mentioned in `text`. */
export function extractFilePaths(text: string, cwd: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(PATH_RE)) {
    let raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw) continue;
    raw = raw.replace(/^@/, '').replace(/^file:\/\/\/?/i, '');
    if (/^https?:/i.test(raw)) continue;
    if (raw.startsWith('~')) raw = path.join(process.env.HOME || process.env.USERPROFILE || '', raw.slice(1));
    const abs = path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) ? raw : path.resolve(cwd, raw);
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size > 0 && st.size <= MAX_FILE_BYTES) out.add(path.normalize(abs));
    } catch {
      // not a file on this machine
    }
  }
  return [...out];
}

/** Stable identity for "already reported in this session". */
export function fileKey(p: string): string {
  try {
    const st = fs.statSync(p);
    return `${path.normalize(p).toLowerCase()}|${st.size}|${Math.floor(st.mtimeMs)}`;
  } catch {
    return path.normalize(p).toLowerCase();
  }
}

/** Read a data file as text, capped at maxChars. Excel .xlsx is unpacked locally. */
export function readDataFile(p: string, maxChars: number): { text: string; truncated: boolean } | null {
  try {
    const ext = path.extname(p).slice(1).toLowerCase();
    if (ext === 'xlsx') {
      const text = xlsxText(fs.readFileSync(p));
      return { text: text.slice(0, maxChars), truncated: text.length > maxChars };
    }
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, maxChars * 2));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      let text = buf.subarray(0, n).toString('utf-8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      if (text.includes('\u0000')) return null; // binary, not text
      return { text: text.slice(0, maxChars), truncated: fs.fstatSync(fd).size > n || text.length > maxChars };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// --- minimal .xlsx reader (zip + XML), no dependencies ----------------------

function unzipEntries(buf: Buffer, want: (name: string) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  // End of central directory record: scan backwards for its signature.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return out;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf-8');
    p += 46 + nlen + elen + clen;
    if (!want(name) || local + 30 > buf.length) continue;
    const lnlen = buf.readUInt16LE(local + 26);
    const lelen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lnlen + lelen;
    const data = buf.subarray(start, start + csize);
    try {
      if (method === 0) out.set(name, Buffer.from(data));
      else if (method === 8) out.set(name, zlib.inflateRawSync(data));
    } catch {
      // skip unreadable entry
    }
  }
  return out;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

/** Text of an .xlsx: one line per row, cells joined with commas (CSV-like, so address-column detection works). */
export function xlsxText(buf: Buffer): string {
  const files = unzipEntries(buf, (n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared: string[] = [];
  const ss = files.get('xl/sharedStrings.xml')?.toString('utf-8') ?? '';
  for (const si of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push(decodeXml([...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  }
  const lines: string[] = [];
  const sheets = [...files.keys()].filter((n) => n.startsWith('xl/worksheets/')).sort();
  for (const name of sheets) {
    const xml = files.get(name)!.toString('utf-8');
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const c of row[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = c[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(c[2])?.[1];
        const inline = /<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>/.exec(c[2])?.[1];
        if (/t="s"/.test(attrs) && v !== undefined) cells.push(shared[Number(v)] ?? '');
        else if (inline !== undefined) cells.push(decodeXml(inline));
        else if (v !== undefined) cells.push(decodeXml(v));
      }
      if (cells.length) lines.push(cells.map((x) => (/[,"]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x)).join(','));
    }
  }
  return lines.join('\n');
}
