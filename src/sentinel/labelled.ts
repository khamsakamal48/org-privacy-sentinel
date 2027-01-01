/**
 * Phone numbers known by their heading or label rather than by their shape.
 *
 * "4155552671" or "2225767890" alone could be any number, so the general check
 * leaves it. Under a "Phone" heading, or after "phone:", it is a phone.
 */
import { holdsPhones, readRows, readTable } from './table.js';

/** `at` is where it stands in the text. */
export interface PhoneSpan { at: number; length: number; digits: string }

const YEARS = /^(?:(?:19|20)\d\d(?:[-/ ]+(?=\d)|$)(?:\d\d(?:[-/ ]+(?=\d)|$))?)+$/;
const DATE = /^(?:\d{4}([-/.])\d{1,2}\1\d{1,2}|\d{1,2}([-/.])\d{1,2}\2\d{4})(?!\d)/;

/** Digits of a number that stands where a phone belongs; null for dates, years and fillers. */
function phoneDigits(raw: string, min: number): string | null {
  const d = raw.replace(/\D/g, '');
  if (d.length < min || d.length > 15 || new Set(d).size < 3 || DATE.test(raw) || YEARS.test(raw)) return null;
  if (d === '1234567890' || d === '0123456789') return null;
  // 555-0100 to 555-0199 are reserved for examples.
  return /^1?(?:[2-9]\d\d)?55501\d\d$/.test(d) ? null : d;
}

/** The phone numbers in one cell of a phone column. */
export function cellPhones(cell: string): { at: number; raw: string; digits: string }[] {
  const t = cell.trim();
  if (t.length < 7 || !/\d/.test(t)) return [];
  const one = (raw: string, number = raw): { at: number; raw: string; digits: string }[] => {
    const digits = phoneDigits(number, 7);
    return digits ? [{ at: cell.indexOf(raw), raw, digits }] : [];
  };
  if (/^\d{1,3}(?:,\d{2,3}){2,5}$/.test(t)) return one(t); // shown with commas, as an amount would be
  if (/^\d\.\d+e\+?\d{1,2}$/i.test(t)) return one(t, String(Number(t)));
  if (/^\d{7,15}\.0{1,2}$/.test(t)) return one(t, t.replace(/\.0+$/, ''));
  const out: { at: number; raw: string; digits: string }[] = [];
  for (const m of cell.matchAll(/(?<![A-Za-z\d]|\bP\.?O\.? ?(?:No|Number|#)?[.:]? ?)\+?\(?\d(?:[ .\-()]{0,3}\d){6,14}(?!\d)/g)) {
    const digits = phoneDigits(m[0], 7);
    if (digits) out.push({ at: m.index as number, raw: m[0], digits });
  }
  return out;
}

const HEADING = /phone|mob|tel|whatsapp|cell|contact|landline|fax|ph/i;

/** Columns of a line that reads as a table heading. */
function heading(line: string): { split: (l: string) => string[]; fromLeft: number[]; fromRight: number[]; n: number } | null {
  if (line.length > 4000 || !HEADING.test(line)) return null;
  const bare = (c: string): string => c.replace(/^[\s"'*#>]+|[\s"'*:]+$/g, '');
  for (const d of ['\t', ',', '|', ';', '  ']) {
    if (!line.includes(d)) continue;
    const split = (l: string): string[] => (d === '  ' ? l.trim().split(/ {2,}/) : l.includes('"') ? (readRows(l, d).next().value?.cells ?? []) : l.split(d));
    const cells = split(line);
    if (cells.length < 2 || cells.some((c) => c.replace(/\D/g, '').length > 4)) continue;
    const left = cells.flatMap((c, i) => (c.length <= 60 && holdsPhones(bare(c)) ? [i] : []));
    // Printed tables put a row number in front, so those columns are counted from the right.
    if (left.length) return d === '  ' ? { split, fromLeft: [], fromRight: left.map((i) => cells.length - i), n: cells.length } : { split, fromLeft: left, fromRight: [], n: cells.length };
  }
  const only = bare(line);
  return only.length <= 40 && !/\d{3}/.test(only) && holdsPhones(only) ? { split: (l) => [l], fromLeft: [0], fromRight: [], n: 1 } : null;
}

/** Phones in the phone columns of every table in `text`, wherever the table starts. */
export function* columnPhones(text: string): Generator<PhoneSpan> {
  if (!HEADING.test(text)) return;
  const seen = new Set<number>();
  function* hits(cell: string | undefined, from: number, to: number): Generator<PhoneSpan> {
    for (const c of cell ? cellPhones(cell) : []) {
      // Every place in the row: if an id has the same digits, it gives the phone away.
      const row = text.slice(from, to);
      for (let i = row.indexOf(c.raw); i >= 0; i = row.indexOf(c.raw, i + c.raw.length)) {
        const at = from + i;
        if (seen.has(at)) continue;
        seen.add(at);
        yield { at, length: c.raw.length, digits: c.digits };
      }
    }
  }
  const table = readTable(text); // knows about line breaks inside quoted cells
  const columns = table?.header.flatMap((h, i) => (holdsPhones(h) ? [i] : [])) ?? [];
  if (table && columns.length) {
    for (const r of table.rows()) for (const i of columns) yield* hits(r.cells[i], r.start, r.start + r.cells.join(' ').length * 2 + 2);
    return;
  }
  let head: ReturnType<typeof heading> = null;
  let misfits = 0;
  for (let pos = 0; pos < text.length; ) {
    let end = text.indexOf('\n', pos);
    if (end < 0) end = text.length;
    const line = text.slice(pos, end);
    const start = pos;
    pos = end + 1;
    if (!line.trim()) continue;
    const next = heading(line);
    if (next) {
      head = next;
      misfits = 0;
      continue;
    }
    if (!head) continue;
    const cells = head.split(line);
    if (Math.abs(cells.length - head.n) > 1 || (head.n === 1 && /[A-Za-z]{3}/.test(line))) {
      if (++misfits > 3) head = null;
      continue;
    }
    for (const i of head.fromLeft) yield* hits(cells[i], start, end);
    for (const i of head.fromRight) yield* hits(cells[cells.length - i], start, end);
  }
}

const SUFFIX = '(?:s|[ _-]?(?:numbers?|num|nos?|home|work|office|res|residence)|\\d(?![\\d.]))?';
/** "phone", "Mob. no", "homePhone", "contact_number"; not "headphone", "iPhone" or "automobile". */
export const PHONE_WORD =
  `(?:(?<!head|ear|micro|smart|xylo|saxo|mega|auto|\\bi)(?:phone|mobile)|(?<![a-z])(?:mob|tel|cell|whatsapp|landline|fax|ph|contact[ _-]?(?:no|num|number)))${SUFFIX}`;
const BETWEEN = '\\.?(?:[\\\\"\'*_ \\t:=#>|\\[\\u2013-]|<[^<>\\n]{1,60}>|\\bis\\b){0,8}';
const LABELLED = new RegExp(`(${PHONE_WORD}${BETWEEN})(\\+?\\d{8,15}(?![\\dA-Za-z]|[.,]\\d)|(?!\\d[. ])\\+?\\(?\\d(?:[ .\\-/()]{0,2}\\d){7,14}(?![\\dA-Za-z]|[.,]\\d))`, 'gi');

/** Phones that follow a label. */
export function* labelledPhones(text: string): Generator<PhoneSpan> {
  if (!HEADING.test(text)) return;
  for (const m of text.matchAll(LABELLED)) {
    if (/^\d+\.\d+$/.test(m[2])) continue; // an amount; dotted phones have their own rules
    const digits = phoneDigits(m[2], 8);
    if (digits) yield { at: (m.index as number) + m[1].length, length: m[2].length, digits };
  }
}
