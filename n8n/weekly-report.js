// Builds the management report (draft email + PDF source) from the alert log.
// Pasted into the n8n Code node "Build Report"; keep the two in step.
// Email: totals and teams only. PDF: names and incidents. Neither shows masked
// samples or full file paths.
const form = $('Choose Dates').first().json;
const alertRows = $('Get Alerts').all().map((i) => i.json);
const teamRows = $('Get Teams').all().map((i) => i.json);

const DAY = 86400000;
const TZ = 'Asia/Kolkata';
const esc = (v) => String(v ?? '').slice(0, 300).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// Indian grouping: 1,56,061 and 1,00,00,000.
const num = (n) => (Number(n) || 0).toLocaleString('en-IN');
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const isoDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });
const niceDay = (d) => new Date(d).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' });
const niceTime = (d) => new Date(d).toLocaleString('en-GB', { timeZone: TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

// ---- Dates (IST). Blank means the last 7 days, including today. ----
const day = (v) => (String(v ?? '').match(/^\d{4}-\d{2}-\d{2}/) ?? [''])[0];
const toDay = day(form['To date']) || isoDay(Date.now());
const end = Date.parse(`${toDay}T00:00:00+05:30`) + DAY;
const start = day(form['From date']) ? Date.parse(`${day(form['From date'])}T00:00:00+05:30`) : end - 7 * DAY;
if (start >= end) throw new Error('"From date" is after "To date". Run the form again with the dates swapped.');
const period = `${niceDay(start)} to ${niceDay(end - 1)}`;
const sample = !/^live/i.test(String(form['Which data?'] ?? ''));

// ---- Teams: the shared Claude account identifies the team. ----
const sampleTeams = [{ email: 'donor-team@example.com', team: 'Donor Team' }, { email: 'giving-team@example.com', team: 'Giving Team' }, { email: 'design-team@example.com', team: 'Design Team' }];
const teams = new Map((sample ? sampleTeams : teamRows).filter((t) => t.email).map((t) => [String(t.email).trim().toLowerCase(), t]));
const teamOf = (email) => teams.get(String(email ?? '').trim().toLowerCase());

function sampleRows() {
  const [a, b, c, d] = ['donor-team@example.com', 'giving-team@example.com', 'design-team@example.com', 'someone.else@example.com'];
  const row = (daysAgo, hour, email, os_user, severity, file, types, extra = {}) => ({
    received_at: new Date(end - (daysAgo + 1) * DAY + hour * 3600000).toISOString(), user_email: email, os_user, hostname: `${(os_user || 'PC').toUpperCase()}-PC`, severity, action: 'blocked',
    source_type: file ? 'file_access' : 'prompt', file_path: file ? `C:\\Users\\${os_user || 'Public'}\\Documents\\${file}` : '', project: 'sample', total: Object.values(types).reduce((x, y) => x + y, 0), by_type: JSON.stringify(types), ...extra,
  });
  const E = 'Email Address', P = 'Phone Number';
  return [
    row(0, 11, a, 'sample.one', 'high', 'Donor list.xlsx', { [E]: 212, [P]: 205 }), row(0, 11.1, a, 'sample.one', 'high', 'Donor list.xlsx', { [E]: 212, [P]: 205 }), row(0, 11.3, a, 'sample.one', 'high', 'Donor list.xlsx', { [E]: 212, [P]: 205 }),
    row(2, 15, a, 'sample.one', 'high', 'Pledges.csv', { [E]: 88 }), row(3, 10, a, 'sample.two', 'medium', '', { [P]: 2 }),
    row(1, 12, b, 'sample.three', 'medium', 'Receipts.pdf', { [E]: 6, [P]: 4 }), row(4, 17, b, 'sample.four', 'low', '', { [E]: 1 }),
    row(5, 9, c, '', 'medium', '', { [E]: 3 }), row(3, 16, d, 'sample.five', 'low', '', { [P]: 1 }),
    row(2, 14, c, 'sample.six', 'high', 'https://www.example.org/contact', { [E]: 24 }, { action: 'allowed-web-research', source_type: 'tool_output' }),
    row(1, 10, b, 'sample.three', 'low', 'Scan.pdf', { 'Blocked: could not be checked': 1 }),
    row(8, 11, a, 'sample.one', 'high', 'Old list.xlsx', { [E]: 40 }), row(9, 12, b, 'sample.four', 'medium', '', { [P]: 2 }),
  ];
}

// ---- Keep real alerts only: test sends and the plugin's own test files do not count. ----
const isTest = (r) => /^(test|diag)-/i.test(r.event_id ?? '') || /\(TEST\)/i.test(r.org ?? '') || /test|diag/i.test(r.plugin_version ?? '') || /[\\/]tests[\\/]fixtures[\\/]/i.test(r.file_path ?? '');
const rows = (sample ? sampleRows() : alertRows.filter((r) => r.received_at && !isTest(r))).map((r) => ({ ...r, at: new Date(r.received_at).getTime() }));

const rank = { low: 1, medium: 2, high: 3 };
const label = { low: 'Low', medium: 'Medium', high: 'High' };
const color = { low: '#2F5D8A', medium: '#A84300', high: '#B42318' };
const named = (v) => (/^(unknown|public|default|all users)?$/i.test(String(v ?? '').trim()) ? '' : String(v).trim());
const typesOf = (r) => { try { return JSON.parse(r.by_type || '{}'); } catch { return {}; } };
const countOf = (types, kind) => Object.entries(types).reduce((sum, [k, n]) => sum + (kind.test(k) ? Number(n) || 0 : 0), 0);
const STATUS = { blocked: 'Blocked', notice: 'Notice only', '': 'Not recorded' };

// One incident = same person, same file (or same chat folder for pasted text), same day.
function incidentsIn(from, to) {
  const map = new Map();
  let web = 0, unchecked = 0;
  for (const r of rows) {
    if (r.at < from || r.at >= to) continue;
    const types = typesOf(r);
    if (r.action === 'allowed-web-research') { web++; continue; }
    if (Object.keys(types).some((k) => /could not be checked/i.test(k))) { unchecked++; continue; }
    const person = named(r.os_user) || named(String(r.file_path ?? '').match(/^[a-z]:[\\/]+users[\\/]+([^\\/]+)/i)?.[1]) || 'Unnamed';
    const email = String(r.user_email ?? '').trim().toLowerCase();
    // Unnamed or generic logins could be several people, so keep computers apart.
    const personKey = [email, person.toLowerCase(), /^(unnamed|admin|administrator|user|guest)$/i.test(person) ? r.hostname : ''].join('|');
    const file = r.file_path ? String(r.file_path).split(/[\\/]/).pop() : '';
    const key = [isoDay(r.at), personKey, file || `text:${r.project ?? ''}`].join('|');
    const t = teamOf(email);
    const i = map.get(key) ?? map.set(key, { at: r.at, person, personKey, email, team: t?.team || 'Unmatched account', manager: t?.manager || '', hosts: new Set(), file, severity: 'low', total: 0, types: {}, attempts: 0, emails: 0, phones: 0, statuses: new Set() }).get(key);
    i.at = Math.min(i.at, r.at);
    i.attempts++;
    if (r.hostname) i.hosts.add(r.hostname);
    if ((rank[r.severity] ?? 1) > rank[i.severity]) i.severity = r.severity;
    if (Number(r.total) >= i.total) { i.total = Number(r.total) || 0; i.types = types; }
    i.statuses.add(STATUS[r.action || ''] ?? 'Notice only');
    // Blocked alerts only, and the largest attempt: a retry must not count the same contacts twice.
    if (r.action === 'blocked') {
      i.emails = Math.max(i.emails, countOf(types, /e-?mail/i));
      i.phones = Math.max(i.phones, countOf(types, /phone|mobile/i));
    }
  }
  return { list: [...map.values()].sort((x, y) => rank[y.severity] - rank[x.severity] || y.at - x.at), web, unchecked };
}

const { list: incidents, web, unchecked } = incidentsIn(start, end);
const before = incidentsIn(start - (end - start), start).list.length;
const sumOf = (list, key) => list.reduce((sum, i) => sum + i[key], 0);
const group = (key) => {
  const m = new Map();
  for (const i of incidents) (m.get(i[key]) ?? m.set(i[key], []).get(i[key])).push(i);
  return [...m.values()].map((l) => ({ first: l[0], list: l, high: l.filter((i) => i.severity === 'high').length, people: new Set(l.map((i) => i.personKey)).size, emails: sumOf(l, 'emails'), phones: sumOf(l, 'phones'), top: l[0].severity }))
    .sort((x, y) => y.high - x.high || y.list.length - x.list.length);
};
const byTeam = group('team');
const byPerson = group('personKey');
const high = incidents.filter((i) => i.severity === 'high').length;
const repeat = byPerson.filter((p) => p.list.length > 1).length;
const statuses = new Set(incidents.flatMap((i) => [...i.statuses]));
const outcome = !incidents.length ? '' : statuses.size === 1 && statuses.has('Blocked') ? ' All were blocked before reaching Claude.'
  : statuses.has('Notice only') ? ' Some were not blocked; the PDF shows which.' : ' Whether they were blocked was not recorded for some; the PDF shows which.';
const quiet = new Set([...teams.values()].map((t) => t.team).filter((t) => !byTeam.some((b) => b.first.team === t))).size;
const showManager = byTeam.some((t) => t.first.manager);

// An account missing from the team list is not a team, so it is counted apart.
const knownTeams = byTeam.filter((t) => t.first.team !== 'Unmatched account').length;
const strays = new Set(incidents.filter((i) => i.team === 'Unmatched account').map((i) => i.email)).size;
const groups = [knownTeams && plural(knownTeams, 'team'), strays && `${plural(strays, 'account')} not on the team list`].filter(Boolean).join(' and ');
const headline = incidents.length
  ? `${plural(incidents.length, 'incident')} across ${groups}, ${high ? `${num(high)} of them high severity` : 'none high severity'}`
  : 'No incidents in this period';
const change = `The previous ${plural(Math.round((end - start) / DAY), 'day')} had ${num(before)}.`;

// ---- Shared pieces (tables + inline styles, for Outlook and the PDF converter). ----
const FONT = "font-family:'Segoe UI',Helvetica,Arial,sans-serif;";
const sev = (s) => `<b style="color:${color[s]};">${label[s]}</b>`;
const table = (heads, body, widths = []) => `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><thead><tr>${heads.map((h, n) => `<td bgcolor="#F4F6F9"${widths[n] ? ` width="${widths[n]}"` : ''} style="${FONT}background-color:#F4F6F9;padding:8px 10px;font-size:12px;line-height:17px;font-weight:bold;color:#3A4354;">${h}</td>`).join('')}</tr></thead><tbody>` +
  body.map((r) => `<tr>${r.map((v) => `<td valign="top" style="${FONT}padding:8px 10px;border-bottom:1px solid #E4E7EC;font-size:13px;line-height:18px;color:#1D2433;">${v}</td>`).join('')}</tr>`).join('') + '</tbody></table>';
const banner = (side = 32) => sample ? `<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#FFF3E0" style="${FONT}background-color:#FFF3E0;padding:10px ${side}px;font-size:14px;line-height:20px;color:#1D2433;"><b>SAMPLE DATA.</b> These incidents and people are invented. Do not forward.</td></tr></table>` : '';
const stat = ([n, t, c = '#1D2433'], width) => `<td width="${width}%" valign="top" style="${FONT}padding:0 8px 16px 0;"><div style="font-size:22px;line-height:28px;font-weight:bold;color:${c};">${num(n)}</div><div style="font-size:12px;line-height:17px;color:#5B6472;">${t}</div></td>`;
const totals = [[sumOf(incidents, 'emails'), 'Email addresses blocked'], [sumOf(incidents, 'phones'), 'Phone numbers blocked'], [incidents.length, 'Incidents'], [high, 'High severity', high ? color.high : undefined], [byPerson.length, 'People involved'], [before, 'Incidents in previous period']];
const stats = (perRow) => `<table width="100%" cellpadding="0" cellspacing="0" border="0">${totals.map((t, n) => (n % perRow ? '' : '<tr>') + stat(t, Math.floor(100 / perRow)) + (n % perRow === perRow - 1 ? '</tr>' : '')).join('')}</table>`;
const p = (t, top = 0) => `<div style="${FONT}padding-top:${top}px;font-size:14px;line-height:21px;color:#1D2433;">${t}</div>`;
const small = (t) => `<div style="${FONT}padding-top:10px;font-size:12px;line-height:18px;color:#5B6472;">${t}</div>`;
const h2 = (t) => `<div style="${FONT}padding:24px 0 8px 0;font-size:16px;line-height:22px;font-weight:bold;color:#1D2433;">${t}</div>`;
const header = (title, side = 32) => `<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#1F3A5F" style="${FONT}background-color:#1F3A5F;padding:22px ${side}px;color:#FFFFFF;"><div style="font-size:13px;line-height:18px;color:#FFFFFF;">Privacy Sentinel &middot; IITB ACR</div><div style="padding-top:8px;font-size:22px;line-height:28px;font-weight:bold;color:#FFFFFF;">${title}</div><div style="padding-top:4px;font-size:14px;line-height:20px;color:#FFFFFF;">${period}</div></td></tr></table>`;
const notCounted = [web && `${plural(web, 'time')} Claude found many contacts on a public web page (allowed)`, unchecked && `${plural(unchecked, 'file or message', 'files or messages')} that could not be checked (blocked)`].filter(Boolean).join(' and ');

// ---- Email ----
// Opening lines for a reader who has never seen this report.
const span = isoDay(start) === isoDay(end - 1) ? `On ${niceDay(start)}` : `Between ${niceDay(start)} and ${niceDay(end - 1)}`;
const seen = (kind) => incidents.some((i) => countOf(i.types, kind));
const shared = [seen(/e-?mail/i) && 'email addresses', seen(/phone|mobile/i) && 'phone numbers'].filter(Boolean).join(' and ') || 'personal data';
const TOOL = 'Privacy Sentinel, our data protection tool,';
const result = statuses.size === 1 && statuses.has('Blocked') ? `${TOOL} <b>blocked every attempt</b>.`
  : !statuses.has('Blocked') && !statuses.has('Not recorded') ? `${TOOL} noticed this but <b>did not block it</b>.`
  : statuses.has('Notice only') ? `${TOOL} blocked some of this, but <b>not all of it</b>.`
  : `${TOOL} noticed this, but <b>whether every attempt was blocked was not recorded</b>.`;
const intro = incidents.length
  ? `${span}, <b>${groups}</b> ${statuses.has('Notice only') ? 'shared or tried to share' : 'tried to share'} ${shared} with Claude. ${result} The summary is below, and the attached PDF has the details.`
  : `${span}, ${TOOL} found no attempts to share email addresses or phone numbers with Claude.`;
const attention = [];
if (repeat) attention.push(`<b>${plural(repeat, 'person', 'people')} had more than one incident.</b> The PDF names them.`);
if (byTeam.some((t) => t.first.team === 'Unmatched account')) attention.push('<b>Some incidents came from an account that is not on the team list.</b>');
if (statuses.has('Notice only')) attention.push('<b>Some incidents were not blocked.</b> Either the data was something the tool only reports, such as street addresses, or the computer has an older version of the tool.');
const teamTable = table(['Team', 'Incidents', 'High', 'People', 'Emails blocked', 'Phones blocked', 'Highest severity', ...(showManager ? ['Manager'] : [])],
  byTeam.map((t) => [esc(t.first.team), `<b>${num(t.list.length)}</b>`, num(t.high), num(t.people), num(t.emails), num(t.phones), sev(t.top), ...(showManager ? [esc(t.first.manager) || '-'] : [])]));
// Email only: four narrow columns fit a phone without phone-only styles, which Outlook can drop when a draft is edited or forwarded.
const emailCell = (extra) => `${FONT}padding:9px 6px;font-size:13px;line-height:18px;${extra}`;
const emailHead = (t, align) => `<td bgcolor="#F4F6F9" align="${align}" valign="bottom" style="${emailCell('background-color:#F4F6F9;font-size:12px;font-weight:bold;color:#3A4354;')}">${t}</td>`;
const emailNum = (n) => `<td align="right" valign="top" style="${emailCell('border-bottom:1px solid #E4E7EC;color:#1D2433;')}">${num(n)}</td>`;
const emailTeamTable = `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>${emailHead('Team', 'left')}${emailHead('Incidents', 'right')}${emailHead('Emails blocked', 'right')}${emailHead('Phones blocked', 'right')}</tr>` +
  byTeam.map((t) => `<tr><td valign="top" style="${emailCell('border-bottom:1px solid #E4E7EC;color:#1D2433;word-break:break-word;')}"><b>${esc(t.first.team)}</b><div style="font-size:12px;line-height:17px;color:#5B6472;">${sev(t.top)} severity, ${num(t.high)} high, ${plural(t.people, 'person', 'people')}${t.first.manager ? `<br>Manager: ${esc(t.first.manager)}` : ''}</div></td>${emailNum(t.list.length)}${emailNum(t.emails)}${emailNum(t.phones)}</tr>`).join('') + '</table>';
const emailHtml = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="format-detection" content="telephone=no"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head><body bgcolor="#EEF1F5" style="margin:0;padding:0;background-color:#EEF1F5;">` +
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EEF1F5" style="background-color:#EEF1F5;"><tr><td align="center" style="padding:24px 8px;"><!--[if mso]><table role="presentation" align="center" width="680" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->` +
  `<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFF" style="max-width:680px;margin:0 auto;background-color:#FFFFFF;"><tr><td align="left">${header('Donor data incidents in Claude', 20)}${banner(20)}</td></tr><tr><td align="left" style="padding:22px 20px 28px 20px;">` +
  p(intro) + p(`<b>${headline.replace(` across ${groups}`, '')}.</b> ${change}`, 12) + `<div style="padding-top:20px;">${stats(2)}</div>` +
  (incidents.length ? h2('Incidents by team') + emailTeamTable + (quiet ? small(`${plural(quiet, 'other team')} had no incidents.`) : '') : '') +
  (attention.length ? h2('Needs attention') + attention.map((a) => p(a, 4)).join('') : '') +
  p(incidents.length ? 'The attached PDF lists the people and incidents. Please check an incident with the person before acting on it, because false alarms happen.' : 'The attached PDF has the same summary for your records.', 22) +
  `</td></tr></table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;

// ---- PDF ----
const MAX = 200;
const guide = [
  ['What this report shows', 'Times when someone tried to share personal data, mainly email addresses and phone numbers, with Claude.'],
  ['Incident', 'One person sharing one file on one day. If they try the same file three times that day, it is still one incident. Text typed or pasted in the same project folder on the same day also counts as one.'],
  ['Attempts', 'How many times they tried. In the example above, 3.'],
  ['Emails and phones blocked', 'How many were stopped. Repeat tries are not added up. If the same contact is in two different files, it is counted twice.'],
  ['Severity', 'How serious it is, based mainly on how much was found. High usually means 20 or more items, or a contact list.'],
  ['Names', 'The name is the Windows sign-in name, and the team comes from the Claude account used. Someone else may have been using the computer, and the tool can make mistakes, so please speak to the person first.'],
  ...(notCounted ? [['Left out of the numbers', `${notCounted}.`]] : []),
];
const guideBox = `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px;page-break-inside:avoid;"><tr><td bgcolor="#F4F6F9" style="${FONT}background-color:#F4F6F9;border-left:4px solid #1F3A5F;padding:16px 20px 18px 20px;"><div style="font-size:16px;line-height:22px;font-weight:bold;color:#1D2433;">How to read this report</div>${guide.map(([t, d]) => p(`<b>${t}:</b> ${d}`, 8)).join('')}</td></tr></table>`;
const found = (i) => Object.entries(i.types).map(([k, n]) => `${esc(k)}: ${num(n)}`).join('<br>') || '-';
const pdfHtml = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Donor data incidents</title><style>@page{size:A4 landscape;margin:12mm;}tr{page-break-inside:avoid;}</style></head><body style="margin:0;background-color:#FFFFFF;">${header('Donor data incidents in Claude: details')}${banner()}` +
  `<div style="padding:20px 32px;">` + p(`<b>${headline}.</b>${outcome} ${change}`) + `<div style="padding-top:16px;">${stats(6)}</div>` +
  (incidents.length ? h2('Teams') + teamTable +
    h2('People') + table(['Windows user', 'Team', 'Claude account', 'Computer', 'Incidents', 'High', 'Highest severity'], byPerson.map((g) => [`<b>${esc(g.first.person)}</b>`, esc(g.first.team), esc(g.first.email) || '-', esc([...new Set(g.list.flatMap((i) => [...i.hosts]))].join(', ')) || '-', num(g.list.length), num(g.high), sev(g.top)])) +
    h2('Incidents') + table(['First seen (IST)', 'Windows user', 'Team', 'What was shared', 'What was found', 'Attempts', 'Severity', 'Outcome'], incidents.slice(0, MAX).map((i) => [niceTime(i.at), `<b>${esc(i.person)}</b>`, esc(i.team), i.file ? esc(i.file) : 'Typed, pasted or read as text', found(i), num(i.attempts), sev(i.severity), [...i.statuses].join(', ')])) +
    (incidents.length > MAX ? small(`Showing the ${MAX} most severe of ${num(incidents.length)} incidents.`) : '') : '') +
  guideBox + `</div></body></html>`;

const tag = sample ? 'SAMPLE - ' : '';
const fileBase = `${sample ? 'SAMPLE ' : ''}Donor data incidents ${isoDay(start)} to ${isoDay(end - 1)}`;
return [{
  json: { subject: `${tag}Donor data incidents in Claude, ${period}`, emailHtml, tempName: `privacy-report-temp-${Date.now()}.html`, pdfName: `${fileBase}.pdf`, incidents: incidents.length, teams: byTeam.length },
  binary: { data: { data: Buffer.from(pdfHtml, 'utf-8').toString('base64'), mimeType: 'text/html', fileName: 'report.html', fileExtension: 'html' } },
}];
