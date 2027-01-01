/** Renders the n8n alert email for typical reports: node tests/alert-email.mjs [output-dir] */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const code = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'n8n', 'alert-email.js'), 'utf-8');
export const render = (body) => new Function('$input', code)({ first: () => ({ json: { body } }) })[0].json;

const base = (o) => ({
  schema: 'org-privacy-sentinel/v1', eventId: '3b1f6c1e-0000-4000-8000-000000000001', timestamp: new Date().toISOString(), org: 'IITB ACR', severity: 'medium', pluginVersion: '0.2.0',
  user: { email: 'test.user@example.com', osUser: 'testuser', hostname: 'TEST-LAPTOP', platform: 'win32' }, session: { projectName: 'donor-report' },
  source: { type: 'prompt', hookEvent: 'UserPromptSubmit', tool: null, filePath: null }, summary: { total: 2, byType: { 'Email Address': 1, 'Phone Number': 1 } },
  samples: [{ type: 'Email Address', masked: 'a***@example.com' }, { type: 'Phone Number', masked: '********34' }], addressDataset: null, action: 'blocked', ...o,
});
const file = { type: 'file_access', tool: 'Read', filePath: 'C:\\Users\\testuser\\OneDrive\\Fundraising 2026\\Donor master list (final).xlsx' };
export const samples = {
  'blocked-file-high': base({ severity: 'high', source: file, summary: { total: 437, byType: { 'Email Address': 212, 'Phone Number': 205, 'Street Address': 20 } }, samples: [{ type: 'Email Address', masked: 'a***@example.com' }, { type: 'Email Address', masked: 'r***@example.org' }, { type: 'Phone Number', masked: '********34' }, { type: 'Street Address', masked: '[street address]' }], addressDataset: { column: 'address', rows: 212 }, sessionTotals: { events: 3, total: 441, byType: {} } }),
  'blocked-file-places': base({ severity: 'high', source: file, summary: { total: 116, byType: { 'Phone Number': 115, 'Street Address': 1 } }, samples: [{ type: 'Phone Number', masked: '********46' }, { type: 'Street Address', masked: '[street address]' }], locations: [
    { type: 'Phone Number', table: null, column: 'T', columnName: 'Mobile <b>evil</b>', cells: 322, rows: [53, 383, 533, 808, 833], shape: '###.#######' },
    { type: 'Phone Number', table: 2, column: 'D', columnName: null, cells: 1, atLeast: true, rows: [7], shape: '##########' }, { type: 'Street Address', table: null, column: 'R', columnName: 'Comments', cells: 1, rows: [248], shape: null }] }),
  'blocked-prompt-medium': base({}),
  'blocked-unchecked-medium': base({ severity: 'medium', source: { ...file, filePath: 'C:\\Donors\\locked.pdf' }, summary: { total: 1, byType: { 'Blocked: could not be checked': 1 } }, samples: [{ type: 'Blocked: could not be checked', masked: '[internal-data]' }] }),
  'allowed-web': base({ action: 'allowed-web-research', severity: 'high', source: { type: 'tool_output', tool: 'WebFetch', filePath: 'https://www.example.org/contact/departments' }, summary: { total: 24, byType: { 'Email Address': 24 } } }),
  'notice-old-plugin': base({ action: undefined, pluginVersion: '0.1.6', severity: 'low', timestamp: '2026-12-30T08:00:00Z' }),
  hostile: base({ user: { email: '<script>alert(1)</script>', osUser: '"><img src=x onerror=1>', hostname: '</td></table>' }, source: { ...file, filePath: 'C:\\x\\<b>evil</b>.csv' }, session: { projectName: "a'b&c" } }),
  'name-from-path': base({ user: { email: 'team@example.com', osUser: 'unknown', hostname: 'PC-1' }, source: { ...file, filePath: 'C:\\Users\\asha.k\\Desktop\\list.csv' } }),
  unnamed: base({ user: { email: 'team@example.com', osUser: '', hostname: 'PC-1' }, source: { ...file, filePath: 'D:\\list.csv' } }),
  empty: {},
};

const problems = [];
for (const [name, body] of Object.entries(samples)) {
  const { subject, html } = render(body);
  const need = (ok, what) => { if (!ok) problems.push(`${name}: ${what}`); };
  need(!/could not be built/.test(html), 'fell back to the plain version');
  need(!/undefined|NaN|\[object/.test(subject + html), 'shows an empty value');
  need(!/<script|<img|<b>evil/i.test(html), 'unescaped input');
  const visible = html.replace(/<!--.*?-->/g, '');
  for (const t of ['table', 'tr', 'td']) need((visible.match(new RegExp(`<${t}[ >]`, 'g')) ?? []).length === (visible.match(new RegExp(`</${t}>`, 'g')) ?? []).length, `unbalanced <${t}>`);
  need(!/display:\s*(?:flex|grid)|position:|background-image|<style|border-radius/i.test(html), 'uses CSS that classic Outlook ignores');
  need(html.length < 90_000, 'over the size where Gmail clips');
  if (process.argv[2]) fs.writeFileSync(path.join(process.argv[2], `${name}.html`), html);
  console.log(`${name}: ${subject}`);
}
const expectName = (name, person) => { if (!render(samples[name]).subject.includes(`, ${person} (`)) problems.push(`${name}: expected ${person} in the subject`); };
expectName('blocked-file-high', 'testuser');
expectName('name-from-path', 'asha.k');
expectName('unnamed', 'Unnamed');
const placesHtml = render(samples['blocked-file-places']).html;
for (const t of ['Where to look in the file', '53, 383, 533, 808, 833 and 317 more', '###.#######', '(sheet 2)']) if (!placesHtml.includes(t)) problems.push(`places: missing ${t}`);
if (/Where to look/.test(render(samples['blocked-prompt-medium']).html)) problems.push('older report shows an empty location table');
const lakh = render(base({ summary: { total: 275351, byType: { 'Email Address': 156060, 'Phone Number': 119291 } } }));
if (!lakh.subject.includes('2,75,351 items') || !lakh.html.includes('>1,56,060<')) problems.push('counts must use lakhs and crores');
const broken = render(null);
if (!/could not be built|alert/i.test(broken.html)) problems.push('null report: no email');
console.log(problems.length ? 'FAIL\n' + problems.join('\n') : 'all email checks passed');
process.exit(problems.length ? 1 : 0);
