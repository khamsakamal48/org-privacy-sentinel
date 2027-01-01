/** Checks the n8n weekly report builder: node tests/weekly-report.mjs [output-dir] */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const code = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'n8n', 'weekly-report.js'), 'utf-8');
const teams = [{ email: 'Team.A@example.com', team: 'Team A', manager: '' }, { email: 'b1@example.com', team: 'Team B' }, { email: 'b2@example.com', team: 'Team B' }, { email: 'donor-team@example.com', team: 'Donor Team' }, { email: 'design-team@example.com', team: 'Design Team' }];
const run = (form, alerts = []) => {
  const src = { 'Choose Dates': [form], 'Get Alerts': alerts, 'Get Teams': teams };
  const wrap = (n) => src[n].map((json) => ({ json }));
  const [o] = new Function('$', code)((n) => ({ first: () => wrap(n)[0], all: () => wrap(n) }));
  return { ...o.json, pdf: Buffer.from(o.binary.data.data, 'base64').toString() };
};
let id = 0;
const alert = (o) => ({ event_id: `real-${++id}`, received_at: '2026-12-30T06:00:00Z', severity: 'high', user_email: 'team.a@example.com', os_user: 'asha', hostname: 'PC-1', project: 'p1', source_type: 'file_access', file_path: 'C:\\Users\\asha\\Desktop\\secret-folder\\list.csv', total: 5, by_type: '{"Email Address":5}', samples: 'Email Address: q***@example.com', plugin_version: '0.2.0', org: '', action: 'blocked', ...o });
const live = { 'Which data?': 'Live alerts', 'From date': '2026-12-25', 'To date': '2026-12-31' };

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const count = (alerts, form = live) => run(form, alerts).incidents;

need(count([alert(), alert({ severity: 'low' }), alert()]) === 1, 'same person, file and day is one incident');
need(count([alert(), alert({ received_at: '2026-12-29T06:00:00Z' })]) === 2, 'another day is another incident');
need(count([alert(), alert({ os_user: 'ravi' })]) === 2, 'another person is another incident');
need(count([alert({ received_at: '2026-12-31T18:29:00Z' }), alert({ received_at: '2026-12-31T18:31:00Z' })]) === 1, 'the last day ends at midnight IST');
need(count([alert({ received_at: '2026-12-24T18:29:00Z' }), alert({ received_at: '2026-12-24T18:31:00Z' })]) === 1, 'the first day starts at midnight IST');
need(count([alert({ event_id: 'test-1' }), alert({ org: 'X (TEST)' }), alert({ plugin_version: 'diag' }), alert({ file_path: 'C:\\x\\tests\\fixtures\\a.csv' })]) === 0, 'test alerts are left out');
need(count([alert({ action: 'allowed-web-research' }), alert({ by_type: '{"Blocked: could not be checked":1}' })]) === 0, 'web research and unchecked files are not incidents');
need(run(live, [alert({ user_email: 'b1@example.com' }), alert({ user_email: 'b2@example.com' })]).teams === 1, 'two accounts of one team are one team');
need(run(live, [alert({ user_email: 'TEAM.A@Example.com' })]).emailHtml.includes('Team A'), 'team match ignores capitals');
need(run(live, [alert({ user_email: 'x@example.com' })]).emailHtml.includes('Unmatched account'), 'unknown account is unmatched');
need(run(live, [alert({ os_user: '' })]).pdf.includes('<b>asha</b>'), 'name comes from the path when the username is missing');
need(run(live, [alert({ os_user: '', file_path: '' })]).pdf.includes('<b>Unnamed</b>'), 'otherwise Unnamed');
need(count([alert({ os_user: '', file_path: '', hostname: 'A' }), alert({ os_user: '', file_path: '', hostname: 'B' })]) === 2, 'unnamed people on two computers stay apart');
need(run(live, [alert()]).emailHtml.includes('Between 25 Dec 2026 and 31 Dec 2026, <b>1 team</b> tried to share email addresses with Claude. Privacy Sentinel, our data protection tool, <b>blocked every attempt</b>.'), 'the email opens by saying what it is about');
need(run({ ...live, 'From date': '2026-12-30', 'To date': '2026-12-30' }, [alert()]).emailHtml.includes('On 30 Dec 2026, '), 'a one-day report says On');
need(/<b>1 team and 1 account not on the team list<\/b>/.test(run(live, [alert(), alert({ user_email: 'x@example.com' })]).emailHtml), 'an unknown account is not called a team');
need(/noticed this but <b>did not block it/.test(run(live, [alert({ action: 'notice' })]).emailHtml), 'nothing blocked is stated');
need(run(live, [alert()]).pdf.includes('All were blocked'), 'the PDF states all blocked');
need(!/All were blocked|blocked every/.test(run(live, [alert({ action: '' })]).emailHtml), 'an unrecorded outcome is never called blocked');
need(/<b>not all of it<\/b>/.test(run(live, [alert({ action: 'notice' }), alert({ os_user: 'z' })]).emailHtml), 'notice-only is stated');
{
  const r = run(live, [alert()]);
  need(!r.emailHtml.includes('asha'), 'the email must not name people');
  need(r.pdf.includes('list.csv') && !/secret-folder/.test(r.pdf + r.emailHtml), 'file name only, never the full path');
  need(!/q\*\*\*/.test(r.pdf + r.emailHtml), 'no masked samples');
  need(!/SAMPLE/.test(r.subject + r.emailHtml + r.pdf), 'live report must not say sample');
}
{
  const r = run(live, [alert({ os_user: '<script>x</script>', file_path: 'C:\\<img src=x>.csv', hostname: '</td>', by_type: '{"<b>evil</b>":1}' })]);
  need(!/<script|<img|<b>evil/.test(r.pdf + r.emailHtml), 'input is escaped');
}
{
  const shown = (alerts, label) => ['emailHtml', 'pdf'].map((k) => run(live, alerts)[k].match(new RegExp(`>([\\d,]+)</div><div[^>]*>${label} blocked<`))?.[1]).join('|');
  const big = (o) => alert({ total: 2500, by_type: '{"Email Address":1500,"Phone Number":900,"Indian Mobile Number":100,"Street Address":7}', ...o });
  const E = 'Email addresses', P = 'Phone numbers';
  need(shown([big(), big()], E) === '1,500|1,500' && shown([big(), big()], P) === '1,000|1,000', 'a retry is not added up, and both phone types count');
  const lakh = run(live, [alert({ total: 10253936, by_type: '{"Email Address":156061,"Phone Number":10097875}' })]);
  for (const k of ['emailHtml', 'pdf']) need(lakh[k].includes('1,56,061') && lakh[k].includes('1,00,97,875') && !lakh[k].includes('156,061'), `${k}: counts use lakhs and crores`);
  const table = lakh.emailHtml.slice(lakh.emailHtml.indexOf('Incidents by team')).match(/<tr>.*?<\/tr>/)[0];
  need((table.match(/<td/g) ?? []).length === 4, 'the email team table keeps to four columns so it fits a phone');
  need(/name="viewport"/.test(lakh.emailHtml) && /<td align="center"[^>]*><!--\[if mso\]><table[^>]*align="center"/.test(lakh.emailHtml), 'the email is centred, in old Outlook too');
  need(shown([big(), alert({ os_user: 'ravi' })], E) === '1,505|1,505', 'different incidents are added up');
  need(shown([big({ action: 'notice' }), big({ action: null }), alert()], E) === '5|5', 'only blocked alerts are counted');
  need(shown([big({ action: 'allowed-web-research' })], E) === '0|0', 'web research is not counted');
  need(/Team A<\/b>.*?>1,500<\/td>.*?>1,000<\/td>/.test(run(live, [big()]).emailHtml), 'the team table shows both counts');
}
need(/found no attempts to share/.test(run(live, [{}]).emailHtml), 'a quiet period is explained');
need(count([], live) === 0 && /No incidents/.test(run(live, [{}]).emailHtml), 'an empty log gives a clean report');
let threw = false; try { run({ ...live, 'From date': '2027-01-05' }); } catch { threw = true; }
need(threw, 'reversed dates are refused');

const s = run({});
need(/^SAMPLE - /.test(s.subject) && s.emailHtml.includes('SAMPLE DATA') && s.pdf.includes('SAMPLE DATA'), 'sample runs are labelled everywhere');
need(s.teams === 4 && ['Donor Team', 'Giving Team', 'Design Team'].every((t) => s.emailHtml.includes(t)), 'the sample brings its own made-up teams');
need(s.incidents === 7, `sample should have 7 incidents, got ${s.incidents}`);
need(/<td bgcolor="#F4F6F9"[^>]*><div[^>]*>How to read this report/.test(s.pdf), 'the guide sits in its own grey box');
need(!/AI assistant/.test(s.emailHtml + s.pdf), 'old wording');
for (const [n, h] of Object.entries({ email: s.emailHtml, pdf: s.pdf })) {
  const v = h.replace(/<!--.*?-->/g, '');
  need(!/undefined|NaN|\[object/.test(v), `${n}: shows an empty value`);
  for (const t of ['table', 'tr', 'td', 'div']) need((v.match(new RegExp(`<${t}[ >]`, 'g')) ?? []).length === (v.match(new RegExp(`</${t}>`, 'g')) ?? []).length, `${n}: unbalanced <${t}>`);
  if (process.argv[2]) fs.writeFileSync(path.join(process.argv[2], `weekly-${n}.html`), h);
}
console.log(s.subject);
console.log(problems.length ? 'FAIL\n' + problems.join('\n') : 'all report checks passed');
process.exit(problems.length ? 1 : 0);
