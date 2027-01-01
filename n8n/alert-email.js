// Builds the alert email (subject + HTML) from a Privacy Sentinel report.
// Pasted into the n8n Code node "Build Alert Email"; keep the two in step.
// Layout: tables + inline styles + bgcolor, so classic Outlook (Word engine),
// new Outlook, Apple Mail and Gmail all render it. No images, no web fonts.
const r = $input.first().json.body ?? {};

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
  const total = Number(r.summary?.total ?? 0);
  const unchecked = byType.some(([k]) => /could not be checked/i.test(k));
  const items = count(total, 'item', 'items');

  const A = r.action === 'blocked'
    ? {
        tag: 'BLOCKED',
        title: unchecked ? 'Blocked: the content could not be checked' : `Blocked: ${items} of personal data`,
        text: unchecked
          ? 'The plugin could not check this content (for example, a password-protected or damaged file), so it was stopped. The employee was told why.'
          : 'The plugin stopped this and told the employee why.',
        subject: unchecked ? 'Blocked: content could not be checked' : `Blocked: ${items}`,
      }
    : r.action === 'allowed-web-research'
      ? {
          tag: 'ALLOWED',
          title: `Web research returned ${items} of contact data`,
          text: 'Claude found these on a public web page, so they were allowed. You are being told because of the number found. Check that the page is not a donor list placed online.',
          subject: `Allowed web research: ${items}`,
        }
      : {
          tag: 'NOTICE ONLY',
          title: `${count(total, 'item', 'items')} of personal or sensitive data detected`,
          text: 'The employee was shown a notice. Their work was not blocked.',
          subject: `Notice: ${items}`,
        };

  const how = src.type === 'prompt' ? 'Typed or pasted into a message'
    : src.type === 'file_access' ? (src.tool ? `File opened by Claude (${src.tool})` : 'File shared in a message')
    : r.action === 'allowed-web-research' ? `Public web page (${src.tool ?? 'web'})`
    : src.tool ? `Result of ${src.tool}` : 'Already present in the conversation';
  const user = r.user ?? {};
  // The Claude account is shared by a team, so the Windows username names the person.
  // If it is missing, take it from a C:\\Users\\<name> path; otherwise say "Unnamed".
  const named = (v) => (/^(unknown|public|default|all users)?$/i.test(String(v ?? '').trim()) ? '' : String(v).trim());
  const fromPath = [src.filePath, r.session?.cwd].map((p) => named(String(p ?? '').match(/^[a-z]:[\\/]+users[\\/]+([^\\/]+)/i)?.[1])).find(Boolean);
  const person = named(user.osUser) || fromPath || 'Unnamed';
  const account = user.email || 'Unknown account';
  const who = `${person} (${account})`;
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
  const found = unchecked ? '' : heading('What was found') +
    `<tr><td style="padding:0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">` +
    `<tr><td bgcolor="#F4F6F9" style="${head}">Type</td><td bgcolor="#F4F6F9" align="right" width="60" style="${head}">Count</td><td bgcolor="#F4F6F9" style="${head}">Masked examples</td></tr>` +
    byType.slice(0, 20).map(([k, n]) => `<tr><td valign="top" style="${cell}">${esc(k)}</td><td valign="top" align="right" style="${cell}font-weight:bold;color:${C.main};">${num(n)}</td>` +
      `<td valign="top" style="${cell}font-family:Consolas,Menlo,'Courier New',monospace;font-size:13px;word-break:break-all;">${(samples[k] ?? []).slice(0, 3).map(esc).join('<br>') || '-'}</td></tr>`).join('') +
    `</table></td></tr><tr><td style="${FONT}padding:8px 32px 0 32px;font-size:12px;line-height:18px;color:#5B6472;">Real values are never sent. They stay on the employee's computer.</td></tr>`;

  // Column, rows and shape let the reader check the file without seeing a value.
  const places = unchecked || !Array.isArray(r.locations) ? [] : r.locations.slice(0, 10);
  const where = !places.length ? '' : heading('Where to look in the file') +
    `<tr><td style="padding:0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">` +
    `<tr><td bgcolor="#F4F6F9" style="${head}">Column</td><td bgcolor="#F4F6F9" style="${head}">Rows</td><td bgcolor="#F4F6F9" style="${head}">Looks like</td></tr>` +
    places.map((l) => {
      const rows = (Array.isArray(l.rows) ? l.rows : []).slice(0, 5);
      const more = Number(l.cells) - rows.length;
      return `<tr><td valign="top" style="${cell}"><b>${esc(l.column)}</b>${l.columnName ? ': ' + esc(l.columnName) : ''}${l.table ? ` (sheet ${esc(l.table)})` : ''}<br><span style="font-size:12px;color:#5B6472;">${esc(l.type)}</span></td>` +
        `<td valign="top" style="${cell}">${esc(rows.join(', '))}${more > 0 ? ` and ${l.atLeast ? 'at least ' : ''}${num(more)} more` : ''}</td>` +
        `<td valign="top" style="${cell}font-family:Consolas,Menlo,'Courier New',monospace;font-size:13px;">${l.shape ? esc(l.shape) : '-'}</td></tr>`;
    }).join('') +
    `</table></td></tr><tr><td style="${FONT}padding:8px 32px 0 32px;font-size:12px;line-height:18px;color:#5B6472;">Each # is one digit. The same value can appear in several rows, so these numbers can be higher than the count above.</td></tr>`;

  const notes = [];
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
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="${FONT}font-size:13px;line-height:18px;color:#FFFFFF;">Privacy Sentinel${r.org ? ' &middot; ' + esc(r.org) : ''}</td>` +
      `<td align="right"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#FFFFFF" style="${FONT}background-color:#FFFFFF;padding:4px 10px;font-size:12px;line-height:16px;font-weight:bold;color:${C.main};white-space:nowrap;">${C.label} SEVERITY</td></tr></table></td></tr></table>` +
      `<div style="${FONT}padding-top:14px;font-size:23px;line-height:30px;font-weight:bold;color:#FFFFFF;">${esc(A.title)}</div></td></tr>` +
    `<tr><td bgcolor="${C.soft}" style="${FONT}background-color:${C.soft};padding:14px 32px;font-size:14px;line-height:21px;color:#1D2433;"><b style="color:${C.main};">${A.tag}.</b> ${A.text}</td></tr>` +
    `<tr><td style="padding:14px 32px 0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">` +
      row('Windows user', esc(person) + (!named(user.osUser) && fromPath ? ' (from the file path)' : ''), { strong: true }) +
      row('Claude account', esc(account), { strong: true }) +
      row('Date and time', esc(when(r.timestamp)), { strong: true }) +
      row(isUrl ? 'Web page' : 'File', fileName ? esc(fileName) : '', { strong: true }) +
      row('How it was shared', esc(how)) +
      row('Computer', esc(user.hostname)) +
      row('Project folder', esc(r.session?.projectName)) +
      row('Full location', !isUrl && file && file !== fileName ? esc(file) : '') +
    `</table></td></tr>` +
    found + where + notes.map(callout).join('') +
    `<tr><td style="${FONT}padding:26px 32px 24px 32px;font-size:12px;line-height:18px;color:#5B6472;">Event ID ${esc(r.eventId)}<br>Plugin version ${esc(r.pluginVersion)}</td></tr>` +
    `</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;

  const subject = `[AI Champions · ${C.label}] ${A.subject}, ${who}`.replace(/[\r\n\t]+/g, ' ').slice(0, 200);
  return { subject, html };
}

let out;
try {
  out = build();
} catch (e) {
  // A layout problem must never cost an alert: fall back to the bare facts.
  out = {
    subject: '[AI Champions] Privacy Sentinel alert',
    html: `<p>Privacy Sentinel alert. The formatted version could not be built.</p><pre style="white-space:pre-wrap;">${esc(JSON.stringify({ action: r.action, severity: r.severity, user: r.user, timestamp: r.timestamp, source: r.source, summary: r.summary, eventId: r.eventId })).slice(0, 4000)}</pre>`,
  };
}
return [{ json: out }];
