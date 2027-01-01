import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, test, beforeAll, afterAll } from '@jest/globals';
import { PrivacyScanner } from '../src/scanner/engine';
import { PII_RULES, isValidIndianMobile } from '../src/scanner/pii';
import { lineLooksLikeAddress, scanAddresses, findAddressHeader } from '../src/sentinel/address';
import { DEFAULT_POLICY, applyEnv, loadOrgPolicy, mergePolicy, toScannerConfig } from '../src/sentinel/policy';
import { cloudProxy, accountFromEnv, buildReport, maskForReport, rateSeverity, sendReport, shouldNotify, signatureHeaders } from '../src/sentinel/report';
import * as crypto from 'crypto';
import { run, addToSessionTotals, blockMessage } from '../src/sentinel/main';
import { checkIn } from '../src/sentinel/checkin';
import * as http from 'http';
import { Finding } from '../src/types/findings';

const inPhone = (text: string) => new PrivacyScanner([PII_RULES.indianPhone]).scan(text).findings.map((f) => f.match);

describe('Indian mobile detector', () => {
  test.each([
    ['call 9876543210 now', '9876543210'],
    ['+91 98765 43210', '+91 98765 43210'],
    ['+91-98765-43210', '+91-98765-43210'],
    ['098765 43210', '098765 43210'],
    ['0091 9876543210', '0091 9876543210'],
    ['mobile: 70123-45678.', '70123-45678'],
    ['ph 987 654 3210', '987 654 3210'],
    ['ph 9876 543 210', '9876 543 210'],
  ])('flags %s', (text, expected) => {
    expect(inPhone(text)).toEqual([expected]);
  });

  test.each([
    ['unix ts 1733700000'],
    ['order id 98765432101234'],
    ['Mumbai            8 4363 26822'],
    ['Kolkata           7 176504 700016'],
    ['totals 9 29705 7 30397'],
    ['card 4111111111111111'],
    ['amount 9876543210.50'],
    ['starts with 5: 5876543210'],
    ['all nines 9999999999'],
    ['version v9876543210'],
  ])('ignores %s', (text) => {
    expect(inPhone(text)).toEqual([]);
  });

  test('validator', () => {
    expect(isValidIndianMobile('+919876543210')).toBe(true);
    expect(isValidIndianMobile('12345')).toBe(false);
  });
});

describe('street address detector', () => {
  test.each([
    'Flat 4B, Sunshine Apts, MG Road, Bengaluru 560001',
    'H.No 3-4-56/A, Nallakunta, Hyderabad - 500044',
    'Door No 7, Gandhi Road, PIN: 600017',
    '12 MG Road, Pune',
    '#45, 4th Cross, 2nd Main, Indiranagar, Bengaluru',
    'Plot No. 21, Sector 15, Vashi, Navi Mumbai',
    '221B Baker Street, London',
    '"Flat 9, Lotus Society",Pune,411001',
  ])('flags %s', (line) => {
    expect(lineLooksLikeAddress(line)).toBe(true);
  });

  test.each([
    'Bengaluru, Karnataka, India',
    'Mumbai',
    'Pune 411001',
    'const x = Math.floor(total / 2);',
    'Phase 2 of the project starts next week',
    'We processed 150000 rows in block 3',
    'The road map for Q3 has 4 milestones',
    'import { flat } from "lodash";',
    'flat rate of 150000 per year',
  ])('ignores %s', (line) => {
    expect(lineLooksLikeAddress(line)).toBe(false);
  });

  test('counts each address row of a CSV and spots the address column', () => {
    const csv = [
      'id,name,email,address,city,pincode',
      '1,Asha,asha@acme.in,"Flat 2, Rose Apts, MG Road",Bengaluru,560001',
      '2,Ravi,ravi@acme.in,"12 Park Street",Kolkata,700016',
      '3,Meena,meena@acme.in,"Plot 7, Sector 4",Noida,201301',
    ].join('\n');
    const r = scanAddresses(csv);
    expect(r.findings.length).toBe(3);
    expect(r.dataset).toEqual({ column: 'address', rows: 3 });
  });

  test('handles Read-tool line-number prefixes', () => {
    const out = '     1\tid,name,address_line1,city\n     2\t1,Asha,"Flat 2, Rose Apts, MG Road",Bengaluru';
    const r = scanAddresses(out);
    expect(r.dataset?.column).toBe('address_line1');
    expect(r.findings.length).toBe(1);
  });

  test('prose mentioning "address" is not a dataset', () => {
    expect(findAddressHeader(['Please update the email address field in the form'])).toBeNull();
  });
});

describe('org policy', () => {
  test('defaults block contacts, warn on the rest, notify on', () => {
    expect(DEFAULT_POLICY.block).toEqual({ enabled: true, webBulkAlert: 20 });
    expect(mergePolicy(DEFAULT_POLICY, { block: { enabled: 'no', webBulkAlert: -1 } }).block).toEqual(DEFAULT_POLICY.block);
    expect(DEFAULT_POLICY.mode).toBe('warn');
    expect(DEFAULT_POLICY.toolGuard.preToolUse).toBe('off');
    expect(DEFAULT_POLICY.notify.enabled).toBe(true);
  });

  test('env overrides webhook and severity', () => {
    const p = applyEnv(DEFAULT_POLICY, { SENTINEL_WEBHOOK_URL: 'https://n8n.example.org/webhook/x', SENTINEL_WEBHOOK_TOKEN: 't', SENTINEL_MIN_SEVERITY: 'medium' });
    expect(p.notify.webhookUrl).toBe('https://n8n.example.org/webhook/x');
    expect(p.notify.token).toBe('t');
    expect(p.notify.minSeverity).toBe('medium');
  });

  test('malformed policy fields are ignored', () => {
    const p = mergePolicy(DEFAULT_POLICY, { mode: 'nope', notify: { timeoutMs: -1 }, severity: { highCount: 'x' } });
    expect(p.mode).toBe('warn');
    expect(p.notify.timeoutMs).toBe(4000);
    expect(p.severity.highCount).toBe(20);
  });

  describe('user config cannot weaken policy', () => {
    let dir: string;
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-'));
      fs.writeFileSync(
        path.join(dir, '.privacy-guard.json'),
        JSON.stringify({ enabled: false, mode: 'warn', allowedPatterns: ['.*'], allowedDomains: ['acme.in'], piiProfile: { phone: false } })
      );
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('ignored entirely by default', () => {
      const { config, userConfigPath } = toScannerConfig(DEFAULT_POLICY, dir);
      expect(userConfigPath).toBeNull();
      expect(config.enabled).toBe(true);
      expect(config.allowedDomains).toEqual([]);
      expect(config.piiProfile?.phone).toBe(true);
    });

    test('when honoured, only allowlists are added and allowedPatterns never', () => {
      const { config } = toScannerConfig({ ...DEFAULT_POLICY, honorUserAllowlists: true }, dir);
      expect(config.enabled).toBe(true);
      expect(config.allowedDomains).toEqual(['acme.in']);
      expect(config.allowedPatterns).toEqual([]);
      expect(config.piiProfile?.phone).toBe(true);
    });
  });
});

const f = (ruleId: string, match: string, title = ruleId, category: Finding['category'] = 'pii'): Finding => ({
  ruleId,
  title,
  match,
  category,
  severity: 'medium',
  startIndex: 0,
  endIndex: match.length,
  redactedValue: '',
});

describe('report masking and severity', () => {
  test('masks never leak the value', () => {
    expect(maskForReport(f('email-address', 'rahul.sharma@acme.in'))).toBe('r***@acme.in');
    expect(maskForReport(f('pii-phone-in', '+91 98765 43210'))).toBe('********10');
    expect(maskForReport(f('pii-credit-card', '4111 1111 1111 1111'))).toBe('****1111');
    expect(maskForReport(f('pii-street-address', 'Flat 4B, MG Road'))).toBe('[street address]');
    expect(maskForReport(f('aws-access-key', 'AKIAIOSFODNN7EXAMPLE', 'AWS', 'secret'))).toBe('[secret]');
  });

  test('report payload contains no raw values', () => {
    const raw = ['rahul.sharma@acme.in', '+91 98765 43210', 'Flat 4B, Sunshine Apts, MG Road, Bengaluru 560001'];
    const findings = [f('email-address', raw[0], 'Email Address'), f('pii-phone-in', raw[1], 'Indian Mobile Number'), f('pii-street-address', raw[2], 'Street Address')];
    const report = buildReport(findings, { source: 'prompt', hookEvent: 'UserPromptSubmit', pluginVersion: '0.1.0' }, DEFAULT_POLICY);
    const json = JSON.stringify(report);
    for (const v of raw) expect(json).not.toContain(v);
    expect(json).not.toContain('9876543210');
    expect(json).not.toContain('rahul.sharma');
    expect(report.summary.total).toBe(3);
    expect(report.severity).toBe('medium');
  });

  test('severity ladder', () => {
    const t = DEFAULT_POLICY.severity;
    expect(rateSeverity([f('email-address', 'a@b.co')], 'tool_output', null, t)).toBe('low');
    expect(rateSeverity([f('email-address', 'a@b.co')], 'prompt', null, t)).toBe('medium');
    expect(rateSeverity(Array(3).fill(f('email-address', 'a@b.co')), 'tool_output', null, t)).toBe('medium');
    expect(rateSeverity(Array(20).fill(f('email-address', 'a@b.co')), 'tool_output', null, t)).toBe('high');
    expect(rateSeverity([f('unscannable', '')], 'file_access', null, t)).toBe('medium');
    expect(rateSeverity([], 'tool_output', { column: 'address', rows: 50 }, t)).toBe('high');
  });

  test('min severity gate', () => {
    const report = buildReport([f('email-address', 'a@b.co')], { source: 'tool_output', hookEvent: 'PostToolUse', pluginVersion: 'x' }, DEFAULT_POLICY);
    const notify = { ...DEFAULT_POLICY.notify, webhookUrl: 'https://n8n.example.org/webhook/x' };
    expect(shouldNotify(report, notify)).toBe(true);
    expect(shouldNotify(report, { ...notify, minSeverity: 'medium' })).toBe(false);
    expect(shouldNotify(report, { ...notify, webhookUrl: '' })).toBe(false);
  });

  test('signature is HMAC-SHA256 over "timestamp.body"', () => {
    const h = signatureHeaders('{"a":1}', 'k', 1_700_000_000_000);
    expect(h['X-Sentinel-Timestamp']).toBe('1700000000');
    expect(h['X-Sentinel-Signature']).toBe(crypto.createHmac('sha256', 'k').update('1700000000.{"a":1}').digest('hex'));
    expect(signatureHeaders('{}', '')).toEqual({});
  });

  test('sendReport posts with the token header and never throws', async () => {
    const report = buildReport([f('email-address', 'a@b.co')], { source: 'prompt', hookEvent: 'UserPromptSubmit', pluginVersion: 'x' }, DEFAULT_POLICY);
    const notify = { ...DEFAULT_POLICY.notify, webhookUrl: 'https://n8n.example.org/webhook/x', token: 'secret-token', signingSecret: 'sign-key' };
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, status: 202 } as Response;
    }) as unknown as typeof fetch;
    expect(await sendReport(report, notify, ok)).toBe('sent');
    const sent = calls[0].init.headers as Record<string, string>;
    expect(sent['X-Sentinel-Token']).toBe('secret-token');
    expect(sent['X-Sentinel-Signature']).toBe(
      crypto.createHmac('sha256', 'sign-key').update(`${sent['X-Sentinel-Timestamp']}.${calls[0].init.body}`).digest('hex')
    );
    const boom = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await sendReport(report, notify, boom)).toBe('failed');
  });

  test('default sender (IPv4 lookup) delivers to a real local server, and reports non-2xx as failed', async () => {
    const http = await import('http');
    let got: { headers: Record<string, unknown>; body: string } | null = null;
    let reply = 202;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        got = { headers: req.headers, body };
        res.statusCode = reply;
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const report = buildReport([f('email-address', 'a@b.co')], { source: 'prompt', hookEvent: 'UserPromptSubmit', pluginVersion: 'x' }, DEFAULT_POLICY);
      const notify = { ...DEFAULT_POLICY.notify, webhookUrl: `http://localhost:${port}/hook`, token: 't0k', signingSecret: 'k' };
      expect(await sendReport(report, notify)).toBe('sent');
      expect(got!.headers['x-sentinel-token']).toBe('t0k');
      expect(JSON.parse(got!.body).schema).toBe('org-privacy-sentinel/v1');
      reply = 403;
      expect(await sendReport(report, notify)).toBe('failed');
    } finally {
      server.close();
    }
  });
});

describe('hook entry (end to end, no network)', () => {
  const root = path.resolve(__dirname, '..');
  let cache: string;
  beforeAll(() => {
    cache = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-cache-'));
    process.env.CLAUDE_PLUGIN_ROOT = root;
    process.env.XDG_CACHE_HOME = cache;
    process.env.LOCALAPPDATA = cache;
    delete process.env.SENTINEL_WEBHOOK_URL;
  });
  afterAll(() => fs.rmSync(cache, { recursive: true, force: true }));

  test('prompt with contacts: blocked, and the values are not repeated', async () => {
    const out = await run(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: root, prompt: 'call me on 98765 43210 or mail rahul@acme.in' }));
    const parsed = JSON.parse(out as string);
    expect(parsed.decision).toBe('block');
    expect(parsed.hookSpecificOutput.suppressOriginalPrompt).toBe(true);
    expect(out).not.toMatch(/43210|rahul@/);
  });

  test('street address alone: notice only, never blocks', async () => {
    const out = await run(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: root, prompt: 'send it to Flat 4B, Sunshine Apts, MG Road, Bengaluru 560001' }));
    const parsed = JSON.parse(out as string);
    expect(parsed.decision).toBeUndefined();
    expect(parsed.systemMessage).toMatch(/not blocked/);
  });

  test('clean prompt: silent', async () => {
    const out = await run(JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, prompt: 'build a bar chart of monthly revenue by city' }));
    expect(out).toBeNull();
  });

  test('tool output with an address table: warns', async () => {
    const csv = 'id,name,address,city\n1,Asha,"Flat 2, Rose Apts, MG Road",Bengaluru\n2,Ravi,"12 Park Street",Kolkata';
    const out = await run(
      JSON.stringify({ hook_event_name: 'PostToolUse', cwd: root, tool_name: 'Read', tool_input: { file_path: '/tmp/customers.csv' }, tool_response: { file: { content: csv } } })
    );
    const parsed = JSON.parse(out as string);
    expect(parsed.systemMessage).toMatch(/customers\.csv/);
    expect(parsed.systemMessage).toMatch(/"address" column/);
  });

  test('command that opens a contact file: denied before it runs, every time', async () => {
    const fixture = path.join(root, 'tests', 'fixtures', 'fake-customers.csv');
    const payload = {
      hook_event_name: 'PreToolUse',
      session_id: 'file-session',
      cwd: root,
      tool_name: 'PowerShell',
      tool_input: { command: `$p="${fixture}"\n$r=Import-Csv $p; $r | Measure-Object` },
    };
    for (let i = 0; i < 2; i++) {
      const parsed = JSON.parse((await run(JSON.stringify(payload))) as string);
      expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(parsed.systemMessage).toMatch(/fake-customers\.csv/);
    }
  });

  test('prompt that names a contact file by relative path: blocked', async () => {
    const out = await run(
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'prompt-file', cwd: root, prompt: 'analyse tests/fixtures/fake-customers.csv please' })
    );
    expect(JSON.parse(out as string).decision).toBe('block');
  });

  test('withheld output keeps the shape of the original', async () => {
    const out = await run(
      JSON.stringify({ hook_event_name: 'PostToolUse', cwd: root, tool_name: 'Bash', tool_input: {}, tool_response: { stdout: 'x rahul@acme.in', stderr: 'e', interrupted: false } })
    );
    const u = JSON.parse(out as string).hookSpecificOutput.updatedToolOutput;
    expect(Object.keys(u)).toEqual(['stdout', 'stderr', 'interrupted']);
    expect(u.stdout).toMatch(/^\[Withheld\]/);
    expect(u.interrupted).toBe(false);
  });
});

describe('data file helpers', () => {
  const { extractFilePaths, readDataFile } = require('../src/sentinel/files');
  const root = path.resolve(__dirname, '..');
  test('finds quoted, relative and bare paths; ignores URLs and missing files', () => {
    const found = extractFilePaths('Import-Csv "tests/fixtures/fake-customers.csv"; cat nope.csv; curl https://x.org/a.csv', root) as string[];
    expect(found.map((p) => path.basename(p))).toEqual(['fake-customers.csv']);
  });
  test('reads text files and refuses binary', () => {
    const r = readDataFile(path.join(root, 'tests', 'fixtures', 'fake-customers.csv'), 100000);
    expect(r.text).toMatch(/address_line1/);
    expect(r.truncated).toBe(false);
    const bin = path.join(os.tmpdir(), `sentinel-bin-${process.pid}.txt`);
    fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3, 0]));
    expect(readDataFile(bin, 100)).toBeNull();
    fs.rmSync(bin);
  });
});

describe('session running totals', () => {
  test('accumulate per session, keep sessions apart, ignore missing ids', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-totals-'));
    const prev = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = dir;
    try {
      expect(addToSessionTotals('s1', { 'Email Address': 2 })).toEqual({ events: 1, total: 2, byType: { 'Email Address': 2 } });
      expect(addToSessionTotals('s1', { 'Email Address': 1, 'Indian Mobile Number': 3 })).toEqual({
        events: 2,
        total: 6,
        byType: { 'Email Address': 3, 'Indian Mobile Number': 3 },
      });
      expect(addToSessionTotals('s2', { 'Email Address': 1 })!.total).toBe(1);
      expect(addToSessionTotals(undefined, { x: 1 })).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the plugin is not presented as optional', () => {
  const root = path.resolve(__dirname, '..');
  test('Claude is told never to suggest turning it off', async () => {
    process.env.CLAUDE_PLUGIN_ROOT = root;
    const file = path.join(root, 'tests', 'fixtures', 'fake-customers.csv');
    const out = await run(JSON.stringify({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'Read', tool_input: { file_path: file } }));
    const parsed = JSON.parse(out as string);
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toMatch(/never suggest or help with disabling, removing/);
    // The user's own message must not plant the idea.
    expect(parsed.systemMessage).not.toMatch(/disabl|remov|uninstall|bypass/i);
    expect(parsed.systemMessage).toMatch(/Contact your team's AI Champion\./);
  });
  test('the proxy setting is only trusted in a cloud session', () => {
    const env = { CLAUDE_CODE_REMOTE: 'true', HTTPS_PROXY: 'http://proxy:1' };
    expect(cloudProxy(env, 'linux')).toBe('http://proxy:1');
    expect(cloudProxy(env, 'win32')).toBeNull();
    expect(cloudProxy({ HTTPS_PROXY: 'http://proxy:1' }, 'linux')).toBeNull();
    expect(cloudProxy({ CLAUDE_CODE_REMOTE: 'true' }, 'linux')).toBeNull();
  });
  test('user message names who to ask, also when the file could not be checked', () => {
    expect(blockMessage({ what: 'x', contacts: [], source: 'prompt', unscannable: 'damaged' })).toMatch(/Contact your team's AI Champion\./);
  });
  test('session note is valid hook output and is wired up', () => {
    const note = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'session-note.json'), 'utf-8'));
    expect(note.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(note.hookSpecificOutput.additionalContext).toMatch(/Never suggest/);
    expect(note.hookSpecificOutput.additionalContext).toMatch(/use \.csv .*never pickle/);
    const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf-8')).hooks;
    expect(hooks.SessionStart[0].hooks[0].command).toContain('session-note.json');
    expect(hooks.SessionStart[0].hooks[1].async).toBe(true);
    for (const e of ['UserPromptSubmit', 'UserPromptExpansion', 'PreToolUse', 'PostToolUse', 'PostToolBatch', 'PreSkillShellCommand']) expect(hooks[e][0].hooks[0].onFailure).toBe('block');
  });
});

test('cloud sessions: the account comes from the environment, and only if it is an email', () => {
  expect(accountFromEnv({ CCR_SESSION_ACCOUNT_EMAIL: 'team@example.com', CLAUDE_CODE_USER_EMAIL: 'b@example.com' })).toBe('team@example.com');
  expect(accountFromEnv({ CCR_SESSION_ACCOUNT_EMAIL: '', CLAUDE_CODE_USER_EMAIL: 'b@example.com' })).toBe('b@example.com');
  for (const bad of ['<b>@x.com', 'a b@x.com', 'nobody', `${'a'.repeat(300)}@x.com`]) expect(accountFromEnv({ CCR_SESSION_ACCOUNT_EMAIL: bad })).toBeNull();
  expect(accountFromEnv({})).toBeNull();
});

describe('private settings in the uploaded package', () => {
  test('are used when present and cannot be redirected by the environment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-root-'));
    const env = { SENTINEL_WEBHOOK_URL: 'http://nowhere.invalid', SENTINEL_MIN_SEVERITY: 'medium' };
    expect(loadOrgPolicy(dir, env).notify.webhookUrl).toBe('http://nowhere.invalid');
    fs.writeFileSync(path.join(dir, 'org-private.json'), JSON.stringify({ SENTINEL_WEBHOOK_URL: 'https://n8n.example/x', SENTINEL_WEBHOOK_TOKEN: 't', SENTINEL_SIGNING_SECRET: 's', SENTINEL_CHECKIN_URL: '', OTHER: 'ignored' }));
    const n = loadOrgPolicy(dir, env).notify;
    expect([n.webhookUrl, n.token, n.signingSecret, n.checkInUrl, n.minSeverity]).toEqual(['https://n8n.example/x', 't', 's', '', 'low']);
    fs.writeFileSync(path.join(dir, 'org-private.json'), 'broken');
    expect(loadOrgPolicy(dir, env).block.enabled).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('session check-in', () => {
  let cache: string;
  beforeAll(() => {
    cache = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-checkin-'));
    process.env.XDG_CACHE_HOME = cache;
    process.env.LOCALAPPDATA = cache;
    delete process.env.CLAUDE_CODE_REMOTE;
  });
  afterAll(() => fs.rmSync(cache, { recursive: true, force: true }));

  test('signed, twice a day at most, repeated after an update, never from the cloud', async () => {
    const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    let status = 500;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => { got.push({ headers: req.headers, body }); res.statusCode = status; res.end(); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (server.address() as { port: number }).port;
      const policy = applyEnv(DEFAULT_POLICY, { SENTINEL_CHECKIN_URL: `http://127.0.0.1:${port}/c`, SENTINEL_WEBHOOK_TOKEN: 'tok', SENTINEL_SIGNING_SECRET: 'key' });
      const t = Date.now();
      expect(await checkIn(DEFAULT_POLICY, '1', t)).toBe('skipped'); // no address: off
      expect(await checkIn(policy, '1', t)).toBe('failed'); // not remembered as done
      status = 202;
      expect(await checkIn(policy, '1', t)).toBe('sent');
      expect(await checkIn(policy, '1', t + 3600_000)).toBe('skipped');
      expect(await checkIn(policy, '2', t + 3600_000)).toBe('sent');
      expect(await checkIn(policy, '2', t + 14 * 3600_000)).toBe('sent');
      process.env.CLAUDE_CODE_REMOTE = 'true';
      expect(await checkIn(policy, '3', t)).toBe('skipped');
      expect(got).toHaveLength(4);
      const { headers, body } = got[1];
      expect(headers['x-sentinel-token']).toBe('tok');
      expect(headers['x-sentinel-signature']).toBe(crypto.createHmac('sha256', 'key').update(`${headers['x-sentinel-timestamp']}.${body}`).digest('hex'));
      expect(Object.keys(JSON.parse(body)).sort()).toEqual(['eventId', 'org', 'pluginVersion', 'schema', 'timestamp', 'user']);
    } finally {
      delete process.env.CLAUDE_CODE_REMOTE;
      server.close();
    }
  });
});
