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
  if (t.includes('\\')) t = t.replace(/\\[ux]\{?(00)?40\}?/gi, '@').replace(/\\@/g, '@');
  return t;
}

function safeCodePoint(n: number, fallback: string): string {
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback;
}

// --- emails -----------------------------------------------------------------

// Letters of any script are allowed: internationalised addresses are still addresses.
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+'-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?:\p{L}{2,24}|xn--[a-z0-9-]{2,30})(?![\p{L}\p{N}-])/gu;

const COMMON_TLD = '(?:com|in|org|net|edu|co|gov|ac|io|info|us|uk|me|biz|ai|app|dev|nic|mil|sg|ae|au|ca|de|fr|nz|eu)';
const AT = '(?:\\s{0,3}[\\[({<|*_-]{1,2}\\s{0,3}(?:at|@)\\s{0,3}[\\])}>|*_-]{1,2}\\s{0,3}|\\s{0,3}@\\s{0,3}|\\s{1,3}at\\s{1,3})';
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
  `${NOT_BEFORE}(?:\\(0\\d{2,4}\\)[ -]{0,2}|0\\d{2,4}[ -]{1,2})[2-7]\\d{2,3}[ -]?\\d{3,4}${NOT_AFTER}`,
  'g'
);
const INTERNATIONAL = /(?<![A-Za-z0-9])(?:\+|00)[1-9](?:[ .\-/()]{0,2}\d){7,14}(?!\d)/g;
const US_FORMAT = /(?<![\w.-])(?:\+?1[ .-]?)?(?:\(\d{3}\)[ ]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-])/g;
/** "ph9876501234", "mob:98765...": a label glued to the number. */
const LABELLED = /(?:ph|phone|mob|mobile|tel|cell|call|contact|whatsapp|wa|no|num|number|m|p|t)[ \t:=.#_"'-]{0,4}((?:\+?91|0)?[6-9]\d{9})(?!\d)/gi;
const LABELLED_LANDLINE = /(?:ph|phone|tel|telephone|landline|office|residence|fax)[ \t:=.#_"'-]{1,4}(0\d{10})(?!\d)/gi;
/** Spreadsheet number formats: 9876501234.0 and 9.876501234E9. */
const FLOAT_PHONE = /(?<![\w.+-])((?:91)?[6-9]\d{9})\.0{1,2}(?!\d)/g;
const SCI_PHONE = /(?<![\w.+-])([6-9])\.(\d{7,9})[eE]\+?0?9(?!\d)/g;

// --- numbers that only look like phones --------------------------------------

/** Numbers with one dot, by the kind of column they sit in. */
export interface ColumnNumbers { money: Set<string>; phone: Set<string> }

export function columnNumbers(tables: string[]): ColumnNumbers {
  const out: ColumnNumbers = { money: new Set(), phone: new Set() };
  for (const text of tables) {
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

// --- encoded blobs ----------------------------------------------------------

const BASE64 = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{12,200000}={0,2}(?![A-Za-z0-9+/_=-])/g;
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
  for (const m of text.matchAll(BASE64)) {
    if (++n > MAX_BLOBS) break;
    const s = printable(Buffer.from(m[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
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
  const addIndian = (raw: string, t = '', at = 0): void => {
    if (!opts.exact && notAPhone(raw, textBefore(t, at), columns)) return;
    if (isValidIndianMobile(raw)) add('phone', canonicalPhone(raw));
  };

  const scan = (raw: string, depth: number): void => {
    const t = normalise(raw);
    if (t.includes('@')) for (const m of t.matchAll(EMAIL)) addEmail(m[0]);
    if (/@|\bat\b|[^a-z]at[^a-z]/i.test(t)) {
      for (const m of t.matchAll(LOOSE_EMAIL)) {
        // Bare words ("meet at cafe dot com") need the dot spelled out too.
        if (/^\s+at\s+$/i.test(m[2]) && !/dot/i.test(m[4])) continue;
        const squash = (s: string) => s.replace(new RegExp(DOT, 'gi'), '.');
        addEmail(`${squash(m[1])}@${squash(m[3])}.${m[5]}`);
      }
    }
    if (/\d/.test(t)) {
      for (const m of t.matchAll(IN_MOBILE)) addIndian(m[0], t, m.index);
      for (const m of t.matchAll(PAIRED)) addIndian(m[0], t, m.index);
      for (const m of t.matchAll(IN_PLUS)) addIndian(m[0], t, m.index);
      for (const m of t.matchAll(LABELLED)) addIndian(m[1], t, m.index + m[0].length - m[1].length);
      for (const m of t.matchAll(FLOAT_PHONE)) addIndian(m[1]);
      for (const m of t.matchAll(SCI_PHONE)) addIndian((m[1] + m[2]).padEnd(10, '0'));
      for (const m of t.matchAll(SPACED_DIGITS)) if (spacedIsPhone(m[0])) add('phone', canonicalPhone(m[0]));
      for (const m of t.matchAll(IN_LANDLINE)) {
        const d = m[0].replace(/\D/g, '');
        if (d.length === 11) add('phone', d);
      }
      for (const m of t.matchAll(LABELLED_LANDLINE)) add('phone', m[1]);
      for (const m of t.matchAll(INTERNATIONAL)) {
        const plus = m[0].replace(/^00/, '+');
        const d = plus.replace(/\D/g, '');
        // "00" also starts plain zero-padded ids; require separators there.
        if (m[0].startsWith('00') && !/[ .\-/()]/.test(m[0])) continue;
        if (d.length >= 9 && new Set(d).size > 2 && isValidPhone(plus)) add('phone', canonicalPhone(plus));
      }
      for (const m of t.matchAll(US_FORMAT)) if (isValidPhone(m[0])) add('phone', canonicalPhone(m[0]));
    }
    if (/\b(?:nine|eight|seven|six|nau|aath|saat|double|triple)\b/i.test(t)) {
      for (const m of t.matchAll(SPELLED)) addIndian(spelledDigits(m[0]));
    }
    if (depth < 2) for (const blob of decodedBlobs(t)) scan(blob, depth + 1);
  };
  scan(input, 0);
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
  let t = normalise(text).replace(EMAIL, swap).replace(LOOSE_EMAIL, swap);
  for (const re of [INTERNATIONAL, IN_PLUS, IN_MOBILE, PAIRED, FLOAT_PHONE, SCI_PHONE, LABELLED, LABELLED_LANDLINE, SPACED_DIGITS, IN_LANDLINE, US_FORMAT]) t = t.replace(re, swap);
  return t;
}
