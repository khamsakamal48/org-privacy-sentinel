/**
 * Says WHERE in a table something was found, so an alert can be checked
 * against the file: column, row numbers and a masked shape. Never a value.
 */
import { lineLooksLikeAddress } from './address.js';
import { Contact, columnNumbers, findContacts } from './contacts.js';
import { cellPhones } from './labelled.js';
import { columnLetter, holdsPhones, readTable, safeColumnName } from './table.js';

export interface Location {
  type: string;
  /** 1-based, only when the file holds several tables. */
  table: number | null;
  column: string;
  /** Left out when it could be data rather than a heading. */
  columnName: string | null;
  /** Cells, not distinct values: one number repeated in 3 rows counts 3 times. */
  cells: number;
  /** The search stopped early, so there are at least this many cells. */
  atLeast?: boolean;
  rows: number[];
  /** Digits as #, e.g. "###.#######". */
  shape: string | null;
}

const MAX_ROWS = 5;
const MAX_LOCATIONS = 10;
const MAYBE_CONTACT = /@|\bat\b|\d(?:\D{0,3}\d){7}/i;
const NUMBER = /[+(]{0,2}\d[\d .\-/()]{5,24}\d/g;

const shapeOf = (cell: string): string | null => {
  const longest = (cell.match(NUMBER) ?? []).sort((a, b) => b.replace(/\D/g, '').length - a.replace(/\D/g, '').length)[0];
  return longest ? longest.replace(/\d/g, '#') : null;
};

export function locate(tables: string[], contacts: Contact[], addresses: boolean, budgetMs = 2000): Location[] {
  const deadline = Date.now() + budgetMs;
  const wanted = new Set(contacts.map((c) => c.kind + c.value));
  const found = new Map<string, Location>();
  const numbers = { ...columnNumbers(tables), listed: new Set<string>() }; // cells are judged one at a time
  let stopped = false;
  tables.forEach((text, t) => {
    const table = readTable(text);
    if (!table || stopped) return;
    const add = (type: string, col: number, row: number, shape: string | null): void => {
      const key = `${type}|${t}|${col}`;
      let l = found.get(key);
      if (!l) {
        l = { type, table: tables.length > 1 ? t + 1 : null, column: columnLetter(col), columnName: safeColumnName(table.header[col]), cells: 0, rows: [], shape };
        found.set(key, l);
      }
      l.cells++;
      if (l.rows.length < MAX_ROWS) l.rows.push(row);
    };
    const phones = table.header.map(holdsPhones);
    for (const { cells, row } of table.rows()) {
      if (row % 256 === 0 && Date.now() > deadline) { stopped = true; break; }
      cells.forEach((cell, i) => {
        if (phones[i] && wanted.size && cellPhones(cell).length) {
          add('Phone Number', i, row, shapeOf(cell));
          return;
        }
        if (cell.length < 8) return;
        if (wanted.size && MAYBE_CONTACT.test(cell)) {
          const kinds = new Set(findContacts(cell, { columns: () => numbers }).filter((c) => wanted.has(c.kind + c.value)).map((c) => c.kind));
          if (kinds.has('email')) add('Email Address', i, row, null);
          if (kinds.has('phone')) add('Phone Number', i, row, shapeOf(cell));
        }
        if (addresses && lineLooksLikeAddress(cell)) add('Street Address', i, row, null);
      });
    }
  });
  return [...found.values()]
    .sort((a, b) => b.cells - a.cells)
    .slice(0, MAX_LOCATIONS)
    .map((l) => (stopped ? { ...l, atLeast: true } : l));
}
