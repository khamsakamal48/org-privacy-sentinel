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
need(run(live, [alert()]).emailHtml.includes('All were blocked'), 'all blocked is stated');
need(!run(live, [alert({ action: '' })]).emailHtml.includes('All were blocked'), 'an unrecorded outcome is never called blocked');
need(/Some were not blocked/.test(run(live, [alert({ action: 'notice' }), alert({ os_user: 'z' })]).emailHtml), 'notice-only is stated');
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
need(count([], live) === 0 && /No incidents/.test(run(live, [{}]).emailHtml), 'an empty log gives a clean report');
let threw = false; try { run({ ...live, 'From date': '2027-01-05' }); } catch { threw = true; }
need(threw, 'reversed dates are refused');

const s = run({});
need(/^SAMPLE - /.test(s.subject) && s.emailHtml.includes('SAMPLE DATA') && s.pdf.includes('SAMPLE DATA'), 'sample runs are labelled everywhere');
need(s.incidents === 7, `sample should have 7 incidents, got ${s.incidents}`);
for (const [n, h] of Object.entries({ email: s.emailHtml, pdf: s.pdf })) {
  const v = h.replace(/<!--.*?-->/g, '');
  need(!/undefined|NaN|\[object/.test(v), `${n}: shows an empty value`);
  for (const t of ['table', 'tr', 'td', 'div']) need((v.match(new RegExp(`<${t}[ >]`, 'g')) ?? []).length === (v.match(new RegExp(`</${t}>`, 'g')) ?? []).length, `${n}: unbalanced <${t}>`);
  if (process.argv[2]) fs.writeFileSync(path.join(process.argv[2], `weekly-${n}.html`), h);
}
console.log(s.subject);
console.log(problems.length ? 'FAIL\n' + problems.join('\n') : 'all report checks passed');
process.exit(problems.length ? 1 : 0);
