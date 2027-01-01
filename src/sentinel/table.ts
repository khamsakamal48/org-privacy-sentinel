/**
 * Delimited tables (CSV/TSV, or worksheets turned into CSV): which column a
 * value sits in. Used to tell amounts from phone numbers, and to say in an
 * alert WHERE something was found without saying what it was.
 */

export interface TableRow { cells: string[]; row: number; start: number }
export interface Table { delimiter: string; header: string[]; /** Most header cells are ordinary column names. */ named: boolean; rows: () => Generator<TableRow> }

const PHONE_WORDS = new Set(['phone', 'phones', 'mobile', 'mob', 'cell', 'tel', 'telephone', 'contact', 'whatsapp', 'fax', 'ph', 'landline']);
const MONEY_WORDS = new Set([
  'amount', 'amounts', 'amt', 'usd', 'inr', 'gbp', 'eur', 'cad', 'sgd', 'dollar', 'dollars', 'rupee', 'rupees', 'pounds', 'euros',
  'price', 'cost', 'total', 'donation', 'donations', 'balance', 'salary', 'revenue', 'fee', 'fees', 'pledge',
]);
const COLUMN_WORDS = new Set([
  ...PHONE_WORDS, ...MONEY_WORDS, 'id', 'no', 'number', 'name', 'email', 'mail', 'address', 'date', 'year', 'city', 'state', 'country', 'location', 'pin', 'pincode',
  'zip', 'code', 'type', 'category', 'status', 'description', 'comment', 'comments', 'remarks', 'notes', 'reference', 'indicator', 'gift', 'fund',
  'campaign', 'donor', 'class', 'degree', 'hostel', 'department', 'organization', 'company', 'position', 'presence', 'gender', 'age', 'dob', 'count', 'quantity',
]);

const words = (header: string): string[] => header.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
export const isPhoneColumn = (h: string): boolean => words(h).some((w) => PHONE_WORDS.has(w) || /^(?:phone|mobile)/.test(w));
export const isMoneyColumn = (h: string): boolean => !isPhoneColumn(h) && words(h).some((w) => MONEY_WORDS.has(w));

/** Words that make "phone ..." something else: "Phone Type", "Mobile Revenue", "Last Contact Date". */
const NOT_NUMBERS = new Set([
  'id', 'ids', 'date', 'type', 'count', 'counts', 'status', 'time', 'verified', 'valid', 'person', 'name', 'names', 'calls', 'bill', 'bills', 'revenue', 'sales', 'users', 'units', 'brand', 'model',
  'plan', 'version', 'minutes', 'duration', 'usage', 'extension', 'ext', 'score', 'rate', 'year', 'source', 'by', 'owner', 'email', 'address', 'title', 'price', 'budget', 'spend', 'views', 'visits', 'sessions', 'share',
]);
/** Is this the heading of a column that holds phone numbers? Stricter than isPhoneColumn, because any number below it counts. */
export function holdsPhones(header: string): boolean {
  const w = words(header);
  if (!w.length || w.length > 7 || w.some((x) => NOT_NUMBERS.has(x) || MONEY_WORDS.has(x))) return false;
  if (w.some((x) => /^(?:phone|mobile|telephone|whatsapp|landline)/.test(x) || x === 'mob' || x === 'tel' || x === 'ph' || x === 'fax')) return true;
  return w.some((x) => x === 'contact' || x === 'contacts' || x === 'cell') && (w.length === 1 || w.some((x) => /^(?:no|nos|num|number|numbers)$/.test(x)));
}

/** Column name if it is clearly a heading; null when it could be someone's data (a file without a header row). */
export function safeColumnName(header: string | undefined): string | null {
  const h = (header ?? '').trim();
  if (!h || h.length > 60 || !/^[\w .\-/()#&%]+$/.test(h) || h.replace(/\D/g, '').length > 3) return null;
  return words(h).some((w) => COLUMN_WORDS.has(w)) ? h : null;
}

/** 0 -> A, 26 -> AA, as spreadsheets show it. */
export function columnLetter(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Quote-aware rows, in one pass. Row numbers match what a spreadsheet shows. */
export function* readRows(text: string, delimiter: string): Generator<TableRow> {
  const quote = text.includes('"');
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let row = 1; pos < text.length; row++) {
    const start = pos;
    let end = text.indexOf('\n', pos);
    if (end < 0) end = text.length;
    const plain = text.slice(pos, end);
    if (!quote || !plain.includes('"')) {
      yield { cells: plain.replace(/\r$/, '').split(delimiter), row, start };
      pos = end + 1;
      continue;
    }
    const cells: string[] = [];
    let ended = false;
    while (!ended) {
      let cell = '';
      if (text[pos] === '"') {
        for (pos++; ; ) {
          const q = text.indexOf('"', pos);
          if (q < 0) { cell += text.slice(pos); pos = text.length; break; }
          cell += text.slice(pos, q);
          pos = q + 1;
          if (text[pos] !== '"') break;
          cell += '"';
          pos++;
        }
      }
      const from = pos;
      while (pos < text.length && text[pos] !== delimiter && text[pos] !== '\n') pos++;
      cells.push((cell + text.slice(from, pos)).replace(/\r$/, ''));
      ended = text[pos] !== delimiter;
      pos++;
    }
    yield { cells, row, start };
  }
}

/** The table that `text` starts with, or null. */
export function readTable(text: string, minColumns = 2): Table | null {
  const first = (text.match(/[^\r\n]*\S[^\r\n]*/)?.[0] ?? '').slice(0, 20_000);
  let delimiter = '';
  let most = minColumns - 1;
  for (const d of [',', '\t', ';', '|']) {
    const n = first.split(d).length - 1;
    if (n >= most && n > 0 && (n > most || !delimiter)) { most = n; delimiter = d; }
  }
  if (!delimiter) return null;
  let header: string[] | null = null;
  let seen = 0;
  let fits = 0;
  for (const { cells } of readRows(text, delimiter)) {
    if (cells.every((c) => !c.trim())) continue;
    if (!header) {
      const filled = cells.filter((c) => c.trim());
      if (filled.length < minColumns || filled.some((c) => c.length > 80 || c.includes('@') || c.replace(/\D/g, '').length > 4)) return null;
      header = cells.map((c) => c.trim());
      continue;
    }
    seen++;
    if (cells.length <= header.length + 1) fits++;
    if (seen >= 20) break;
  }
  if (!header || seen === 0 || fits < seen * 0.8) return null;
  const filled = header.filter(Boolean);
  return {
    delimiter,
    header,
    named: filled.filter((h) => safeColumnName(h)).length * 2 >= filled.length,
    rows: function* () {
      let past = false;
      for (const r of readRows(text, delimiter)) {
        if (past) yield r;
        else if (r.cells.some((c) => c.trim())) past = true;
      }
    },
  };
}
