// Builds the alert email (subject + HTML) from a Privacy Sentinel report.
// Pasted into the n8n Code node "Build Alert Email"; keep the two in step.
// Layout: tables + inline styles + bgcolor, so classic Outlook (Word engine),
// new Outlook, Apple Mail and Gmail all render it. No images, no web fonts.
const r = $('Sentinel Webhook').first().json.body ?? {};
// The Claude account says which team it is. An alert never waits for, or fails on, this table.
const teamRow = (() => {
  try {
    const key = (v) => String(v ?? '').trim().toLowerCase();
    return $('Get Team Managers').all().map((i) => i.json).find((t) => key(t.email) && key(t.email) === key(r.user?.email)) ?? {};
  } catch (e) {
    return {};
  }
})();

// Every value comes from a laptop, so escape all of it.
const esc = (v) => String(v ?? '').slice(0, 400).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const FONT = "font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;";
// Indian grouping: 1,56,061 and 1,00,00,000.
const num = (n) => (Number(n) || 0).toLocaleString('en-IN');
const count = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
const when = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'Unknown' : d.toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' IST';
};

function build() {
  const sev = ['low', 'medium', 'high'].includes(r.severity) ? r.severity : 'low';
  const C = {
    high: { main: '#B42318', soft: '#FDECEA', label: 'HIGH' },
    medium: { main: '#A84300', soft: '#FFF3E0', label: 'MEDIUM' },
    low: { main: '#2F5D8A', soft: '#EAF1F8', label: 'LOW' },
  }[sev];
  const src = r.source ?? {};
  const byType = Object.entries(r.summary?.byType ?? {});
  // Plain names for what was found; the type names come from the plugin.
  const KINDS = [[/^email address$/i, 'email address', 'email addresses'], [/(phone|mobile) number$/i, 'phone number', 'phone numbers'], [/^street address$/i, 'street address', 'street addresses'], [/^credit card/i, 'card number', 'card numbers'], [/social security/i, 'ID number', 'ID numbers'], [/./, 'password or access key', 'passwords or access keys']];
  const sums = KINDS.map(() => 0);
  for (const [k, n] of byType) sums[KINDS.findIndex(([re]) => re.test(k))] += Number(n) || 0;
  const join = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}` : l[0]) || (r.addressDataset ? 'a contact list' : 'personal data');
  const kinds = KINDS.map(([, one, many], i) => ({ n: sums[i], one, many })).filter((k) => k.n > 0);
  const amounts = join(kinds.map((k) => count(k.n, k.one, k.many)));
  const names = join(kinds.map((k) => k.many));
  const blocked = r.action === 'blocked';

  const how = src.type === 'prompt' ? 'Typed or pasted into a message'
    : src.type === 'file_access' ? (src.tool ? `File opened by Claude (${src.tool})` : 'File shared in a message')
    : src.tool ? `Result of ${src.tool}` : 'Already present in the conversation';
  const user = r.user ?? {};
  // The Claude account is shared by a team, so the Windows username names the person.
  // If it is missing, take it from a C:\\Users\\<name> path; otherwise the account stands in for the name.
  const named = (v) => (/^(unknown|public|default|all users)?$/i.test(String(v ?? '').trim()) ? '' : String(v).trim());
  const fromPath = [src.filePath, r.session?.cwd].map((p) => named(String(p ?? '').match(/^[a-z]:[\\/]+users[\\/]+([^\\/]+)/i)?.[1])).find(Boolean);
  const known = named(user.osUser) || fromPath;
  // Chat, Cowork and Code on the web run on a temporary online (Linux) computer, which has no Windows username.
  const online = !known && user.platform === 'linux';
  const account = user.email || 'Unknown account';
  const team = String(teamRow.team ?? '').trim();
  // Some accounts belong to one person: "Asha Rao" for asha.rao@... is not a team.
  const letters = (v) => String(v ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const ownAccount = !!team && letters(team) === letters(String(user.email ?? '').split('@')[0]);
  const teamName = team && !ownAccount && !/\bteam$/i.test(team) ? `${team} team` : team;
  const lead = known || (teamName ? `${teamName} (${user.email})` : user.email) || (online ? 'A Claude Chat or Cowork user' : 'An unidentified user');
  const who = known ? `${known} (${account})` : lead;
  const A = blocked
    ? { title: `Blocked: ${amounts}`, subject: `Blocked: ${lead} tried to share ${amounts} with Claude`, text: `tried to share ${names} with Claude. Privacy Sentinel, our data protection tool, blocked it.` }
    : { title: `Not blocked: ${amounts}`, subject: `Not blocked: ${lead} shared ${amounts} with Claude`, text: `shared ${names} with Claude. Privacy Sentinel, our data protection tool, noticed it but did not block it.` };
  const file = src.filePath ? String(src.filePath) : '';
  const isUrl = /^https?:/i.test(file);
  const fileName = isUrl ? file : file.split(/[\\/]/).pop();

  const row = (label, value, opts = {}) => value
    ? `<tr><td width="150" valign="top" style="${FONT}width:150px;padding:10px 12px 10px 0;border-bottom:1px solid #E4E7EC;font-size:13px;line-height:20px;color:#5B6472;">${label}</td>` +
      `<td valign="top" style="${FONT}padding:10px 0;border-bottom:1px solid #E4E7EC;font-size:${opts.strong ? '16px' : '14px'};line-height:${opts.strong ? '22px' : '20px'};color:#1D2433;${opts.strong ? 'font-weight:bold;' : ''}word-break:break-word;">${value}</td></tr>`
    : '';
  const heading = (t) => `<tr><td style="${FONT}padding:26px 32px 8px 32px;font-size:16px;line-height:22px;font-weight:bold;color:#1D2433;">${t}</td></tr>`;
  const callout = (t) => `<tr><td style="padding:14px 32px 0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#F4F6F9" style="${FONT}background-color:#F4F6F9;padding:12px 16px;font-size:14px;line-height:21px;color:#1D2433;">${t}</td></tr></table></td></tr>`;

  const samples = {};
  for (const s of r.samples ?? []) (samples[s.type] ??= []).push(s.masked);
  const cell = `${FONT}padding:10px 12px;border-bottom:1px solid #E4E7EC;font-size:14px;line-height:20px;color:#1D2433;`;
  const head = `${FONT}padding:9px 12px;font-size:13px;line-height:18px;font-weight:bold;color:#3A4354;background-color:#F4F6F9;`;
  const found = !byType.length ? '' : heading('What was found') +
    `<tr><td style="padding:0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">` +
    `<tr><td bgcolor="#F4F6F9" style="${head}">Type</td><td bgcolor="#F4F6F9" align="right" width="60" style="${head}">Count</td><td bgcolor="#F4F6F9" style="${head}">Masked examples</td></tr>` +
    byType.slice(0, 20).map(([k, n]) => `<tr><td valign="top" style="${cell}">${esc(k)}</td><td valign="top" align="right" style="${cell}font-weight:bold;color:${C.main};">${num(n)}</td>` +
      `<td valign="top" style="${cell}font-family:Consolas,Menlo,'Courier New',monospace;font-size:13px;word-break:break-all;">${(samples[k] ?? []).slice(0, 3).map(esc).join('<br>') || '-'}</td></tr>`).join('') +
    `</table></td></tr><tr><td style="${FONT}padding:8px 32px 0 32px;font-size:12px;line-height:18px;color:#5B6472;">${online ? 'Real values are never included in alerts.' : "Real values are never sent. They stay on the employee's computer."}</td></tr>`;

  // Column and rows let the reader check the file without seeing a value.
  const places = !Array.isArray(r.locations) ? [] : r.locations.slice(0, 10);
  const where = !places.length ? '' : heading('Where to look in the file') +
    `<tr><td style="padding:0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">` +
    `<tr><td bgcolor="#F4F6F9" style="${head}">Column</td><td bgcolor="#F4F6F9" style="${head}">Rows</td></tr>` +
    places.map((l) => {
      const rows = (Array.isArray(l.rows) ? l.rows : []).slice(0, 5);
      const more = Number(l.cells) - rows.length;
      return `<tr><td valign="top" style="${cell}"><b>${esc(l.column)}</b>${l.columnName ? ': ' + esc(l.columnName) : ''}${l.table ? ` (sheet ${esc(l.table)})` : ''}<br><span style="font-size:12px;color:#5B6472;">${esc(l.type)}</span></td>` +
        `<td valign="top" style="${cell}">${esc(rows.join(', '))}${more > 0 ? ` and ${l.atLeast ? 'at least ' : ''}${num(more)} more` : ''}</td></tr>`;
    }).join('') +
    `</table></td></tr><tr><td style="${FONT}padding:8px 32px 0 32px;font-size:12px;line-height:18px;color:#5B6472;">The same value can appear in several rows, so these numbers can be higher than the count above.</td></tr>`;

  const notes = [];
  if (online) notes.push('<b>Who was it?</b> The team lead can open this Claude account and check its chats from around this time. Chats sync across devices, so the uploaded file can be traced there.');
  if (r.addressDataset) notes.push(`<b>Looks like a contact list.</b> The data has a column named "${esc(r.addressDataset.column)}" with about ${num(r.addressDataset.rows)} rows.`);
  if (r.fileScan?.truncated) notes.push('<b>Large file.</b> Only the first part was checked, so the real count may be higher.');
  const st = r.sessionTotals;
  if (st && st.events > 1) notes.push(`<b>Repeated in the same chat.</b> ${num(st.events)} alerts so far, ${num(st.total)} items in total.`);
  const late = Date.now() - new Date(r.timestamp).getTime();
  if (late > 15 * 60 * 1000) notes.push('<b>Delivered late.</b> The computer could not reach the alert service when this happened.');

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>Privacy Sentinel alert</title></head>` +
    `<body bgcolor="#EEF1F5" style="margin:0;padding:0;background-color:#EEF1F5;">` +
    `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#EEF1F5;">${esc(who)}, ${esc(when(r.timestamp))}. ${esc(how)}.</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EEF1F5" style="background-color:#EEF1F5;"><tr><td align="center" style="padding:24px 10px;">` +
    `<!--[if mso]><table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFF" style="max-width:640px;background-color:#FFFFFF;">` +
    `<tr><td bgcolor="${C.main}" style="background-color:${C.main};padding:22px 32px 24px 32px;">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="${FONT}font-size:13px;line-height:18px;color:#FFFFFF;">Privacy Sentinel${r.org ? ' &middot; ' + esc(String(r.org).replace(/^IITB ACR\b/, 'IITB DRF')) : ''}</td>` +
      `<td align="right"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#FFFFFF" style="${FONT}background-color:#FFFFFF;padding:4px 10px;font-size:12px;line-height:16px;font-weight:bold;color:${C.main};white-space:nowrap;">${C.label} SEVERITY</td></tr></table></td></tr></table>` +
      `<div style="${FONT}padding-top:14px;font-size:23px;line-height:30px;font-weight:bold;color:#FFFFFF;">${esc(A.title)}</div></td></tr>` +
    `<tr><td bgcolor="${C.soft}" style="${FONT}background-color:${C.soft};padding:14px 32px;font-size:14px;line-height:21px;color:#1D2433;"><b>${esc(lead)}</b> ${A.text} The details are below.</td></tr>` +
    `<tr><td style="padding:14px 32px 0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">` +
      (known ? row('Windows user', esc(known) + (!named(user.osUser) ? ' (from the file path)' : ''), { strong: true })
        : row('Windows user', `<i>${online ? 'Not visible in Claude Chat, Cowork or Code on the web' : 'Name not found'}</i>`)) +
      row(ownAccount ? 'Account holder' : 'Team', esc(team), { strong: true }) +
      row('Claude account', esc(account), { strong: true }) +
      row('Date and time', esc(when(r.timestamp)), { strong: true }) +
      row(isUrl ? 'Web page' : 'File', fileName ? esc(fileName) : '', { strong: true }) +
      row('How it was shared', esc(how)) +
      row('Computer', online ? '' : esc(user.hostname)) +
      row('Project folder', esc(r.session?.projectName)) +
      row('Full location', !isUrl && file && file !== fileName ? esc(file) : '') +
    `</table></td></tr>` +
    found + where + notes.map(callout).join('') +
    `<tr><td style="${FONT}padding:26px 32px 24px 32px;font-size:12px;line-height:18px;color:#5B6472;">Event ID ${esc(r.eventId)}<br>Plugin version ${esc(r.pluginVersion)}</td></tr>` +
    `</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;

  const subject = A.subject.replace(/[\r\n\t]+/g, ' ').slice(0, 200);
  return { subject, html };
}

// Logged and counted in the report, but not emailed: contacts on public web pages, and
// blocked files nobody could look inside.
const types = Object.keys(r.summary?.byType ?? {});
if (r.action === 'allowed-web-research' || (types.length && types.every((k) => /could not be checked/i.test(k)))) return [];

let out;
try {
  out = build();
} catch (e) {
  // A layout problem must never cost an alert: fall back to the bare facts.
  out = {
    subject: 'Privacy Sentinel: personal data may have been shared with Claude',
    html: `<p>Privacy Sentinel, our data protection tool, sent an alert about personal data shared with Claude. The formatted version could not be built, so the raw details are below.</p><pre style="white-space:pre-wrap;">${esc(JSON.stringify({ action: r.action, severity: r.severity, user: r.user, timestamp: r.timestamp, source: r.source, summary: r.summary, eventId: r.eventId })).slice(0, 4000)}</pre>`,
  };
}
return [{ json: out }];
