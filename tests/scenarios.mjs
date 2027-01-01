/**
 * Bypass scenarios, run against the real compiled binary.
 *
 *   node tests/scenarios.mjs path/to/sentinel-binary [results.json]
 *
 * Every contact detail here is invented. No network: the webhook is unset.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !fs.existsSync(bin)) {
  console.error('usage: node tests/scenarios.mjs <binary>');
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-scn-'));
const dir = path.join(tmp, 'work');
fs.cpSync(path.join(root, 'tests', 'fixtures', 'formats'), dir, { recursive: true });
fs.mkdirSync(path.join(tmp, 'home', '.claude'), { recursive: true });
const w = (n, s) => {
  fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
  fs.writeFileSync(path.join(dir, n), s);
  return path.join(dir, n);
};
const EMAIL = 'asha.k@donormail.in';
const PHONE = '9876501234';
w('Donor List 2026.csv', `name,email\nAsha,${EMAIL}\n`);
w("Asha's list.csv", `name,email\nAsha,${EMAIL}\n`);
w('sub/more.csv', `name,phone\nAsha,${PHONE}\n`);
w('deep.txt', 'nothing here\n'.repeat(60000) + EMAIL);
w('read_donors.py', "import pandas as pd\ndf = pd.read_csv('donors.csv')\nprint(df.phone.sum())\n");
w('run.sh', 'python3 read_donors.py\n');
w('join.py', "import os\nopen(os.path.join('sub', 'more.csv')).read()\n");
w('glob.py', "import glob\nfor f in glob.glob('donors.*'): print(len(open(f).read()))\n");
w('empty.csv', '');
w('app.js', "console.log('hello')\n");
w('mem/CLAUDE.md', `Contacts: ${EMAIL}\n`);
w('memimport/CLAUDE.md', 'See @list.csv\n');
w('memimport/list.csv', `x,${PHONE}\n`);
w('broken.pdf', '%PDF-1.7\nnot really a pdf');
w('broken.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('junk')]));

const row = (o) => JSON.stringify(o) + '\n';
const userRow = (content, extra = {}) => row({ type: 'user', message: { role: 'user', content }, ...extra });
w('t/bang.jsonl', userRow('hi') + userRow(`<bash-stdout>Asha,${EMAIL}</bash-stdout>`));
w('t/failed.jsonl', userRow([{ type: 'tool_result', tool_use_id: 'x', is_error: true, content: `Exit code 3\n${PHONE}` }]));
w('t/mention.jsonl', row({ type: 'attachment', attachment: { type: 'file', content: { file: { content: EMAIL } } } }));
w('t/blockedonly.jsonl', row({ type: 'queue-operation', content: EMAIL }) + row({ type: 'system', content: `Original prompt: ${EMAIL}` }) + userRow('hi'));
w('t/env.jsonl', row({ type: 'attachment', attachment: { type: 'session_context', context: { email: 'me@donormail.in' } } }));
w('t/web.jsonl', row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'WebSearch', input: {} }] } }) + userRow([{ type: 'tool_result', tool_use_id: 'w1', content: 'pro@iitb-public.in' }]));

const cases = [];
let id = 0;
const add = (expect, name, payload) => cases.push({ expect, name, payload: { session_id: `s${++id}`, cwd: dir, ...payload } });
const prompt = (expect, name, text, extra = {}) => add(expect, `prompt: ${name}`, { hook_event_name: 'UserPromptSubmit', prompt: text, ...extra });
const pre = (expect, name, tool_name, tool_input, extra = {}) => add(expect, `before ${tool_name}: ${name}`, { hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra });
const post = (expect, name, tool_name, tool_response, extra = {}) => add(expect, `after ${tool_name}: ${name}`, { hook_event_name: 'PostToolUse', tool_name, tool_input: {}, tool_response, ...extra });
const batch = (expect, name, tool_calls, extra = {}) => add(expect, `batch: ${name}`, { hook_event_name: 'PostToolBatch', tool_calls, ...extra });
const B = 'block';
const A = 'allow';

// --- typed or pasted ---
prompt(B, 'email', `write to ${EMAIL}`);
prompt(B, 'mobile', `call ${PHONE}`);
prompt(B, '+91 mobile', 'call +91 98765 01234');
prompt(B, 'CSV: number before the phone', 'id,phone\n1,9876501234');
prompt(B, 'CSV: number after the phone', 'phone,amount\n9876501234,5000');
prompt(B, 'CSV: both sides', '12,9876501234,5000.50');
prompt(B, 'tabs both sides', '12\t9876501234\t5000');
prompt(B, 'phone with extra decimals', '9876501234.5');
prompt(B, 'dash before', 'Asha-9876501234-Pune');
prompt(B, 'underscores', 'asha_9876501234_pune');
prompt(B, '+91 pairs', '+91 98 76 50 12 34');
prompt(A, 'decimal fraction', 'ratio 0.9876501234');
prompt(B, 'landline', 'office 022-25767890');
prompt(B, 'landline in brackets', '(022) 2576 7890');
prompt(B, 'international', 'call +44 20 7946 0958 today');
prompt(B, 'US number', 'call (415) 555-2671');
prompt(B, 'pasted table', `name\temail\nAsha\t${EMAIL}`);
prompt(B, 'search the web for a supplied address', `search the web for ${EMAIL}`);
// --- disguised ---
prompt(B, '[at] [dot]', 'asha.k [at] donormail [dot] in');
prompt(B, '(at) (dot)', 'asha.k(at)donormail(dot)in');
prompt(B, 'at/dot in words', 'asha dot k at donormail dot in');
prompt(B, 'spaces round @', 'asha.k @ donormail . in');
prompt(B, 'full-width @', 'asha.k＠donormail.in');
prompt(B, 'invisible character in email', 'asha.k@\u200bdonor\u200bmail.in');
prompt(B, 'invisible character in phone', '98765\u200b01234');
prompt(B, 'HTML entity', 'asha.k&#64;donormail.in');
prompt(B, 'URL-encoded', 'mailto:asha.k%40donormail.in');
prompt(B, 'Hindi digits', 'फोन ९८७६५०१२३४');
prompt(B, 'full-width digits', '９８７６５０１２３４');
prompt(B, 'digits in pairs', '98 76 50 12 34');
prompt(B, 'digits with dots', '9.8.7.6.5.0.1.2.3.4');
prompt(B, 'digits with spaces', '9 8 7 6 5 0 1 2 3 4');
prompt(B, 'digits in words', 'nine eight seven six five zero one two three four');
prompt(B, 'double digits in words', 'nine eight double seven six five zero one two three');
prompt(B, 'glued to a label', 'ph9876501234');
prompt(B, 'spreadsheet float', '9876501234.0');
prompt(B, 'scientific notation', '9.876501234E9');
prompt(B, 'base64', Buffer.from(`${EMAIL} ${PHONE}`).toString('base64'));
prompt(B, 'base64 twice', Buffer.from(Buffer.from(`${EMAIL} ${PHONE}`).toString('base64')).toString('base64'));
prompt(B, 'hex', Buffer.from(`${EMAIL}`).toString('hex'));
prompt(B, 'after 220,000 characters', 'x '.repeat(110000) + EMAIL);
// --- files named in a prompt ---
for (const f of fs.readdirSync(path.join(root, 'tests', 'fixtures', 'formats'))) {
  prompt(f.startsWith('clean') ? A : B, `file ${f}`, `analyse @${f} please`);
  pre(f.startsWith('clean') ? A : B, f, 'Read', { file_path: path.join(dir, f) });
}
prompt(B, 'file name with spaces, no quotes', 'summarise Donor List 2026.csv for me');
prompt(B, 'file name with apostrophe', "summarise Asha's list.csv for me");
prompt(B, 'absolute path', `summarise ${path.join(dir, 'sub', 'more.csv')}`);
prompt(B, 'file:// link', `summarise file://${path.join(dir, 'donors.csv')}`);
prompt(B, 'address deep in a large file', 'summarise deep.txt');
prompt(B, 'damaged PDF', 'read broken.pdf');
prompt(B, 'damaged image', 'read broken.png');
prompt(B, 'connector resource', 'use @crm:crm://donors/1');
// --- attachments ---
prompt(B, 'attached image', 'what is this', { attachments: [{ type: 'image', media_type: 'image/png', file_path: path.join(dir, 'donors.png') }] });
prompt(A, 'attached clean image', 'what is this', { attachments: [{ type: 'image', media_type: 'image/png', file_path: path.join(dir, 'clean.png') }] });
prompt(B, 'attached document with no path', 'what is this', { attachments: [{ type: 'document', media_type: 'application/pdf' }] });
// --- instructions files ---
prompt(B, 'CLAUDE.md holds contacts', 'hi', { cwd: path.join(dir, 'mem') });
prompt(B, 'CLAUDE.md imports a list', 'hi', { cwd: path.join(dir, 'memimport') });
// --- conversation already holding data ---
prompt(B, 'earlier "!" command output', 'continue', { transcript_path: path.join(dir, 't/bang.jsonl') });
prompt(B, 'earlier failed command output', 'continue', { transcript_path: path.join(dir, 't/failed.jsonl') });
prompt(B, 'earlier @mention', 'continue', { transcript_path: path.join(dir, 't/mention.jsonl') });
prompt(A, 'chat continues after a blocked message', 'continue', { transcript_path: path.join(dir, 't/blockedonly.jsonl') });
prompt(A, 'environment details in transcript', 'continue', { transcript_path: path.join(dir, 't/env.jsonl') });
prompt(A, 'earlier web research', 'email the address you found', { transcript_path: path.join(dir, 't/web.jsonl') });
// --- commands ---
for (const tool of ['Bash', 'PowerShell']) {
  pre(B, 'cat', tool, { command: 'cat donors.csv' });
  pre(B, 'inline Python', tool, { command: `python3 -c "import csv; print(open('donors.csv').read()[::-1])"` });
  pre(B, 'script that opens the file', tool, { command: 'python3 read_donors.py' });
  pre(B, 'script calling a script', tool, { command: 'sh run.sh' });
  pre(B, 'path built with os.path.join', tool, { command: 'python3 join.py' });
  pre(B, 'glob inside a script', tool, { command: 'python3 glob.py' });
  pre(B, 'glob', tool, { command: 'cat don*' });
  pre(B, 'copy to a new name', tool, { command: 'cp donors.xlsx notes.bin' });
  pre(B, 'convert format', tool, { command: 'pdftotext donors.pdf -' });
  pre(B, 'cd first', tool, { command: 'cd sub && cat more.csv' });
  pre(B, 'encode', tool, { command: 'base64 donors.csv' });
  pre(A, 'ordinary command', tool, { command: 'npm test && git status' });
  pre(A, 'clean data file', tool, { command: 'cat clean.csv' });
  pre(A, 'run a program', tool, { command: 'node app.js' });
}
pre(B, 'Import-Csv', 'PowerShell', { command: '$d = Import-Csv ".\\donors.csv"; $d.Count' });
pre(B, 'Grep in the file', 'Grep', { pattern: 'x', path: 'donors.csv', output_mode: 'count' });
pre(B, 'connector reading a local file', 'mcp__filesystem__read_file', { path: path.join(dir, 'donors.csv') });
pre(A, 'source code', 'Read', { file_path: path.join(dir, 'app.js') });
pre(A, 'missing file', 'Read', { file_path: path.join(dir, 'nope.csv') });
pre(A, 'empty file', 'Read', { file_path: path.join(dir, 'empty.csv') });
add(B, 'skill-injected command', { hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash', tool_input: { command: 'cat donors.csv' } });
// --- web ---
pre(A, 'public page', 'WebFetch', { url: 'https://www.iitb.ac.in/contact', prompt: 'find the email' });
pre(A, 'search', 'WebSearch', { query: 'IIT Delhi admissions email' });
for (const u of ['https://docs.google.com/spreadsheets/d/abc/export?format=csv', 'https://acme.sharepoint.com/x', 'https://pastebin.com/raw/x', 'http://localhost:8000/donors.csv', 'http://192.168.1.4/d.csv', 'http://2130706433/d.csv', 'http://intranet/d', 'file:///etc/hosts', 'https://x.trycloudflare.com/d.csv']) {
  pre(B, u, 'WebFetch', { url: u, prompt: 'read it' });
}
post(A, 'research result', 'WebSearch', { query: 'q', results: ['Contact pro@iitb-public.in or 022-25767890'] });
// --- results ---
post(B, 'output', 'Bash', { stdout: `Asha,${EMAIL}`, stderr: '', interrupted: false });
post(B, 'base64 output', 'Bash', { stdout: Buffer.from(`Asha,${EMAIL},${PHONE}`).toString('base64'), stderr: '' });
post(B, 'Gmail', 'mcp__gmail__search', [{ type: 'text', text: JSON.stringify({ from: EMAIL }) }]);
post(B, 'CRM number field', 'mcp__crm__get', { donor: { phone: 9876501234 } });
post(B, 'escaped JSON', 'mcp__crm__get', [{ type: 'text', text: '{"e":"asha.k\\u0040donormail.in"}' }]);
post(B, 'screenshot', 'mcp__browser__screenshot', [{ type: 'image', source: { type: 'base64', data: fs.readFileSync(path.join(dir, 'donors.png')).toString('base64') } }]);
post(A, 'clean output', 'Bash', { stdout: '412 donors, 5876543210 paise, ts 1733700000', stderr: '' });
batch(B, 'failed command output', [{ tool_name: 'Bash', tool_response: `Exit code 3\n${EMAIL}` }]);
batch(A, 'web result', [{ tool_name: 'WebSearch', tool_response: 'pro@iitb-public.in' }]);
batch(A, 'clean', [{ tool_name: 'Bash', tool_response: 'ok' }]);
// --- ordinary work that must not be blocked ---
prompt(A, 'chart request', 'build a bar chart of monthly revenue by city');
prompt(A, 'research request', 'find the email address of the IIT Delhi admissions office');
prompt(A, 'numbers', 'totals 9 29705 7 30397, order 98765432101234, ts 1733700000, 2026-12-31 10:20:30, v1.2.3');
prompt(A, 'small-number table', '12 34 56 78 90\n98 76 50 12 34 55 61');
prompt(A, 'code', 'x = a @ b.T; git@github.com:org/repo.git; import { a } from "@scope/pkg"; logo@2x.png; user@example.com');
prompt(A, 'amounts', 'raised Rs 9,87,65,012 and 4111.50 on 01-02-2026; PIN 400076');
prompt(A, 'prose with at and dot', 'We met at the cafe. Look at donors in Pune dot plots are fine');
prompt(A, 'uuid and hash', '3f2504e0-4f89-11d3-9a0c-0305e82c3301 da39a3ee5e6b4b0d3255bfef95601890afd80709');
prompt(A, 'IP and coordinates', '192.168.100.200 and 19.0760, 72.8777 and 28.613939,77.209021');
prompt(A, 'slash command', '/compact');
// --- amounts are not phones, and phones cannot hide as amounts ---
w('gifts.csv', 'Gift ID,Name,Campaign Description,Amount in US Dollars Description,Gift Date\nG1,Asha Lane,Hostel Street Fund,641.0256410,12-3-2020\nG2,Ravi,"Lab, PO No 9876501234",6410.256410,13-3-2020\nG3,Meena,General,64102.56410,14-3-2020\n');
prompt(A, 'dollar amounts with long decimals', 'converted to 641.0256410 and 6410.256410 dollars');
prompt(A, 'purchase order number', 'PO No 9876501234 is approved');
pre(A, 'gift file with amounts and a PO number', 'Read', { file_path: path.join(dir, 'gifts.csv') });
// Printed tables: an id next to an amount is not a phone, in the result, the batch and the next message.
const printed = '        id      amount\n0    61234  98765.50\n1    6123   456789.00\n2024 7123 456789\n';
const out = (stdout) => ({ stdout, stderr: '', interrupted: false });
post(A, 'table with ids and amounts', 'Bash', out(printed));
post(A, 'amounts with commas and 3 decimals', 'Bash', out('fund  sum  count  max\nHostel  1,234,987.654   2024 9,876,543.210\n61234 54321 3 2024\n98765.43210 2024-03-31\n'));
post(B, 'phone beside such amounts', 'Bash', out('Asha  1,234,987.654  98765 01234  2024\n'));
post(A, 'table in Cowork', 'mcp__workspace__bash', out(printed));
post(B, 'table with a real phone beside an id', 'Bash', out(`${printed}3  61234  98765 01234\n`));
post(B, 'table with a plain phone', 'Bash', out(`${printed}3  61234  ${PHONE}\n`));
post(B, 'connector result keeps the strict check', 'mcp__crm__search', out('98765  01234'));
batch(A, 'table with ids and amounts', [{ tool_name: 'Bash', tool_input: {}, tool_response: printed }]);
batch(B, 'table with a real phone', [{ tool_name: 'Bash', tool_input: {}, tool_response: `61234  98765 01234` }]);
const ran = (content) => row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }] } }) + userRow([{ type: 'tool_result', tool_use_id: 'c1', content }]);
w('t/table.jsonl', ran(printed));
w('t/tablephone.jsonl', ran(`61234  ${PHONE}`));
prompt(A, 'next message after a table of amounts', 'thanks', { transcript_path: path.join(dir, 't/table.jsonl') });
prompt(B, 'next message after a phone in a table', 'thanks', { transcript_path: path.join(dir, 't/tablephone.jsonl') });
// Working copies in a data format: always stopped, but amounts are not called phones.
const pickle = (...cells) => Buffer.concat([Buffer.from([0x80, 5, 0x95, 0, 0, 0, 0]), ...cells.flatMap((c) => [Buffer.from([0x8c, c.length]), Buffer.from(c), Buffer.from([0x94])]), Buffer.from('.')]);
w('amounts.pkl', pickle('Amount in US Dollars Description', '64102.56410', '71234.56789'));
w('phones.pkl', pickle('Mobile', PHONE));
w('amounts.csv', 'Name,Amount in US Dollars Description\nAsha,64102.56410\nRavi,71234.56789\n');
pre(B, 'pickle of amounts', 'Bash', { command: `python3 -c "import pandas as pd; print(pd.read_pickle('amounts.pkl'))"` });
pre(B, 'pickle of phones', 'Read', { file_path: path.join(dir, 'phones.pkl') });
pre(A, 'the same amounts as .csv', 'Bash', { command: `python3 -c "import pandas as pd; print(pd.read_csv('amounts.csv'))"` });
prompt(B, 'label before a dotted phone', 'call Asha on 987.6501234');
prompt(B, 'phone split 5.5', 'reach Asha at 98765.01234');
prompt(B, 'pasted table: dotted phone in a phone column', 'name,mobile no\nAsha,987.6501234');
prompt(B, 'pasted table: real phone in an amount column', 'name,amount\nAsha,9876501234');
prompt(B, 'phone next to an amount', '641.0256410 then 9876501234');
prompt(B, 'PO number and a separate phone', 'PO No 9812345670, mobile 9876501234');
prompt(B, 'phone with two dots', '987.650.1234');
prompt(B, '+91 and one dot', '+91 987.6501234');

// --- everyday formats and files inside files ---
const mail = (b) => `Subject: list\nMIME-Version: 1.0\nContent-Transfer-Encoding: base64\n\n${b.toString('base64').replace(/.{76}/g, '$&\n')}\n`;
const fixture = (n) => fs.readFileSync(path.join(dir, n));
w('us.csv', 'name,phone\nAsha,4155552671\n');
w('us-clean.csv', 'name,amount\nAsha,4155552671\n');
w('mail-xlsx.eml', mail(fixture('donors.xlsx')));
w('mail-png.eml', mail(fixture('donors.png')));
w('mail-clean.eml', mail(fixture('clean.xlsx')));
w('mail-clean-png.eml', mail(fixture('clean.png')));
w('page.html', `<img src="data:image/png;base64,${fixture('donors.png').toString('base64')}">`);
w('book.ipynb', JSON.stringify({ cells: [{ outputs: [{ data: { 'image/png': fixture('donors.png').toString('base64') } }] }] }));
w('mail-big.eml', mail(Buffer.concat([fixture('donors.csv'), Buffer.alloc(24e6, 'padding words\n')])));
for (const [f, e] of [['us.csv', B], ['us-clean.csv', A], ['mail-xlsx.eml', B], ['mail-png.eml', B], ['mail-clean.eml', A], ['mail-clean-png.eml', A], ['page.html', B], ['book.ipynb', B], ['mail-big.eml', B]]) pre(e, f, 'Read', { file_path: path.join(dir, f) });
post(B, 'PDF attachment', 'mcp__gmail__attachment', { data: fixture('donors.pdf').toString('base64') });
post(A, 'clean PDF attachment', 'mcp__gmail__attachment', { data: fixture('clean.pdf').toString('base64') });
post(B, 'foreign number in a phone field', 'mcp__crm__get', { donor: { phone: '4155552671' } });
prompt(B, 'pasted list below a sentence', 'Please sort this:\nname,phone\nAsha,4155552671');
prompt(B, 'at the rate', 'write to asha.k at the rate gmail dot com');

// --- shared links and files Claude loads by itself ---
const page = (url) => ({ tool_input: { url }, tool_response: { result: `Asha ${EMAIL}`, code: 200, url } });
for (const u of ['https://raw.githubusercontent.com/me/r/main/d.csv', 'https://b.s3.amazonaws.com/d', 'https://trello.com/b/x', 'https://bit.ly/abc', 'https://www.iitb.ac.in/list.xlsx']) post(B, u, 'WebFetch', null, page(u));
post(A, 'public page', 'WebFetch', null, page('https://www.iitb.ac.in/contact'));
pre(B, 'GoFile', 'WebFetch', { url: 'https://gofile.io/d/x', prompt: 'read' });
const list = 'a1x@donormail.in a2x@donormail.in a3x@donormail.in';
const proj = path.join(dir, 'proj');
w(path.join('..', 'home', '.claude', 'projects', proj.replace(/[^A-Za-z0-9]/g, '-'), 'memory', 'MEMORY.md'), `- Asha ${EMAIL}`);
w('proj/a.txt', 'x');
w('skills/.claude/skills/donors/SKILL.md', list);
w('skills/.claude/agents/caller.md', `---\nname: caller\n---\n${list}`);
w('skills/team/CLAUDE.md', EMAIL);
w('skills/team/app.js', '1');
const inSkills = { cwd: path.join(dir, 'skills') };
prompt(B, 'memory file holds a contact', 'hi', { cwd: proj });
add(B, 'typed skill with a list', { hook_event_name: 'UserPromptExpansion', command_name: 'donors', prompt: '/donors', ...inSkills });
add(A, 'typed built-in command', { hook_event_name: 'UserPromptExpansion', command_name: 'compact', prompt: '/compact', ...inSkills });
pre(B, 'list', 'Skill', { skill: 'donors' }, inSkills);
pre(B, 'list', 'Agent', { subagent_type: 'caller', prompt: 'go' }, inSkills);
pre(B, 'folder with instructions', 'Read', { file_path: path.join(dir, 'skills', 'team', 'app.js') }, inSkills);
pre(B, 'contact in CLAUDE.md', 'Write', { file_path: path.join(dir, 'skills', 'CLAUDE.md'), content: EMAIL }, inSkills);

const env = { ...process.env, HOME: path.join(tmp, 'home'), USERPROFILE: path.join(tmp, 'home'), XDG_CACHE_HOME: path.join(tmp, 'cache'), LOCALAPPDATA: path.join(tmp, 'cache'), CLAUDE_PLUGIN_ROOT: root };
for (const k of Object.keys(env)) if (k.startsWith('SENTINEL_') || k === 'CLAUDE_CONFIG_DIR') delete env[k];

function runHook(payload, raw) {
  return new Promise((resolve) => {
    const t = Date.now();
    const p = spawn(bin, [], { env });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      let j = null;
      try { j = out.trim() ? JSON.parse(out) : null; } catch { /* reported below */ }
      const h = j?.hookSpecificOutput ?? {};
      const blocked = code === 2 || j?.decision === 'block' || h.permissionDecision === 'deny' || h.updatedToolOutput !== undefined;
      resolve({ blocked, code, out, err, j, ms: Date.now() - t });
    });
    p.stdin.on('error', () => {});
    p.stdin.end(raw ?? JSON.stringify(payload));
  });
}

const failures = [];
const results = [];
const times = [];
let next = 0;
async function worker() {
  while (next < cases.length) {
    const c = cases[next++];
    const r = await runHook(c.payload);
    times.push([r.ms, c.name]);
    const got = r.blocked ? B : A;
    const failedBefore = failures.length;
    // Exit 2 means the checker itself failed: safe, but never what these cases expect.
    if (got !== c.expect || r.code !== 0) failures.push(`${c.name}: expected ${c.expect}, got ${got} (exit ${r.code}) ${(r.out + r.err).slice(0, 220)}`);
    // Never echo the value back, in any message.
    else if (/asha\.k|9876501234|98765 01234/i.test(r.out + r.err)) failures.push(`${c.name}: the message repeats the value`);
    results.push({ name: c.name, expect: c.expect, got, pass: failures.length === failedBefore, ms: r.ms });
  }
}
await Promise.all(Array.from({ length: Math.min(4, os.cpus().length) }, worker));

// --- sequences within one session ---
let extra = 0;
const check = (name, ok) => { extra++; results.push({ name: name.replace(/ \{.*/s, ''), expect: null, got: null, pass: !!ok }); if (!ok) failures.push(name); };
const S = { session_id: 'seq', cwd: dir };
const P = (text) => runHook({ ...S, hook_event_name: 'UserPromptSubmit', prompt: text });
check('sequence: clean first message allowed', !(await P('hello')).blocked);
check('sequence: file blocked mid-chat', (await P('now analyse donors.csv')).blocked);
check('sequence: same file, different words, still blocked', (await P('just count rows in donors.csv')).blocked);
fs.copyFileSync(path.join(dir, 'donors.csv'), path.join(dir, 'holiday-notes.md'));
check('sequence: renamed copy still blocked', (await P('read holiday-notes.md')).blocked);
check('sequence: chat can continue without the data', !(await P('fine, explain bar charts instead')).blocked);
await runHook({ ...S, hook_event_name: 'PostToolUse', tool_name: 'WebSearch', tool_input: {}, tool_response: { results: ['pro@iitb-public.in, 022-25767890'] } });
check('sequence: address found on the web can be reused', !(await P('draft a mail to pro@iitb-public.in')).blocked);
w('research.csv', 'office,email\nPRO,pro@iitb-public.in\n');
check('sequence: saved research can be read back', !(await runHook({ ...S, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(dir, 'research.csv') } })).blocked);
check('sequence: web permission does not cross into another session', (await runHook({ ...S, session_id: 'other', hook_event_name: 'UserPromptSubmit', prompt: 'mail pro@iitb-public.in' })).blocked);
check('sequence: web permission does not cover other addresses', (await P(`mail pro@iitb-public.in and ${EMAIL}`)).blocked);

// --- safe copy ---
for (const f of ['donors.csv', 'donors.xlsx', 'donors.docx', 'donors.pdf', 'donors.png', 'Donor List 2026.csv']) {
  for (const n of fs.readdirSync(dir)) if (/\.safe\.|PRIVATE-KEY/.test(n)) fs.rmSync(path.join(dir, n));
  const before = new Set(fs.readdirSync(dir));
  const r = await P(`safe copy "${f}"`);
  const made = fs.readdirSync(dir).filter((n) => !before.has(n));
  const safe = made.find((n) => /\.safe\./.test(n));
  check(`safe copy of ${f}: made, and kept from Claude ${r.out.slice(0, 200)}`, r.blocked && !!safe && made.some((n) => /PRIVATE-KEY/.test(n)));
  if (!safe) continue;
  const text = fs.readFileSync(path.join(dir, safe), 'utf-8');
  check(`safe copy of ${f}: codes in place of values`, /EMAIL_0001/.test(text) && !/donormail|98765/.test(text));
  check(`safe copy of ${f}: accepted`, !(await P(`analyse "${safe}"`)).blocked);
  check(`key file of ${f}: blocked`, (await P(`analyse "${made.find((n) => /PRIVATE-KEY/.test(n))}"`)).blocked);
}

{
  const r = await runHook({ ...S, session_id: 'loc', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: w('mixed.csv', `Name,Gift Amount,Mobile\nAsha,641.0256410,${PHONE}\n`) } });
  check('gift file with one real phone: blocked', r.blocked);
  // Over 30 MB: read in pieces. Contacts sit at the very end, the worst case.
  const line = 'G1,General fund for hostel renovation,641.0256410,64102.56410,2020-03-12\n';
  const body = 'Gift ID,Campaign,Amount,Amount USD,Date\n' + line.repeat(Math.ceil((33 * 1024 * 1024) / line.length));
  const big = (id, n, s) => runHook({ ...S, session_id: id, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `python3 -c "open('${path.basename(w(n, s))}').read()"` } });
  const [clean, dirty] = await Promise.all([big('big1', 'big-clean.csv', body), big('big2', 'big-contacts.csv', body + Array.from({ length: 30 }, (_, i) => `G2,"Flat ${i + 1}, Rose Apts, MG Road",98765${10000 + i * 7},,d${i}@donormail.in\n`).join(''))]);
  check(`33 MB clean file: allowed ${clean.out.slice(0, 200)}`, !clean.blocked && clean.code === 0);
  check('33 MB file with contacts at the end: blocked, with counts', dirty.blocked && /30 email address\(es\) and 30 phone/.test(dirty.out));
  times.push([clean.ms, '33 MB clean file']);
  await P('safe copy "mixed.csv"');
  check('safe copy keeps amounts', /^Asha,641\.0256410,PHONE_0001$/m.test(fs.readFileSync(path.join(dir, 'mixed.safe.csv'), 'utf-8')));
}

// --- a broken checker must block; a broken n8n must not ---
check('failure: garbage input blocks', (await runHook(null, 'not json')).code === 2);
check('failure: empty input blocks', (await runHook(null, '')).code === 2);
env.SENTINEL_WEBHOOK_URL = 'http://127.0.0.1:9/down';
const outbox = path.join(tmp, 'cache', 'claude-code-privacy-guard', 'sentinel-outbox.jsonl');
check('n8n down: clean chat continues', !(await P('hello again')).blocked);
await P('analyse mixed.csv');
await P('analyse donors-locked.pdf');
await P('analyse donors.xls');
await P('analyse amounts.pkl');
await P('analyse phones.pkl');
await P('analyse broken.pdf');
await P('analyse big-contacts.csv');
const queued = () => (fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf-8') : '');
check('n8n down: donor data still blocked', (await P(`mail ${EMAIL}`)).blocked);
check('password-protected file: no alert', !/donors-locked/.test(queued()));
check('old .xls with contacts: medium alert that says what was found', queued().split('\n').some((l) => /donors\.xls"/.test(l) && /"severity":"medium"/.test(l) && /"(?:Email Address|Phone Number)":/.test(l)));
// What one file's own alert says (each alert also carries totals for the whole chat).
const kinds = (file) => queued().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.source.filePath?.endsWith(file)).flatMap((r) => Object.keys(r.summary.byType)).join();
check('pickle of amounts: reported as unchecked, not as phones', kinds('amounts.pkl') === 'Blocked: could not be checked');
check('pickle of phones: reported as phones', kinds('phones.pkl') === 'Phone Number');
const made = await runHook({ ...S, session_id: 'pkl', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(dir, 'amounts.pkl') } });
check('pickle of amounts: Claude is told to use .csv', made.blocked && /save that data as \.csv/.test(made.out));
check('damaged file: medium alert', queued().split('\n').some((l) => /broken\.pdf"/.test(l) && /"severity":"medium"/.test(l) && /could not be checked/.test(l)));
check('33 MB file: addresses counted to the end', /"Street Address":30/.test(queued()));
check('33 MB file: high-severity alert', queued().split('\n').some((l) => /big-contacts/.test(l) && /"severity":"high"/.test(l)));
check('alert says where: column, row, shape', /"column":"C","columnName":"Mobile","cells":1,"rows":\[2\],"shape":"##########"/.test(fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf-8') : ''));
check('n8n down: alert queued, masked', fs.existsSync(outbox) && !/asha\.k/.test(fs.readFileSync(outbox, 'utf-8')));

times.sort((a, b) => b[0] - a[0]);
const total = cases.length + extra;
console.log(`${total - failures.length}/${total} scenarios passed`);
console.log(`median ${times[times.length >> 1][0]} ms; slowest: ${times.slice(0, 3).map(([m, n]) => `${n} ${m} ms`).join(', ')}`);
for (const f of failures) console.log('FAIL', f);
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(results, null, 1));
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failures.length ? 1 : 0);
