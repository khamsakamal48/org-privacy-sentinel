/**
 * Contact detector: the strict email / phone check used for BLOCKING.
 *
 * The general scanner (scanner/engine.ts) looks at text as written. People who
 * want to get past a filter don't write it that way, so this module also looks
 * at normalised views of the text: Unicode look-alikes, invisible characters,
 * "name [at] site [dot] com", digits spaced out or spelled out, base64, hex.
 *
 * Every pattern is bounded, so large files scan in linear time.
 */
import { Finding } from '../types/findings.js';
import { RESERVED_EMAIL_DOMAINS } from '../scanner/engine.js';
import { isNonPersonalAddress } from '../scanner/detectors.js';
import { isValidIndianMobile, isValidPhone } from '../scanner/pii.js';
import type { RawBytes } from './extract.js';
import { base64Runs } from './base64.js';
import { PHONE_WORD, columnPhones, labelledPhones } from './labelled.js';
import { isMoneyColumn, isPhoneColumn, readTable } from './table.js';

export type ContactKind = 'email' | 'phone';

export interface Contact {
  kind: ContactKind;
  /** Canonical value: lower-case email, or digits only (Indian numbers as 10 national digits). */
  value: string;
}

/** Counting stops here; the alert then says there may be more. */
export const MAX_CONTACTS = 500_000;

export interface ContactOptions {
  allowedDomains?: string[];
  allowedValues?: string[];
  /** Stop after this many distinct contacts. */
  limit?: number;
  /** Tables inside the text, as CSV. Default: the text itself, if it is one. */
  tables?: string[];
  columns?: () => ColumnNumbers;
  /** Take the text as a number already judged to be a phone. */
  exact?: boolean;
  /** Raw bytes of a file that stays blocked whatever is found: its amounts must not be reported as phones. In compressed bytes no run of digits means anything. */
  raw?: RawBytes;
  /** Printed by a command: numbers side by side are table columns, not one phone. */
  printed?: boolean;
}

const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]/g;
const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/gu;

/** Unicode decimal digits come in runs of ten starting at a zero; find the offset within the run. */
function asciiDigit(ch: string): string {
  const cp = ch.codePointAt(0) as number;
  let zero = cp;
  while (cp - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
  return String(cp - zero);
}

export function normalise(text: string): string {
  let t = text;
  // Plain ASCII needs none of the Unicode work.
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(t)) {
    t = t
      .normalize('NFKC')
      .replace(INVISIBLE, '')
      .replace(NON_ASCII_DIGIT, asciiDigit)
      .replace(/[\u2010-\u2015\u2212]/g, '-')
      .replace(/[\u00b7\u2022\u3002]/g, '.');
  }
  if (t.includes('&')) {
    t = t
      .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => safeCodePoint(parseInt(h, 16), m))
      .replace(/&#(\d{1,7});/g, (m, d) => safeCodePoint(Number(d), m))
      .replace(/&commat;/gi, '@')
      .replace(/&period;/gi, '.');
  }
  if (t.includes('%40')) t = t.replace(/%40/g, '@').replace(/%2b/gi, '+').replace(/%20/g, ' ');
  // Saved emails and contact cards say so when they write "@" as "=40".
  if (/quoted-printable/i.test(t)) t = t.replace(/=\r?\n/g, '').replace(/=([2-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (t.includes('\\')) t = t.replace(/\\[ux]\{?(00)?40\}?/gi, '@').replace(/\\@/g, '@');
  return t;
}

function safeCodePoint(n: number, fallback: string): string {
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback;
}

// --- emails -----------------------------------------------------------------

// Letters of any script are allowed: internationalised addresses are still addresses.
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+'-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?:\p{L}{2,24}|xn--[a-z0-9-]{2,30})(?![\p{L}\p{N}-])/gu;

/** A number typed straight after an address: "asha@site.in9876501234". */
const EMAIL_THEN_NUMBER = /(?<![\p{L}\p{N}._%+-])([\p{L}\p{N}._%+'-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?:com|in|org|net|edu|co|gov|ac|io|info))(\+?\d{6,15})(?![\p{L}\p{N}])/giu;
/** "asha.k at gmail.com" is an address; "sold at amazon.in" is not. */
const MAILBOX = /^(?:gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|rediffmail|icloud|protonmail|proton|aol|zoho|msn)$/i;

const COMMON_TLD = '(?:com|in|org|net|edu|co|gov|ac|io|info|us|uk|me|biz|ai|app|dev|nic|mil|sg|ae|au|ca|de|fr|nz|eu)';
const AT = '(?:\\s{0,3}[\\[({<|*_-]{1,2}\\s{0,3}(?:at|@)\\s{0,3}[\\])}>|*_-]{1,2}\\s{0,3}|\\s{0,3}@\\s{0,3}|\\s{1,3}at\\s{1,3}the\\s{1,3}rate(?:\\s{1,3}of)?\\s{1,3}|\\s{1,3}at\\s{1,3})';
const DOT = '(?:\\s{0,3}[\\[({<|*_-]{1,2}\\s{0,3}(?:dot|\\.)\\s{0,3}[\\])}>|*_-]{1,2}\\s{0,3}|\\s{0,3}\\.\\s{0,3}|\\s{1,3}dot\\s{1,3})';
const LOOSE_EMAIL = new RegExp(
  `(?<![A-Za-z0-9._%+-])([A-Za-z0-9_%+-]{1,40}(?:${DOT}[A-Za-z0-9_%+-]{1,40}){0,3})(${AT})([A-Za-z0-9-]{1,40}(?:${DOT}[A-Za-z0-9-]{1,40}){0,3}?)(${DOT})(${COMMON_TLD})(?![A-Za-z0-9])`,
  'gi'
);

function emailDomainAllowed(domain: string, allowed: string[]): boolean {
  const hit = (d: string) => domain === d.toLowerCase() || domain.endsWith('.' + d.toLowerCase());
  return RESERVED_EMAIL_DOMAINS.some(hit) || allowed.some(hit);
}

// --- phones -----------------------------------------------------------------

const S = '[ .\\-/_\\t()]{1,3}';
// Only a decimal point counts as "part of a longer number". A comma or dash is
// usually a CSV column or a list: "1,9876501234,5000" does contain a phone.
const NOT_BEFORE = '(?<![A-Za-z0-9+]|\\d\\.)';
const NOT_AFTER = '(?![A-Za-z0-9])';
const PREFIX = `(?:(?:\\+|00)?91(?:${S})?|0[ -]?)?`;
const PLUS_PREFIX = `(?:\\+|00)?91(?:${S})?`;

/** Indian mobiles in the groupings people use, plus evenly spaced digits. */
const IN_MOBILE = new RegExp(
  `${NOT_BEFORE}\\(?${PREFIX}\\)?(?:[6-9]\\d{9}|[6-9]\\d{4}${S}\\d{5}|[6-9]\\d{2}${S}\\d{3}${S}\\d{4}|[6-9]\\d{3}${S}\\d{3}${S}\\d{3}|[6-9]\\d{3}${S}\\d{6}|[6-9]\\d{5}${S}\\d{4}|[6-9]\\d{2}${S}\\d{7}|[6-9]\\d${S}\\d{4}${S}\\d{4})${NOT_AFTER}`,
  'g'
);
/** "98 76 50 12 34", unless it is a stretch of a longer row of small numbers. */
const PAIRED = /(?<![A-Za-z0-9]|\d[ .\-/_\t]{1,3})(?:(?:\+|00)?91[ .\-/_]{1,3})?[6-9]\d(?:([ .\-/_])\d{2})(?:\1\d{2}){3}(?![A-Za-z0-9])(?![ .\-/_\t]{1,3}\d)/g;
/** Every digit separated: "9 8 7 6 5 ..." or "9,8,7,6,...". */
const SPACED_DIGITS = /(?<![A-Za-z0-9]|\d[ .,_\-/*|])\+?\d(?:[ .,_\-/*|]{1,3}\d){9,13}(?![A-Za-z0-9])(?![ .,_\-/*|]{1,3}\d)/g;
/** With an explicit +91 any grouping counts. */
const IN_PLUS = new RegExp(`(?<![A-Za-z0-9])\\(?${PLUS_PREFIX.replace('?91', '91')}\\)?(?:[ .\\-/()]{0,2}\\d){10}(?!\\d)`, 'g');
/** Landlines: STD code with its leading 0 (or +91) and a separator, or the code in brackets. */
const IN_LANDLINE = new RegExp(
  `${NOT_BEFORE}(?:\\(0\\d{2,4}\\)[ -]{0,2}|0\\d{2,4}(?:[ -]{1,2}| [-/] |[./]))[2-7]\\d{2,3}[ .-]?\\d{3,4}${NOT_AFTER}`,
  'g'
);
const INTERNATIONAL = /(?<![A-Za-z0-9])(?:\+|00)[1-9](?:[ .\-/()]{0,2}\d){7,14}(?!\d)/g;
const US_FORMAT = /(?<![\w.-])(?:\+?1[ .-]?)?(?:\(\d{3}\)[ ]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-])/g;
/** "ph9876501234", "mob:98765...": a label glued to the number. */
const LABELLED = /(?:ph|phone|mob|mobile|tel|cell|call|contact|whatsapp|wa|no|num|number|m|p|t)[ \t:=.#_"'-]{0,4}((?:\+?91|0)?[6-9]\d{9})(?!\d)/gi;
const LABELLED_LANDLINE = /(?:ph|phone|tel|telephone|landline|office|residence|fax)[ \t:=.#_"'-]{1,4}(0\d{10})(?!\d)/gi;
/** Less usual groupings, always with one kind of gap and never inside a row of numbers. "7123 12 2024" ends in a year. */
const ODD_GROUPS =
  /(?<![A-Za-z0-9+.]|\d[ .,\-/\t]{1,3})(?:(?:\+?91|0)[ -])?(?:[6-9]\d{4}([ -])(?:\d{3}\1\d{2}|\d{2}\1\d{3})|[6-9]\d{3}([ -])(?:\d{4}\2\d{2}|\d{2}\2(?!(?:19|20)\d\d)\d{4})|[6-9]\d{6}[ -]\d{3})(?![A-Za-z0-9])(?![ .,\-/\t]{1,3}\d)/g;
/** "98765, 01234": amounts do not start with 0. */
const COMMA_SPLIT = /(?<![\w.+-]|\d[ ,]{1,2}|\b(?:zip|zips|codes?) )[6-9]\d{4}, 0\d{4}(?![\w]|[.,] ?\d)/g;
/** Two halves with a comma or a line break between them, after +91 or a label. */
const TWO_HALVES = new RegExp(`(?:\\+91[ -]?|${PHONE_WORD}[ \\t:=.#-]{0,4})([6-9]\\d{4})(?:[ ]?,[ ]?|[ -]?\\r?\\n[ \\t]*)(\\d{5})(?!\\d)`, 'gi');
/** "Asha9876501234". Words that start an id are left out. */
const AFTER_NAME = /(?<![A-Za-z0-9_\-/=&?.])(?!(?:Order|Invoice|Receipt|Ref|Reference|Txn|Transaction|Account|Item|Id|User|Case|Ticket|Image|Img|File|Screenshot|Donor|Gift|Test|Build|Batch|Product|Serial)\d)([A-Z][a-z]{2,20})((?:\+?91)?[6-9]\d{9})(?![A-Za-z0-9])/g;
const BEFORE_NAME = /(?<![\w.+\-/=&?])((?:\+?91|0)?[6-9]\d{9})([A-Z][a-z]{2,20})(?![A-Za-z0-9])/g;
/** "91-22-25767890" */
const LANDLINE_91 = /(?<![\w.+-])(?:\+?91)-\(?0?([1-8]\d{1,3})\)?-([2-7]\d{2,3}[ -]?\d{3,4})(?![\w-])/g;
/** Spreadsheet number formats: 9876501234.0 and 9.876501234E9. */
const FLOAT_PHONE = /(?<![\w.+-])((?:91)?[6-9]\d{9})\.0{1,2}(?!\d)/g;
const SCI_PHONE = /(?<![\w.+-])([6-9])\.(\d{7,9})[eE]\+?0?9(?!\d)/g;

// --- numbers that only look like phones --------------------------------------

/** Numbers with one dot, by the kind of column they sit in. */
export interface ColumnNumbers { money: Set<string>; phone: Set<string>; /** Every number in a phone column, digits only. */ listed: Set<string> }

export function columnNumbers(tables: string[]): ColumnNumbers {
  const out: ColumnNumbers = { money: new Set(), phone: new Set(), listed: new Set() };
  for (const text of tables) {
    for (const p of columnPhones(text)) out.listed.add(p.digits);
    const table = readTable(text);
    if (!table) continue;
    const kinds = table.header.map((h) => (isPhoneColumn(h) ? out.phone : isMoneyColumn(h) ? out.money : null));
    if (!kinds.some(Boolean)) continue;
    for (const { cells } of table.rows()) {
      kinds.forEach((set, i) => {
        if (set && cells[i]?.includes('.')) for (const m of cells[i].matchAll(/\d+\.\d+/g)) set.add(m[0]);
      });
    }
  }
  return out;
}

const LONE_DOT = /^\d{1,9}\.\d+$/;
const PHONE_LABEL = /(?:^|[^a-z])(?:ph|phone|mob|mobile|tel|telephone|cell|call|contact|whatsapp)(?![a-z])[^\d\n,;|\t]{0,20}$/i;
const PO_LABEL = /(?:^|[^a-z])(?:p\.?\s?o\.?|purchase\s+order)\s*(?:no|num|number|#)\.?\s*[:#-]?\s*$/i;

/**
 * "641.0256410" is an amount, not a phone, unless a label or its column says
 * phone. "98765.43210" is how some people do write phones, so that shape is an
 * amount only in a money column. A purchase order number is never a phone.
 */
function notAPhone(raw: string, before: string, columns: () => ColumnNumbers): boolean {
  if (/^\d{10}$/.test(raw)) return PO_LABEL.test(before);
  if (!LONE_DOT.test(raw)) return false;
  if (PHONE_LABEL.test(before) || columns().phone.has(raw)) return false;
  return /^\d{5}\.\d{5}$/.test(raw) ? columns().money.has(raw) : true;
}

/**
 * Raw bytes have no column names, and pandas stores text cells with no gap
 * between them ("12.0064102.5641"), so digits joined only by dots are amounts
 * unless a label says phone. Only for files that are blocked anyway.
 */
const DOTTED = /^\d+(?:\.\d+)+$/;
const rawAmount = (raw: string, before: string): boolean => DOTTED.test(raw) && !PHONE_LABEL.test(before);

/** Stands for an amount or a date in printed output: nothing can be joined across it. */
const GONE = '\u0001';
/** "1,234,567.890", "12,34,567", "98765.5", "1.2e+07", "2026-12-31 10:30:00". A number with two dots may be a phone, and so may "9876501234.0", which is how pandas prints one; "9876501234.45" is a large total. */
const AMOUNT_OR_DATE =
  /(?<![\w+/]|\d[.,-])-?(?:\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d{1,9}\.\d+(?:e[+-]?\d+)?|\d{10,}\.(?!0+(?!\d))\d+|\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)?)(?![\w/]|[.,-]\d)/gi;
const withoutAmounts = (t: string): string => t.replace(AMOUNT_OR_DATE, (m: string, at: number) => (PHONE_LABEL.test(textBefore(t, at)) ? m : GONE));

/** How many other numbers share the line of a match, when the line holds nothing but numbers; otherwise 0. */
function numbersBeside(t: string, at: number, end: number): number {
  const before = t.slice(Math.max(0, at - 400), at);
  const after = t.slice(end, end + 400);
  const rest = `${before.slice(before.lastIndexOf('\n') + 1)} ; ${after.split('\n', 1)[0]}`.replace(/\b(?:nan|nat|none|null)\b/gi, GONE);
  // eslint-disable-next-line no-control-regex
  return /[^\s\d.,;:|%$()[\]+\-/\u0001]/.test(rest) ? 0 : (rest.match(/\d+|\u0001/g) ?? []).length; // eslint-disable-line no-control-regex
}

/**
 * Is this match really table columns side by side, such as a donor id and a
 * count ("61234  54321")? Only the last ten digits count, so that a row number
 * before a phone ("91  98765 43210") does not hide the phone. Single spaces
 * stay a phone, unless the line is a row of numbers one space apart.
 */
function isColumns(m: RegExpMatchArray, t: string): boolean {
  const at = m.index ?? 0;
  const end = at + m[0].length;
  const number = /(?:\d[ \t-]*){10}$/.exec(m[0])?.[0];
  if (!number || !/^\d+(?:[ \t]+-?\d+)+$/.test(number) || m[0].startsWith('+') || PHONE_LABEL.test(textBefore(t, at))) return false;
  if (/\t|[ ]{2}| -/.test(number)) return true;
  // "3  61234  98765 43210": wider gaps around it make the pair one cell.
  const oneSpaceAway = /[^\s] $/.test(t.slice(Math.max(0, at - 2), at)) || /^ [^\s]/.test(t.slice(end, end + 2));
  if (oneSpaceAway && numbersBeside(t, at, end) >= 2) return true;
  const inRow = /[\d\u0001][ \t]+$/.test(textBefore(t, at)) || /^[ \t]+-?[\d\u0001]/.test(t.slice(end, end + 8)); // eslint-disable-line no-control-regex
  const parts = number.split(/[ \t]+-?/).map((p) => p.length).join();
  return inRow && !/^(?:5,5|3,3,4|4,3,3|2,2,2,2,2|1(?:,1){9})$/.test(parts);
}

/** Matches of `re`, minus table columns. After one of those the search goes on from its second number, which may start a real phone. */
function* phoneMatches(re: RegExp, t: string, printed?: boolean): Generator<RegExpExecArray> {
  const r = new RegExp(re.source, re.flags);
  for (let m = r.exec(t); m; m = r.exec(t)) {
    if (!printed || !isColumns(m, t)) yield m;
    else r.lastIndex = m.index + (/^\D*\d+/.exec(m[0])?.[0].length ?? 1);
  }
}

export const lazy = <T>(f: () => T): (() => T) => {
  let v: T | undefined;
  return () => (v ??= f());
};
const textBefore = (t: string, i: number): string => t.slice(Math.max(0, i - 32), i);

function canonicalPhone(raw: string): string {
  const d = raw.replace(/\D/g, '');
  const m = /^(?:0091|91|0)?([6-9]\d{9})$/.exec(d);
  return m ? m[1] : d.replace(/^00/, '');
}

// Tables of small numbers ("12 34 56 78 90 ...") are not spaced-out phones.
function spacedIsPhone(raw: string): boolean {
  const seps = new Set(raw.replace(/\+/g, '').split(/\d/).filter(Boolean));
  if (seps.size !== 1) return false;
  return isValidIndianMobile(raw) && /^(?:0091|91|0)?[6-9]\d{9}$/.test(raw.replace(/\D/g, '')) && new Set(raw.replace(/\D/g, '')).size > 3;
}

const WORD_DIGITS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  shunya: '0', ek: '1', do: '2', teen: '3', char: '4', chaar: '4', paanch: '5', panch: '5', chhe: '6', cheh: '6', saat: '7', aath: '8', nau: '9',
};
const WORD = Object.keys(WORD_DIGITS).join('|');
const SPELLED = new RegExp(`\\b(?:(?:double|triple)[ ,-]{1,3})?(?:${WORD}|\\d)(?:[ ,.\\-]{1,3}(?:(?:double|triple)[ ,-]{1,3})?(?:${WORD}|\\d)){5,15}\\b`, 'gi');

function spelledDigits(s: string): string {
  let out = '';
  let times = 1;
  for (const w of s.toLowerCase().split(/[ ,.-]+/)) {
    if (w === 'double') times = 2;
    else if (w === 'triple') times = 3;
    else {
      out += (WORD_DIGITS[w] ?? w).repeat(times);
      times = 1;
    }
  }
  return out;
}

/** Formatting inside a line: "asha@<b>site.in</b>". */
const INLINE_TAG = /<\/?(?:b|i|u|s|a|em|strong|span|font|small|mark|sub|sup|wbr|code|tt)(?:\s[^<>]{0,500})?\/?>|<!--[^<>]{0,200}-->/gi;
/** The text as shown, without formatting. Two elements side by side ("<b>61234</b> <b>54321</b>") stay apart. */
function withoutTags(t: string): string | null {
  if (!/<[a-z!/]/i.test(t)) return null;
  const view = t.replace(/<\/(?:b|i|u|s|a|em|strong|span|font|small|mark|code|tt)>\s*<(?:b|i|u|s|a|em|strong|span|font|small|mark|code|tt)(?:\s[^<>]{0,500})?>/gi, '\n').replace(INLINE_TAG, '');
  return view === t ? null : view;
}

// --- encoded blobs ----------------------------------------------------------

const HEX = /(?<![0-9A-Za-z])(?:[0-9a-f]{2}[ :]?){10,100000}(?![0-9A-Za-z])/gi;
const MAX_BLOBS = 2000;

function printable(buf: Buffer): string | null {
  const s = buf.toString('utf-8');
  if (s.length < 8) return null;
  let bad = 0;
  for (let i = 0; i < Math.min(s.length, 400); i++) {
    const c = s.charCodeAt(i);
    if (c === 0xfffd || (c < 32 && c !== 9 && c !== 10 && c !== 13)) bad++;
  }
  return bad / Math.min(s.length, 400) > 0.05 ? null : s;
}

function decodedBlobs(text: string): string[] {
  const out: string[] = [];
  let n = 0;
  for (const run of base64Runs(text)) {
    if (++n > MAX_BLOBS) break;
    const plain = (r: string): string => r.replace(/-/g, '+').replace(/_/g, '/');
    // The start is enough to tell a picture from text.
    if (!printable(Buffer.from(plain(run.slice(0, 800)), 'base64'))) continue;
    const s = printable(Buffer.from(plain(run), 'base64'));
    if (s) out.push(s);
  }
  n = 0;
  for (const m of text.matchAll(HEX)) {
    if (++n > MAX_BLOBS) break;
    const s = printable(Buffer.from(m[0].replace(/[ :]/g, ''), 'hex'));
    if (s) out.push(s);
  }
  return out;
}

// --- entry point ------------------------------------------------------------

export function findContacts(input: string, opts: ContactOptions = {}): Contact[] {
  const limit = opts.limit ?? MAX_CONTACTS;
  const allowedDomains = opts.allowedDomains ?? [];
  const allowed = new Set((opts.allowedValues ?? []).map((v) => (v.includes('@') ? v.toLowerCase() : canonicalPhone(v))));
  const seen = new Map<string, Contact>();
  const add = (kind: ContactKind, value: string): void => {
    if (value && !allowed.has(value) && seen.size < limit) seen.set(kind + value, { kind, value });
  };
  const addEmail = (raw: string): void => {
    const v = raw.toLowerCase().replace(/^['.]+/, '');
    const domain = v.slice(v.lastIndexOf('@') + 1);
    if (v.startsWith('@') || isNonPersonalAddress(v) || emailDomainAllowed(domain, allowedDomains)) return;
    add('email', v);
  };
  const columns = opts.columns ?? lazy(() => columnNumbers(opts.tables ?? [input]));
  const isAmount = (m: RegExpMatchArray, t: string): boolean => !!opts.raw && rawAmount(m[0], textBefore(t, m.index ?? 0));
  const addIndian = (raw: string, t = '', at = 0): void => {
    if (opts.raw && rawAmount(raw, textBefore(t, at))) return;
    if (!opts.exact && notAPhone(raw, textBefore(t, at), columns)) return;
    if (isValidIndianMobile(raw)) add('phone', canonicalPhone(raw));
  };

  const scan = (raw: string, depth: number, shown = false): void => {
    const text = shown ? raw : normalise(raw);
    const plain = new Set<string>();
    if (text.includes('@')) {
      for (const m of text.matchAll(EMAIL)) {
        addEmail(m[0]);
        plain.add(m[0].toLowerCase());
      }
      for (const m of text.matchAll(EMAIL_THEN_NUMBER)) { addEmail(m[1]); addIndian(m[2]); }
    }
    if (/@|\bat\b|[^a-z]at[^a-z]/i.test(text)) {
      for (const m of text.matchAll(LOOSE_EMAIL)) {
        // Bare words ("meet at cafe dot com") need the dot spelled out too.
        if (/^\s+at\s/i.test(m[2]) && !/dot/i.test(m[4])) {
          if (/\s/.test(m[4])) continue;
          const handle = /^\S+$/.test(m[1]) && m[1].length > 3 && /[._\d]/.test(m[1]) && /[a-z]/i.test(m[1]);
          if (!(/rate/i.test(m[2]) ? /[a-z]/i.test(m[3]) : handle && MAILBOX.test(m[3]))) continue;
        }
        // "Thanks. asha@site.in" is one address, not also "thanks.asha@site.in".
        if (m[2] === '@' && /\s/.test(m[1]) && plain.has(`${m[1].split(/\s+/).pop()}@${m[3]}${m[4]}${m[5]}`.toLowerCase())) continue;
        const squash = (s: string) => s.replace(new RegExp(DOT, 'gi'), '.');
        addEmail(`${squash(m[1])}@${squash(m[3])}.${m[5]}`);
      }
    }
    if (opts.raw === 'packed') return;
    if (/\d/.test(text)) {
      const t = opts.printed ? withoutAmounts(text) : text;
      for (const m of phoneMatches(IN_MOBILE, t, opts.printed)) addIndian(m[0], t, m.index);
      for (const m of phoneMatches(PAIRED, t, opts.printed)) addIndian(m[0], t, m.index);
      for (const m of t.matchAll(IN_PLUS)) addIndian(m[0], t, m.index);
      for (const m of t.matchAll(LABELLED)) addIndian(m[1], t, m.index + m[0].length - m[1].length);
      for (const m of t.matchAll(FLOAT_PHONE)) addIndian(m[1]);
      for (const m of t.matchAll(SCI_PHONE)) addIndian((m[1] + m[2]).padEnd(10, '0'));
      for (const m of phoneMatches(SPACED_DIGITS, t, opts.printed)) if (spacedIsPhone(m[0])) add('phone', canonicalPhone(m[0]));
      for (const m of t.matchAll(IN_LANDLINE)) {
        const d = m[0].replace(/\D/g, '');
        if (d.length === 11) add('phone', d);
      }
      for (const m of t.matchAll(LABELLED_LANDLINE)) add('phone', m[1]);
      for (const m of phoneMatches(INTERNATIONAL, t, opts.printed)) {
        if (isAmount(m, t)) continue;
        const plus = m[0].replace(/^00/, '+');
        const d = plus.replace(/\D/g, '');
        // "00" also starts plain zero-padded ids; require separators there.
        if (m[0].startsWith('00') && !/[ .\-/()]/.test(m[0])) continue;
        if (d.length >= 9 && new Set(d).size > 2 && isValidPhone(plus)) add('phone', canonicalPhone(plus));
      }
      if (!opts.raw) {
        // Known by label or column, so these look at the text with its amounts.
        for (const p of labelledPhones(text)) add('phone', canonicalPhone(p.digits));
        for (const p of columnPhones(text)) add('phone', canonicalPhone(p.digits));
        for (const m of text.matchAll(TWO_HALVES)) addIndian(m[1] + m[2]);
        for (const m of t.matchAll(AFTER_NAME)) addIndian(m[2]);
        for (const m of t.matchAll(BEFORE_NAME)) addIndian(m[1]);
        for (const m of t.matchAll(LANDLINE_91)) {
          const d = (m[1] + m[2]).replace(/\D/g, '');
          if (d.length === 10) add('phone', `0${d}`);
        }
        if (!opts.printed) for (const re of [ODD_GROUPS, COMMA_SPLIT]) for (const m of t.matchAll(re)) addIndian(m[0]);
      }
      for (const m of phoneMatches(US_FORMAT, t, opts.printed)) if (!isAmount(m, t) && isValidPhone(m[0])) add('phone', canonicalPhone(m[0]));
    }
    if (/\b(?:nine|eight|seven|six|nau|aath|saat|double|triple)\b/i.test(text)) {
      for (const m of text.matchAll(SPELLED)) addIndian(spelledDigits(m[0]));
    }
    const view = shown || opts.raw ? null : withoutTags(text);
    if (view) scan(view, 2, true);
    if (depth < 2) for (const blob of decodedBlobs(text)) scan(blob, depth + 1);
  };
  scan(input, 0);
  // Worksheets and large files: the heading may be far from, or outside, the text at hand.
  if (!opts.raw && !opts.exact && (opts.tables || opts.columns)) for (const d of columns().listed) add('phone', canonicalPhone(d));
  return [...seen.values()];
}

/** Findings in the shape the report builder expects. Values never leave the machine unmasked. */
export function contactFindings(contacts: Contact[]): Finding[] {
  return contacts.map((c) => ({
    ruleId: c.kind === 'email' ? 'email-address' : 'pii-phone',
    title: c.kind === 'email' ? 'Email Address' : 'Phone Number',
    severity: 'medium',
    category: 'pii',
    match: c.value,
    startIndex: 0,
    endIndex: c.value.length,
    redactedValue: '',
  }));
}

/**
 * Rewrite every contact in `text` using `token`, for the safe-copy tool.
 * Callers must re-run findContacts on the result: this covers contacts written
 * plainly, and the check afterwards catches anything disguised.
 */
export function replaceContacts(text: string, token: (kind: ContactKind, value: string) => string): string {
  const columns = lazy(() => columnNumbers([text]));
  const swap = (raw: string, ...rest: unknown[]): string => {
    const whole = rest[rest.length - 1] as string;
    const at = (rest[rest.length - 2] as number) + Math.max(0, raw.search(/\d/));
    const number = raw.slice(Math.max(0, raw.search(/\d/)));
    if (!raw.includes('@') && !/^[+(]/.test(raw) && notAPhone(number, textBefore(whole, at), columns)) return raw;
    const found = findContacts(raw, { exact: true })[0];
    return found ? token(found.kind, found.value) : raw;
  };
  const plain = normalise(text);
  let t = '';
  let from = 0;
  for (const p of [...columnPhones(plain), ...labelledPhones(plain)].sort((a, b) => a.at - b.at)) {
    if (p.at < from) continue;
    t += plain.slice(from, p.at) + token('phone', canonicalPhone(p.digits));
    from = p.at + p.length;
  }
  t += plain.slice(from);
  t = t
    .replace(EMAIL_THEN_NUMBER, '$1 $2')
    .replace(AFTER_NAME, '$1 $2')
    .replace(BEFORE_NAME, '$1 $2')
    .replace(EMAIL, swap).replace(LOOSE_EMAIL, swap);
  for (const re of [INTERNATIONAL, IN_PLUS, IN_MOBILE, PAIRED, FLOAT_PHONE, SCI_PHONE, LABELLED, LABELLED_LANDLINE, TWO_HALVES, ODD_GROUPS, COMMA_SPLIT, LANDLINE_91, SPACED_DIGITS, IN_LANDLINE, US_FORMAT]) t = t.replace(re, swap);
  return t;
}
