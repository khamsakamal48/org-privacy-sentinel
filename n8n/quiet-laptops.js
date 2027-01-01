// Weekly list of laptops that stopped checking in, and accounts that look wrong.
// Pasted into the n8n Code node "Find Quiet Laptops"; keep the two in step.
// Returns nothing (so no email) when there is nothing to look at.
const DAY = 86400000;
const QUIET_DAYS = 7;
const FORGET_DAYS = 60; // replaced or retired laptops drop off the list
const esc = (v) => String(v ?? '').slice(0, 200).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const norm = (v) => String(v ?? '').trim().toLowerCase();
const niceDay = (d) => new Date(d).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });

// Linux means a Cowork or cloud machine, which only lives for one task.
const laptops = $('Get Check-ins').all().map((i) => i.json).filter((r) => r.machine && r.platform !== 'linux' && !Number.isNaN(Date.parse(r.last_seen)));
const teams = $('Get Teams').all().map((i) => i.json).filter((t) => norm(t.email));
const teamOf = new Map(teams.map((t) => [norm(t.email), t.team]));
const age = (r) => (Date.now() - Date.parse(r.last_seen)) / DAY;
const line = (r) => `<li><b>${esc(r.os_user || 'Unnamed')}</b> on ${esc(r.hostname)}, ${esc(teamOf.get(norm(r.email)) || r.email || 'no account found')}. Last seen ${niceDay(r.last_seen)}.</li>`;

const quiet = laptops.filter((r) => age(r) > QUIET_DAYS && age(r) <= FORGET_DAYS).sort((a, b) => Date.parse(a.last_seen) - Date.parse(b.last_seen));
const recent = laptops.filter((r) => age(r) <= QUIET_DAYS);
// Without the team list every account would look unknown.
const unknown = teams.length ? recent.filter((r) => !teamOf.has(norm(r.email))) : [];
const seen = new Set(laptops.map((r) => norm(r.email)));
const never = teams.filter((t) => !seen.has(norm(t.email)));
if (!quiet.length && !unknown.length && !never.length) return [];

const part = (title, why, items) => (items.length ? `<h3 style="margin:20px 0 4px">${title}</h3><p style="margin:0 0 6px">${why}</p><ul style="margin:0">${items.join('')}</ul>` : '');
const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d1d1f;max-width:640px">
<p>Each laptop with the Claude privacy check reports in when Claude is opened. These did not, or look unusual. This is a list to check, not proof that anyone removed anything: the person may be on leave or not using Claude.</p>
${part(`Quiet for more than ${QUIET_DAYS} days`, 'Open Claude on the laptop and check that Privacy Sentinel is still there.', quiet.map(line))}
${part('Signed in with an account that is not on the team list', 'This may be a personal login.', unknown.map(line))}
${part('Team accounts never seen', 'Claude has not been opened with this account since check-ins began, or the plugin is missing.', never.map((t) => `<li>${esc(t.team || t.email)}</li>`))}
<p style="margin-top:20px">Protected in the last ${QUIET_DAYS} days: ${recent.length} laptop${recent.length === 1 ? '' : 's'}.</p></div>`;
const count = quiet.length + unknown.length + never.length;
return [{ json: { subject: `Claude privacy check: ${count} ${count === 1 ? 'item' : 'items'} to look at`, html } }];
