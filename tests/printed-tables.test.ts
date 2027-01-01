import { describe, expect, test } from '@jest/globals';
import { findContacts } from '../src/sentinel/contacts';

/**
 * Analysis results as Claude prints them, in many number styles. Ids, amounts,
 * counts and years side by side must never add up to a phone, and a real phone
 * among them must still be found. All data is made up.
 */
const printed = (t: string) => findContacts(t, { printed: true }).map((c) => c.value);

/** Same numbers on every run. */
function random(seed: number): () => number {
  let x = seed;
  return () => (x = (x * 48271) % 2147483647) / 2147483647;
}
const r = random(7);
const int = (from: number, to: number): number => Math.floor(from + r() * (to - from));
const rows = Array.from({ length: 1500 }, () => ({
  id: int(60000, 999999), sum: Math.exp(r() * 14 + 4), count: int(1, 9999), year: int(1960, 2027), mean: Math.exp(r() * 10 + 4),
}));

const group = (s: string, indian = false): string => {
  const [whole, part] = s.split('.');
  const w = indian ? whole.replace(/\B(?=(?:\d{2})*\d{3}$)/g, ',') : whole.replace(/\B(?=(?:\d{3})+$)/g, ',');
  return part === undefined ? w : `${w}.${part}`;
};
const numbers: Record<string, (x: number) => string> = {
  'commas, 3 decimals': (x) => group(x.toFixed(3)),
  'commas, 2 decimals': (x) => group(x.toFixed(2)),
  'commas, whole': (x) => group(x.toFixed(0)),
  'lakh commas': (x) => group(x.toFixed(2), true),
  '5 decimals': (x) => (x / 83).toFixed(5),
  '3 decimals': (x) => x.toFixed(3),
  '2 decimals': (x) => x.toFixed(2),
  '1 decimal': (x) => x.toFixed(1),
  whole: (x) => String(Math.min(99_999_999, Math.round(x))),
  scientific: (x) => x.toExponential(4).replace(/e\+(\d)$/, 'e+0$1'),
  rupees: (x) => `Rs.${x.toFixed(3)}`,
};
const gaps: Record<string, (cells: string[]) => string> = {
  'one space': (c) => c.join(' '),
  'two spaces': (c) => c.join('  '),
  tab: (c) => c.join('\t'),
  comma: (c) => c.join(', '),
  pipe: (c) => c.join(' | '),
  aligned: (c) => c.map((x) => x.padStart(15)).join(' '),
};
const styles = Object.keys(numbers).flatMap((n) => Object.keys(gaps).map((g) => [n, g] as [string, string]));

describe('printed analysis tables', () => {
  test.each(styles)('%s, %s: no false phone, real phones found', (n, g) => {
    const f = numbers[n];
    const line = gaps[g];
    const table = rows.map((x) => line([String(x.id), f(x.sum), String(x.count), String(x.year), f(x.mean)]));
    expect(printed(table.join('\n'))).toEqual([]);
    for (const phone of ['9876501234', '98765 01234', '+91 98765 01234', '98765-01234', '987-650-1234']) {
      const rowWithPhone = line(['61234', 'Asha', f(64102.5641), phone, '2024']);
      expect(printed([...table.slice(0, 20), rowWithPhone, ...table.slice(20, 40)].join('\n'))).toHaveLength(1);
    }
    // In a row of numbers only, a phone written in one piece is still found.
    expect(printed(line(['61234', f(64102.5641), '9876501234', '3', '2024']))).toEqual(['9876501234']);
  });

  test('tables of small counts', () => {
    const t = Array.from({ length: 500 }, (_, i) => [1960 + (i % 60), ...Array.from({ length: 4 + (i % 9) }, () => int(0, i % 2 ? 10 : 100))]);
    for (const gap of [' ', '  ', '   ', '\t']) expect(printed(t.map((x) => x.join(gap)).join('\n'))).toEqual([]);
  });

  test('dates and times beside numbers', () => {
    const t = rows.map((x) => `${x.id} ${x.year}-03-31 00:00:00 ${x.count} ${x.sum.toFixed(3)} ${x.year}-12-31\n${x.sum.toFixed(3)} ${x.year}-01-01`);
    expect(printed(t.join('\n'))).toEqual([]);
  });

  test.each(['98765 01234', '0  98765 01234', '12 98765 01234', '3  61234  98765 01234', '3  61234  98765 01234  500.25  2024', '9 8 7 6 5 0 1 2 3 4', '98 76 50 12 34', 'mobile 98765.01234', '987.650.1234', '9876501234.0', '{"m": "98765 01234", "amt": 1234.5}', 'total 1,234.500 98765 01234'])(
    'still a phone: %s', (t) => expect(printed(t)).toEqual(['9876501234'])
  );
  test('totals of ten digits: with paise an amount, without them possibly a phone', () => {
    expect(printed('Alumni  9876501234.45  61234  2024')).toEqual([]);
    for (const t of ['Alumni  9876501234  61234', 'Asha 9876501234.00']) expect(printed(t)).toEqual(['9876501234']);
  });
  test('emails beside amounts are untouched', () => expect(printed('1,234.500 asha.k@donormail.in 2024')).toEqual(['asha.k@donormail.in']));
});
