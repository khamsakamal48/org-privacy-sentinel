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
  'gofile.io', 'filebin.net', 'pixeldrain.com', 'sendspace.com', '4shared.com', 'terabox.com', '1fichier.com', 'workupload.com', 'swisstransfer.com', 'fromsmash.com', 'transfernow.net',
  'pcloud.com', 'sync.com', 'files.fm', 'drive.proton.me', 'photos.google.com', 'photos.app.goo.gl', 'mail.google.com', 'web.whatsapp.com',
  'transfer.sh', 'file.io', '0x0.st', 'tmpfiles.org', 'catbox.moe', 'ngrok.io', 'ngrok.app', 'ngrok-free.app', 'trycloudflare.com', 'loca.lt', 'webhook.site', 'requestbin.com',
];

/**
 * Sites that hold both public pages and whatever someone uploaded, and short
 * links that hide the real site. They may be opened, but contacts on them count
 * as supplied, not as research.
 */
const MIXED_HOSTS = [
  'raw.githubusercontent.com', 'objects.githubusercontent.com', 'media.githubusercontent.com', 'amazonaws.com', 'cloudfront.net', 'storage.googleapis.com', 'storage.cloud.google.com',
  'firebasestorage.googleapis.com', 'firebasestorage.app', 'core.windows.net', 'digitaloceanspaces.com', 'r2.dev', 'backblazeb2.com', 'wasabisys.com', 'supabase.co',
  'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com', 'herokuapp.com', 'onrender.com', 'replit.app', 'replit.dev', 'glitch.me', 'surge.sh', 'azurewebsites.net',
  'trello.com', 'atlassian.net', 'monday.com', 'asana.com', 'clickup.com', 'basecamp.com', 'slack.com', 'discord.com', 'discordapp.com', 't.me', 'canva.com', 'figma.com', 'miro.com', 'evernote.com',
  'typeform.com', 'jotform.com', 'surveymonkey.com', 'tally.so', 'sites.google.com', 'scribd.com', 'issuu.com', 'translate.goog',
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'rb.gy', 'cutt.ly', 'is.gd', 'v.gd', 'ow.ly', 'lnkd.in', 'shorturl.at', 't.ly', 'tiny.cc', 'rebrand.ly', 'buff.ly',
];
const DATA_FILE = /\.(?:csv|tsv|xlsx?|xlsb|xlsm|ods|jsonl?|ndjson|sql|db|sqlite3?|parquet|vcf|eml|mbox|zip|gz|tar)$/i;
const onHost = (h: string, list: string[]): boolean => list.some((d) => h === d || h.endsWith('.' + d));

/** The address inside another one: "web.archive.org/web/2026/https://...". */
const innerUrl = (u: URL): string | undefined => /^\/.*?(https?:\/{1,2}[^/].*)$/i.exec(u.pathname)?.[1].replace(/^(https?:)\/+/i, '$1//');

/** Contacts at this address are data someone put there, not public research. */
export function isSharedData(raw: string): boolean {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    const inner = innerUrl(u);
    if (inner && isSharedData(inner)) return true;
    return onHost(u.hostname.toLowerCase().replace(/\.$/, ''), MIXED_HOSTS) || DATA_FILE.test(decodeURIComponent(u.pathname)) || /[?&](?:format|output|exportformat)=(?:csv|tsv|xlsx?|json)(?:&|$)/i.test(u.search);
  } catch {
    return true;
  }
}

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
  if (onHost(h, PRIVATE_HOSTS)) return 'it is a file-sharing or paste site';
  // "docs-google-com.translate.goog", and readers that take the real address in the path.
  if (h.endsWith('.translate.goog') && onHost(h.slice(0, -15).replace(/--/g, '\0').replace(/-/g, '.').replace(/\0/g, '-'), PRIVATE_HOSTS)) return 'it is a file-sharing or paste site';
  const inner = innerUrl(u);
  if (inner) return privateUrlReason(inner);
  return null;
}
