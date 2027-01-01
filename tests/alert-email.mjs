/** Renders the n8n alert email for typical reports: node tests/alert-email.mjs [output-dir] */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const code = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'n8n', 'alert-email.js'), 'utf-8');
const TEAMS = [{ email: 'Team@example.com ', team: 'IT & Operations' }, { email: 'asha.rao@example.com', team: 'Asha Rao' }, { email: 'giving@example.com', team: 'Giving Team' }, { email: '', team: 'No account' }];
/** `teams`: rows of the team table, or null when reading it failed. */
export const render = (body, teams = TEAMS) => new Function('$', code)((node) => {
  if (node === 'Sentinel Webhook') return { first: () => ({ json: { body } }) };
  if (node === 'Get Team Managers' && teams) return { all: () => teams.map((json) => ({ json })) };
  throw new Error(`no data from ${node}`);
})[0]?.json;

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
  'street-address-only': base({ action: undefined, severity: 'medium', source: file, summary: { total: 3, byType: { 'Street Address': 3 } }, samples: [] }),
  'access-key': base({ action: undefined, severity: 'high', summary: { total: 1, byType: { 'AWS API Key': 1 } }, samples: [] }),
  'dataset-only': base({ action: undefined, severity: 'high', source: file, summary: { total: 0, byType: {} }, samples: [], addressDataset: { column: 'address', rows: 50 } }),
  'allowed-web': base({ action: 'allowed-web-research', severity: 'high', source: { type: 'tool_output', tool: 'WebFetch', filePath: 'https://www.example.org/contact/departments' }, summary: { total: 24, byType: { 'Email Address': 24 } } }),
  'notice-old-plugin': base({ action: undefined, pluginVersion: '0.1.6', severity: 'low', timestamp: '2026-12-30T08:00:00Z' }),
  hostile: base({ user: { email: '<script>alert(1)</script>', osUser: '"><img src=x onerror=1>', hostname: '</td></table>' }, source: { ...file, filePath: 'C:\\x\\<b>evil</b>.csv' }, session: { projectName: "a'b&c" } }),
  'name-from-path': base({ user: { email: 'team@example.com', osUser: 'unknown', hostname: 'PC-1' }, source: { ...file, filePath: 'C:\\Users\\asha.k\\Desktop\\list.csv' } }),
  'online-chat': base({ user: { email: 'team@example.com', osUser: 'unknown', hostname: 'vm', platform: 'linux' }, source: { ...file, tool: null, filePath: '/mnt/user-data/uploads/list.xlsx' } }),
  'online-chat-no-account': base({ user: { email: null, osUser: 'unknown', hostname: 'vm', platform: 'linux' } }),
  'online-chat-phones': base({ user: { email: 'team@example.com', osUser: 'unknown', hostname: 'vm', platform: 'linux' }, summary: { total: 2, byType: { 'Phone Number': 2 } } }),
  'online-chat-emails': base({ user: { email: 'team@example.com', osUser: 'unknown', hostname: 'vm', platform: 'linux' }, summary: { total: 5, byType: { 'Email Address': 5 } } }),
  unnamed: base({ user: { email: 'team@example.com', osUser: '', hostname: 'PC-1' }, source: { ...file, filePath: 'D:\\list.csv' } }),
  empty: {},
};

const problems = [];
const NO_EMAIL = ['allowed-web', 'blocked-unchecked-medium'];
for (const [name, body] of Object.entries(samples)) {
  if (NO_EMAIL.includes(name)) {
    if (render(body)) problems.push(`${name}: must not send an email`);
    continue;
  }
  const { subject, html } = render(body);
  const need = (ok, what) => { if (!ok) problems.push(`${name}: ${what}`); };
  need(!/could not be built/.test(html), 'fell back to the plain version');
  need(!/undefined|NaN|\[object/.test(subject + html), 'shows an empty value');
  need(!/<script|<img|<b>evil/i.test(html), 'unescaped input');
  const visible = html.replace(/<!--.*?-->/g, '');
  for (const t of ['table', 'tr', 'td']) need((visible.match(new RegExp(`<${t}[ >]`, 'g')) ?? []).length === (visible.match(new RegExp(`</${t}>`, 'g')) ?? []).length, `unbalanced <${t}>`);
  need(!/display:\s*(?:flex|grid)|position:|background-image|<style|border-radius/i.test(html), 'uses CSS that classic Outlook ignores');
  need(!/AI Champions|AI assistant|Looks like<|shape|someone/i.test(subject + html), 'old wording');
  need(/<b>[^<]+<\/b> (tried to share|shared) .* with Claude\. Privacy Sentinel, our data protection tool, (blocked it|noticed it but did not block it)\. The details are below\./.test(html), 'no opening line');
  need((body.action === 'blocked') === subject.startsWith('Blocked: '), 'the subject must say blocked only when it was');
  need(html.length < 90_000, 'over the size where Gmail clips');
  if (process.argv[2]) fs.writeFileSync(path.join(process.argv[2], `${name}.html`), html);
  console.log(`${name}: ${subject}`);
}
const expectSubject = (name, want) => { const got = render(samples[name]).subject; if (got !== want) problems.push(`${name}: subject is "${got}"`); };
expectSubject('blocked-file-high', 'Blocked: testuser tried to share 212 email addresses, 205 phone numbers and 20 street addresses with Claude');
expectSubject('blocked-prompt-medium', 'Blocked: testuser tried to share 1 email address and 1 phone number with Claude');
expectSubject('notice-old-plugin', 'Not blocked: testuser shared 1 email address and 1 phone number with Claude');
expectSubject('street-address-only', 'Not blocked: testuser shared 3 street addresses with Claude');
expectSubject('access-key', 'Not blocked: testuser shared 1 password or access key with Claude');
expectSubject('dataset-only', 'Not blocked: testuser shared a contact list with Claude');
expectSubject('name-from-path', 'Blocked: asha.k tried to share 1 email address and 1 phone number with Claude');
expectSubject('online-chat', 'Blocked: IT & Operations team (team@example.com) tried to share 1 email address and 1 phone number with Claude');
expectSubject('online-chat-phones', 'Blocked: IT & Operations team (team@example.com) tried to share 2 phone numbers with Claude');
expectSubject('online-chat-emails', 'Blocked: IT & Operations team (team@example.com) tried to share 5 email addresses with Claude');
expectSubject('online-chat-no-account', 'Blocked: A Claude Chat or Cowork user tried to share 1 email address and 1 phone number with Claude');
const chat = render(samples['online-chat']).html;
for (const t of ['<b>IT &amp; Operations team (team@example.com)</b> tried to share', '>Team</td>', '>IT &amp; Operations</td>', '<i>Not visible in Claude Chat, Cowork or Code on the web</i>', 'Who was it?', 'IITB DRF']) if (!chat.includes(t)) problems.push(`online chat: missing ${t}`);
if (/>vm<|IITB ACR|employee's computer/.test(chat)) problems.push('online chat: shows the temporary computer, the old name or a wrong privacy line');
const laptop = render(samples['blocked-file-high']).html;
if (/Who was it|not visible/.test(laptop) || !laptop.includes('IITB DRF')) problems.push('laptop alert: chat note shown, or old name');
expectSubject('unnamed', 'Blocked: IT & Operations team (team@example.com) tried to share 1 email address and 1 phone number with Claude');
const from = (email) => base({ user: { email, osUser: 'unknown', hostname: 'vm', platform: 'linux' } });
const said = (what, body, teams, want) => { const got = render(body, teams).subject; if (!got.startsWith(`Blocked: ${want} tried`)) problems.push(`${what}: subject is "${got}"`); };
said('personal account', from('asha.rao@example.com'), undefined, 'Asha Rao (asha.rao@example.com)');
if (!/>Account holder</.test(render(from('asha.rao@example.com')).html)) problems.push('personal account: called a team');
said('name already ends in team', from('giving@example.com'), undefined, 'Giving Team (giving@example.com)');
said('account not in the table', from('new@example.com'), undefined, 'new@example.com');
for (const t of [null, [], [{}], [{ error: 'table not found' }]]) said('team table unavailable', from('team@example.com'), t, 'team@example.com');
said('no account', from(null), undefined, 'A Claude Chat or Cowork user');
const onLaptop = render(base({ user: { email: 'team@example.com', osUser: 'testuser', hostname: 'PC-1', platform: 'win32' } }));
if (!onLaptop.subject.startsWith('Blocked: testuser tried') || !onLaptop.html.includes('>IT &amp; Operations</td>')) problems.push('laptop: the Windows name must lead, with the team below');
const placesHtml = render(samples['blocked-file-places']).html;
for (const t of ['Where to look in the file', '53, 383, 533, 808, 833 and 317 more', '(sheet 2)']) if (!placesHtml.includes(t)) problems.push(`places: missing ${t}`);
if (placesHtml.includes('###')) problems.push('places: still shows the removed column');
if (/Where to look/.test(render(samples['blocked-prompt-medium']).html)) problems.push('older report shows an empty location table');
const lakh = render(base({ summary: { total: 275351, byType: { 'Email Address': 156060, 'Phone Number': 119291 } } }));
if (!lakh.subject.includes('1,56,060 email addresses and 1,19,291 phone numbers') || !lakh.html.includes('>1,56,060<')) problems.push('counts must use lakhs and crores');
const broken = render(null);
if (!/could not be built|alert/i.test(broken.html)) problems.push('null report: no email');
console.log(problems.length ? 'FAIL\n' + problems.join('\n') : 'all email checks passed');
process.exit(problems.length ? 1 : 0);
