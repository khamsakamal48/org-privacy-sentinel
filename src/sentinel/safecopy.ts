/**
 * Safe copy: replace every email and phone in a file with a stable code
 * (EMAIL_0001, PHONE_0001) so the work can still be done with Claude. Runs
 * entirely on the user's machine; Claude never sees the original.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Contact, findContacts, replaceContacts } from './contacts.js';
import { extractFile, xlsxSheets } from './extract.js';

export interface SafeCopy { outputs: string[]; key: string | null; replaced: number }

const MAX_COPY_BYTES = 100 * 1024 * 1024;
const TABLE = new Set(['csv', 'tsv']);
const KEEP_EXT = new Set(['csv', 'tsv', 'txt', 'md', 'json', 'jsonl', 'ndjson', 'xml', 'yaml', 'yml', 'html', 'htm', 'log', 'sql']);

/** Never overwrite: pick a free name. */
function freeName(p: string): string {
  const e = path.extname(p);
  let out = p;
  for (let i = 2; fs.existsSync(out); i++) out = `${p.slice(0, p.length - e.length)}-${i}${e}`;
  return out;
}

export async function makeSafeCopy(source: string): Promise<SafeCopy> {
  const ext = path.extname(source).slice(1).toLowerCase();
  const stem = path.join(path.dirname(source), path.basename(source, path.extname(source)));
  const raw = fs.statSync(source).size <= MAX_COPY_BYTES ? fs.readFileSync(source) : null;
  let parts: string[] | null = null;
  let outExt = 'txt';
  if (raw && raw.subarray(0, 2).toString('latin1') === 'PK') {
    const sheets = xlsxSheets(raw);
    if (sheets && sheets.length > 0) {
      parts = sheets;
      outExt = 'csv';
    }
  }
  if (!parts) {
    const x = await extractFile(source);
    if (x.status !== 'ok') throw new Error(x.status === 'unscannable' ? x.reason : 'its format is not supported');
    parts = [x.view ?? x.text];
    if (KEEP_EXT.has(ext)) outExt = ext;
  }

  const codes = new Map<string, string>();
  const rows: string[] = [];
  const counts = { email: 0, phone: 0 };
  const token = (kind: Contact['kind'], value: string): string => {
    const k = kind + value;
    let code = codes.get(k);
    if (!code) {
      code = `${kind.toUpperCase()}_${String(++counts[kind]).padStart(4, '0')}`;
      codes.set(k, code);
      rows.push(`${code},${value}`);
    }
    return code;
  };
  const cleaned = parts.map((part) => {
    let t = replaceContacts(part, token);
    if (findContacts(t).length > 0) {
      // Something disguised is left: drop the cell, or the whole line if needed.
      t = t
        .split('\n')
        .map((line) => {
          if (findContacts(line).length === 0) return line;
          const sep = ext === 'tsv' ? '\t' : ',';
          const cells = line.split(sep).map((c) => (findContacts(c).length > 0 ? '[REMOVED]' : c)).join(sep);
          return (TABLE.has(outExt) && findContacts(cells).length === 0) ? cells : '[LINE REMOVED]';
        })
        .join('\n');
    }
    if (findContacts(t).length > 0) throw new Error('some contact details could not be removed automatically');
    return t;
  });

  const outputs: string[] = [];
  cleaned.forEach((t, i) => {
    if (cleaned.length > 1 && !t.trim()) return;
    const p = freeName(`${stem}${cleaned.length > 1 ? `-sheet${i + 1}` : ''}.safe.${outExt}`);
    fs.writeFileSync(p, t, { flag: 'wx' });
    outputs.push(p);
  });
  let key: string | null = null;
  if (rows.length > 0) {
    key = freeName(`${stem}.PRIVATE-KEY-do-not-share.csv`);
    fs.writeFileSync(key, `code,original\n${rows.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  }
  return { outputs, key, replaced: codes.size };
}
