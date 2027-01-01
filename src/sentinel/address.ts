/**
 * Street-address detection.
 *
 * Policy: a city / state / country (or a PIN code on its own) is NOT PII for
 * our purposes; an address *line* is. A line is flagged only when it carries a
 * house/premises number together with a street or premises keyword, or one of
 * those plus a 6-digit PIN code.
 *
 * Works line by line (linear time, no backtracking-prone regex over the whole
 * text), which also makes CSV rows and pandas/Excel printouts count naturally:
 * one flagged row = one address.
 */

import { Finding } from '../types/findings.js';
import { Table, readRows, readTable } from './table.js';

// Keywords that almost only occur in addresses.
const STRONG = new RegExp(
  '\\b(?:road|street|lane|marg|nagar|colony|layout|society|enclave|vihar|chowk|' +
    'apartments?|apts?|residency|villa|flat|plot|h\\.?\\s?no|house\\s+no|door\\s+no)\\b',
  'i'
);

// Keywords that also show up in code and prose; they need corroboration.
const WEAK = new RegExp(
  '\\b(?:st|rd|main|cross|sector|phase|block|floor|wing|tower|building|bldg|complex|' +
    'avenue|ave|house|unit|extension|extn|stage|near|opp|opposite|landmark|taluk|tehsil|district)\\b',
  'gi'
);

// A house / premises number in one of the usual shapes.
const HOUSE_NUMBER: RegExp[] = [
  // Flat 4B, Plot No. 12, H.No: 3-4-56, Door No 7, Shop #3, Apt 12A
  /\b(?:flat|plot|house|h\.?\s?no|door|shop|apt|apartment|villa|unit)\.?\s*(?:no\.?|number)?\s*[:#-]?\s*[a-z]?\d+[a-z]?(?:[/-]\d+[a-z]?)*\b/i,
  // #12, # 4/5
  /(?:^|[\s,(])#\s?\d+[a-z]?(?:[/-]\d+)?\b/i,
  // 4th Cross, 2nd Main, 3rd Floor, 1st Stage
  /\b\d{1,3}(?:st|nd|rd|th)\s+(?:cross|main|floor|street|road|block|stage|phase|avenue|lane|sector)\b/i,
  // 12 MG Road, 221B Baker Street, 5 Park Lane
  /\b\d{1,5}[a-z]?,?\s+(?:[a-z][a-z.'-]*\s+){0,4}(?:road|rd|street|st|lane|marg|avenue|ave)\b/i,
  // Sector 21, Block C-4, Road No. 3
  /\b(?:sector|block|road|street|lane|phase)\s*(?:no\.?)?\s*[a-z]?-?\d+[a-z]?\b/i,
  // 3-4-56/A (Hyderabad style door numbers)
  /\b\d{1,3}-\d{1,3}-\d{1,4}(?:\/[a-z0-9]+)?\b/i,
];

// Indian PIN code (first digit 1-9), optionally written "560 001". Only counts
// in address position: after "PIN"/"Pincode", or after a place name / comma /
// dash ("Bengaluru 560001", "..., 560001", "Pune - 411001"), so a bare
// 6-digit amount or row count ("150000 rows") never does.
const PIN_AFTER_KEYWORD = /\b(?:pin|pincode|pin\s+code|postal\s+code|zip)\s*[:.-]?\s*[1-9]\d{2}\s?\d{3}(?![\d.])/i;
const PIN_AFTER_PLACE = /(?:[A-Z][a-z]{2,}\s*[,-]?\s*|[,-]\s*)[1-9]\d{2}\s?\d{3}(?![\d.])/;
const hasPin = (line: string): boolean => PIN_AFTER_KEYWORD.test(line) || PIN_AFTER_PLACE.test(line);

// Lines that are clearly code, not data.
const CODE_LINE = /^\s*(?:import|export|from|const|let|var|function|def|class|return|if|for|while|#include|\/\/|\*|\/\*)\b/;

const ADDRESS_HEADERS = new Set([
  'address',
  'addr',
  'address1',
  'address2',
  'address_1',
  'address_2',
  'address_line',
  'address_line1',
  'address_line_1',
  'address_line2',
  'address_line_2',
  'addressline1',
  'addressline2',
  'street',
  'street_address',
  'residential_address',
  'permanent_address',
  'current_address',
  'home_address',
  'billing_address',
  'shipping_address',
  'delivery_address',
  'customer_address',
  'full_address',
  'residence',
]);

const COLUMNISH = /^(?:id|name|first_name|last_name|full_name|email|e-?mail|phone|mobile|contact|city|state|country|pincode|pin|zip|zipcode|postal_code|dob|gender|age)$/;

export interface AddressScan {
  findings: Finding[];
  /** Set when the text looks like a table with an address column. */
  dataset: { column: string; rows: number } | null;
  /** Stopped early, for time. */
  cut?: boolean;
}

export function lineLooksLikeAddress(line: string): boolean {
  if (line.length < 8 || line.length > 2000) return false;
  if (CODE_LINE.test(line)) return false;
  const strong = STRONG.test(line);
  const weakCount = (line.match(WEAK) ?? []).length;
  if (!strong && weakCount === 0) return false;
  const house = HOUSE_NUMBER.some((re) => re.test(line));
  const pin = hasPin(line);
  if (strong && (house || pin)) return true;
  if (house && pin) return true;
  if (weakCount >= 2 && house && /,/.test(line)) return true;
  return false;
}

function normalizeHeader(cell: string): string {
  return cell.trim().replace(/^["'`]|["'`]$/g, '').trim().toLowerCase().replace(/[\s.-]+/g, '_');
}

function splitCells(line: string): string[] {
  if (line.includes('\t')) return line.split('\t');
  if (line.includes('|')) return line.split('|');
  if (line.includes(',')) return line.split(',');
  return line.trim().split(/\s{2,}|\s+/);
}

/** Detect a table header row naming an address column. */
export function findAddressHeader(lines: string[]): { column: string; index: number } | null {
  const limit = Math.min(lines.length, 50);
  for (let i = 0; i < limit; i++) {
    const cells = splitCells(lines[i]).map(normalizeHeader).filter(Boolean);
    if (cells.length < 3) continue;
    const hit = cells.find((c) => ADDRESS_HEADERS.has(c));
    if (!hit) continue;
    const delimited = /[\t,|]/.test(lines[i]);
    // Whitespace-separated headers (pandas printouts) need other column-like
    // names around them, so prose like "the email address field" never counts.
    const otherColumns = cells.filter((c) => c !== hit && (COLUMNISH.test(c) || c.includes('_'))).length;
    if (delimited || otherColumns >= 2) return { column: hit, index: i };
  }
  return null;
}

// Claude Code's Read output prefixes each line with its number ("    12\t" or
// "12→"); strip it so header and code-line checks see the real content. The
// replacement keeps length via padding so finding offsets stay correct.
const LINE_NUMBER_PREFIX = /^\s*\d+(?:\t|→)/;
function stripLineNumber(line: string): string {
  const m = LINE_NUMBER_PREFIX.exec(line);
  return m ? ' '.repeat(m[0].length) + line.slice(m[0].length) : line;
}

// With one of these columns the parts of an address may be spread over a row.
const ADDRESS_PARTS = new Set(['pin', 'pincode', 'pin_code', 'zip', 'zipcode', 'zip_code', 'postal_code', 'postcode', 'house_no', 'flat_no', 'door_no', 'area', 'locality', 'landmark']);

/**
 * How to judge one row. In a table with ordinary column names and no address
 * column, "Street" in one cell and a number in another are unrelated, so each
 * cell is judged alone. Everything else is judged as a whole line.
 */
export function addressRowTest(table: Table | null): (line: string) => boolean {
  const names = table?.header.map(normalizeHeader) ?? [];
  const apart = table?.named && table.header.length >= 3 && !names.some((n) => ADDRESS_HEADERS.has(n) || ADDRESS_PARTS.has(n));
  if (!apart) return lineLooksLikeAddress;
  return (line) => lineLooksLikeAddress(line) && splitLine(line, table!.delimiter).some(lineLooksLikeAddress);
}
const splitLine = (line: string, delimiter: string): string[] => readRows(line, delimiter).next().value?.cells ?? [];

export function scanAddresses(text: string, maxChars = 200_000, deadline = Infinity): AddressScan {
  const scanned = text.length > maxChars ? text.slice(0, maxChars) : text;
  const lines = scanned.split(/\r?\n/).map(stripLineNumber);
  const findings: Finding[] = [];
  const rowTest = addressRowTest(readTable(lines.join('\n'), 3));
  // Some programs put quotes around every cell, which would hide ", 560001".
  const isAddress = (line: string): boolean => rowTest(line) || (line.includes('"') && rowTest(line.replace(/"/g, ' ')));
  let cut = false;
  let seen = 0;
  let offset = 0;
  for (const line of lines) {
    if (++seen % 1024 === 0 && Date.now() > deadline) {
      cut = true;
      break;
    }
    if (isAddress(line)) {
      const trimmed = line.trim();
      const start = offset + line.indexOf(trimmed);
      findings.push({
        ruleId: 'pii-street-address',
        title: 'Street Address',
        severity: 'medium',
        category: 'pii',
        match: trimmed.slice(0, 200),
        startIndex: start,
        endIndex: start + trimmed.length,
        redactedValue: '<STREET_ADDRESS>',
      });
    }
    offset += line.length + 1;
  }

  let dataset: AddressScan['dataset'] = null;
  const header = findAddressHeader(lines);
  if (header) {
    const rows = lines.slice(header.index + 1).filter((l) => l.trim().length > 0).length;
    dataset = { column: header.column, rows };
  }
  return { findings, dataset, ...(cut ? { cut } : {}) };
}
