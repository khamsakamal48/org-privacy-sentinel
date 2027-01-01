/**
 * Where did a contact come from?
 *
 * Contacts Claude finds with its own web tools are research results and stay
 * usable for the rest of that session. Everything else is data someone supplied.
 * Only salted hashes are stored, never the values.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getCacheDir } from '../hook/setup.js';
import { Contact } from './contacts.js';

export const WEB_TOOLS = new Set(['WebSearch', 'WebFetch']);
/** Tools that print what a command wrote. The files it opens are checked in full before it runs. */
export const isCommandTool = (name: string): boolean => /(?:^|__)(?:bash|powershell|bashoutput|taskoutput)$/i.test(name);
/** Tools whose content is written by Claude, from data that already passed the checks. */
export const AUTHORING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'TodoWrite', 'ToolSearch']);

const file = (session: string): string =>
  path.join(getCacheDir(), `sentinel-web-${crypto.createHash('sha256').update(session).digest('hex').slice(0, 24)}.txt`);
const tag = (session: string, c: Contact): string => crypto.createHash('sha256').update(`${session}|${c.kind}|${c.value}`).digest('hex').slice(0, 32);

export function remember(session: string | undefined, contacts: Contact[]): void {
  if (!session || contacts.length === 0) return;
  fs.mkdirSync(getCacheDir(), { recursive: true });
  // Append-only, so hooks running in parallel can't lose each other's entries.
  fs.appendFileSync(file(session), contacts.map((c) => tag(session, c)).join('\n') + '\n');
}

export function dropKnown(session: string | undefined, contacts: Contact[]): Contact[] {
  if (!session || contacts.length === 0) return contacts;
  let known: Set<string>;
  try {
    known = new Set(fs.readFileSync(file(session), 'utf-8').split('\n'));
  } catch {
    return contacts;
  }
  return contacts.filter((c) => !known.has(tag(session, c)));
}

const PRIVATE_HOSTS = [
  'docs.google.com', 'drive.google.com', 'sheets.google.com', 'spreadsheets.google.com', 'googleusercontent.com', 'script.google.com', 'forms.gle',
  'onedrive.live.com', '1drv.ms', 'sharepoint.com', 'office.com', 'dropbox.com', 'dropboxusercontent.com', 'box.com', 'icloud.com', 'wetransfer.com', 'we.tl', 'mega.nz', 'mediafire.com',
  'airtable.com', 'notion.so', 'notion.site', 'zoho.com', 'zoho.in', 'smartsheet.com', 'coda.io',
  'pastebin.com', 'paste.ee', 'hastebin.com', 'rentry.co', 'dpaste.com', 'dpaste.org', 'ghostbin.com', 'controlc.com', 'justpaste.it', 'gist.github.com', 'gist.githubusercontent.com',
  'transfer.sh', 'file.io', '0x0.st', 'tmpfiles.org', 'catbox.moe', 'ngrok.io', 'ngrok.app', 'ngrok-free.app', 'trycloudflare.com', 'loca.lt', 'webhook.site', 'requestbin.com',
];

/** Why a URL counts as private or user-supplied data rather than public research; null if it is public. */
export function privateUrlReason(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return 'the address is not valid';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only public web pages are allowed';
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(h)) return 'it points to a machine address, not a public website';
  if (!h.includes('.') || /\.(?:local|internal|lan|home|corp|intranet|localhost|localdomain)$/.test(h)) return 'it is an internal address';
  if (/(?:^|\.)(?:nip|sslip|xip)\.io$|(?:^|\.)localtest\.me$|(?:^|\.)lvh\.me$/.test(h)) return 'it is an internal address';
  if (PRIVATE_HOSTS.some((d) => h === d || h.endsWith('.' + d))) return 'it is a file-sharing or paste site';
  return null;
}
