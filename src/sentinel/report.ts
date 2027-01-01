/**
 * Turns scan findings into a privacy-safe incident report and sends it to the
 * org's n8n webhook.
 *
 * Invariant: no raw PII or secret value ever leaves the machine. Reports carry
 * types, counts, heavily masked samples, and where the data came from.
 */

import * as crypto from 'crypto';
import * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import { Finding } from '../types/findings.js';
import type { Location } from './locate.js';
import { NotifyPolicy, OrgPolicy, ReportSeverity, severityRank } from './policy.js';

export type ReportSource = 'prompt' | 'tool_output' | 'file_access';

export interface ReportContext {
  source: ReportSource;
  hookEvent: string;
  toolName?: string;
  /** File path for Read/Grep, never a Bash command (commands can embed PII). */
  filePath?: string;
  sessionId?: string;
  cwd?: string;
  surface?: string;
  dataset?: { column: string; rows: number } | null;
  pluginVersion: string;
}

export interface Report {
  schema: 'org-privacy-sentinel/v1';
  eventId: string;
  timestamp: string;
  org: string;
  severity: ReportSeverity;
  user: { email: string | null; osUser: string; hostname: string; platform: string };
  session: { id: string | null; cwd: string | null; projectName: string | null };
  source: { type: ReportSource; hookEvent: string; tool: string | null; filePath: string | null };
  summary: { total: number; byType: Record<string, number>; categories: Record<string, number> };
  samples: { type: string; masked: string }[];
  addressDataset: { column: string; rows: number } | null;
  /** Files only: columns, row numbers and masked shapes, so an alert can be checked. */
  locations?: Location[];
  /** Running totals for this Claude session on this machine, this event included. */
  sessionTotals?: { events: number; total: number; byType: Record<string, number> } | null;
  /** For file_access reports: the file was larger than the scan cap, so counts are a lower bound. */
  fileScan?: { truncated: boolean };
  /** What the plugin did. Absent on notice-only reports. */
  action?: 'blocked' | 'allowed-web-research';
  pluginVersion: string;
}

const EMAIL_RULES = new Set(['email-address']);
const PHONE_RULES = new Set(['pii-phone', 'pii-phone-in']);

/** Heavy masking for anything that leaves the machine. */
export function maskForReport(f: Pick<Finding, 'ruleId' | 'match' | 'category'>): string {
  const v = f.match.trim();
  if (EMAIL_RULES.has(f.ruleId)) {
    const at = v.lastIndexOf('@');
    if (at > 0) return `${v[0]}***@${v.slice(at + 1)}`;
    return '***';
  }
  if (PHONE_RULES.has(f.ruleId)) {
    const d = v.replace(/\D/g, '');
    return `${'*'.repeat(Math.max(0, Math.min(d.length, 10) - 2))}${d.slice(-2)}`;
  }
  if (f.ruleId === 'pii-credit-card') {
    const d = v.replace(/\D/g, '');
    return `****${d.slice(-4)}`;
  }
  if (f.ruleId === 'pii-street-address') {
    return '[street address]';
  }
  // Secrets and everything else: type only, never characters of the value.
  return `[${f.category}]`;
}

export function rateSeverity(
  findings: Finding[],
  source: ReportSource,
  dataset: ReportContext['dataset'],
  thresholds: OrgPolicy['severity']
): ReportSeverity {
  const n = findings.length;
  if (dataset && dataset.rows >= thresholds.mediumCount) return 'high';
  if (n >= thresholds.highCount) return 'high';
  if (findings.some((f) => f.severity === 'critical')) return 'high';
  if (n >= thresholds.mediumCount) return 'medium';
  // Blocked unseen: Claude might have been able to read it, so someone should look.
  if (findings.some((f) => f.ruleId === 'unscannable')) return 'medium';
  // A person typing someone's details straight into a prompt is deliberate.
  if (source === 'prompt' && n > 0 && findings.some((f) => f.category === 'pii')) return 'medium';
  return 'low';
}

/**
 * Chat and Cowork run on a temporary cloud machine with no ~/.claude.json login.
 * Claude Code's own cloud scripts read the account from these. They are not
 * documented, so their absence must never matter.
 */
export function accountFromEnv(env: NodeJS.ProcessEnv): string | null {
  for (const v of [env.CCR_SESSION_ACCOUNT_EMAIL, env.CLAUDE_CODE_USER_EMAIL]) {
    if (v && v.length <= 254 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(v)) return v;
  }
  return null;
}

/** True on the temporary Linux machines behind Claude Code on the web. */
export function inCloudSession(env: NodeJS.ProcessEnv = process.env, platform: string = os.platform()): boolean {
  return platform === 'linux' && env.CLAUDE_CODE_REMOTE === 'true';
}

/**
 * Cloud sessions reach the internet through a proxy named in the environment.
 * Only trusted there: on a laptop, anyone could set it to swallow the alerts.
 */
export function cloudProxy(env: NodeJS.ProcessEnv = process.env, platform: string = os.platform()): string | null {
  return inCloudSession(env, platform) ? env.HTTPS_PROXY || env.https_proxy || null : null;
}

let cachedEmail: string | null | undefined;
/**
 * The signed-in Claude account email, from ~/.claude.json (oauthAccount).
 * Best-effort: null when not found. Verify the field during the Phase 0 spike.
 */
export function claudeAccountEmail(home = os.homedir()): string | null {
  if (cachedEmail !== undefined) return cachedEmail;
  cachedEmail = null;
  const candidates = [
    process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : null,
    path.join(home, '.claude.json'),
  ].filter((p): p is string => !!p);
  for (const p of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf-8'));
      const email = j?.oauthAccount?.emailAddress;
      if (typeof email === 'string' && email.includes('@')) {
        cachedEmail = email;
        break;
      }
    } catch {
      // try the next candidate
    }
  }
  cachedEmail ??= accountFromEnv(process.env);
  return cachedEmail;
}

export function buildReport(findings: Finding[], ctx: ReportContext, policy: OrgPolicy, now = new Date()): Report {
  const byType: Record<string, number> = {};
  const categories: Record<string, number> = {};
  const samples: Report['samples'] = [];
  const seenTypes = new Map<string, number>();
  for (const f of findings) {
    byType[f.title] = (byType[f.title] ?? 0) + 1;
    categories[f.category] = (categories[f.category] ?? 0) + 1;
    const c = seenTypes.get(f.title) ?? 0;
    if (c < 3) samples.push({ type: f.title, masked: maskForReport(f) });
    seenTypes.set(f.title, c + 1);
  }
  let osUser = 'unknown';
  try {
    // A cloud machine's login (root) is not a person.
    if (!inCloudSession()) osUser = os.userInfo().username;
  } catch {
    // ignore
  }
  return {
    schema: 'org-privacy-sentinel/v1',
    eventId: crypto.randomUUID(),
    timestamp: now.toISOString(),
    org: policy.orgName,
    severity: rateSeverity(findings, ctx.source, ctx.dataset ?? null, policy.severity),
    user: { email: claudeAccountEmail(), osUser, hostname: os.hostname(), platform: os.platform() },
    session: {
      id: ctx.sessionId ?? null,
      cwd: ctx.cwd ?? null,
      projectName: ctx.cwd ? path.basename(ctx.cwd) : null,
    },
    source: {
      type: ctx.source,
      hookEvent: ctx.hookEvent,
      tool: ctx.toolName ?? null,
      filePath: ctx.filePath ?? null,
    },
    summary: { total: findings.length, byType, categories },
    samples,
    addressDataset: ctx.dataset ?? null,
    pluginVersion: ctx.pluginVersion,
  };
}

export function shouldNotify(report: Report, notify: NotifyPolicy): boolean {
  if (!notify.enabled || !notify.webhookUrl) return false;
  if (report.summary.total === 0 && !report.addressDataset) return false;
  return severityRank(report.severity) >= severityRank(notify.minSeverity);
}

/** Signature headers for a body; empty when no signing secret is configured. */
export function signatureHeaders(body: string, secret: string, now = Date.now()): Record<string, string> {
  if (!secret) return {};
  const ts = String(Math.floor(now / 1000));
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return { 'X-Sentinel-Timestamp': ts, 'X-Sentinel-Signature': sig };
}

/** POST the report; never throws, never waits longer than timeoutMs. */
/** Outcome of the most recent sendReport call, for the debug log (no secrets, no payload). */
export let lastSendDetail = '';

type Poster = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<number>;

/**
 * POST using an IPv4-only DNS lookup. Some resolvers stall for several seconds
 * on AAAA queries, and fetch() waits for them, so every report would hit the
 * timeout. Falls back to fetch() when the host has no IPv4 address.
 */
/** Resolve A records only (fast even when the resolver stalls on AAAA); fall back to the OS lookup. */
function lookupIPv4(
  hostname: string,
  options: { all?: boolean } | undefined,
  cb: (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void
): void {
  dns.resolve4(hostname, (err, addrs) => {
    if (err || !addrs || addrs.length === 0) {
      dns.lookup(hostname, { family: 4, all: !!options?.all }, cb as never);
      return;
    }
    if (options?.all) cb(null, addrs.map((address) => ({ address, family: 4 })));
    else cb(null, addrs[0], 4);
  });
}

const postIPv4: Poster = (url, headers, body, timeoutMs) =>
  new Promise<number>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardStop);
      fn();
    };
    const timeoutErr = () => Object.assign(new Error(`timeout after ${timeoutMs}ms`), { name: 'AbortError' });
    // Hard stop: whatever the HTTP client does, this promise always settles.
    const hardStop = setTimeout(() => {
      finish(() => reject(timeoutErr()));
      try { req.destroy(); } catch { /* ignore */ }
    }, timeoutMs);
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: 'POST',
        family: 4,
        lookup: lookupIPv4 as never,
        headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)), 'User-Agent': 'org-privacy-sentinel' },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // The status line is all we need; don't wait for the body.
        finish(() => resolve(status));
        res.resume();
      }
    );
    req.on('error', (err) => finish(() => reject(err)));
    req.end(body);
  });

/** The cloud proxy may re-sign HTTPS with its own certificate authority, which the machine trusts but our bundled list does not. */
function proxyPoster(proxy: string): Poster {
  const ca: string[] = [...tls.rootCertificates];
  for (const p of [process.env.NODE_EXTRA_CA_CERTS, process.env.SSL_CERT_FILE, '/etc/ssl/certs/ca-certificates.crt']) {
    try {
      if (p) ca.push(fs.readFileSync(p, 'utf-8'));
    } catch {
      // not there
    }
  }
  // `proxy` and `tls` are Bun's fetch options; the released program runs on Bun.
  return fetchPoster(((url: string, init: object) => fetch(url, { ...init, proxy, tls: { ca } } as RequestInit)) as typeof fetch);
}

function fetchPoster(fetchImpl: typeof fetch): Poster {
  return async (url, headers, body, timeoutMs) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal });
      return res.status;
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function sendReport(
  report: Report,
  notify: NotifyPolicy,
  fetchImpl?: typeof fetch
): Promise<'sent' | 'failed' | 'skipped'> {
  lastSendDetail = '';
  if (!shouldNotify(report, notify)) { lastSendDetail = 'skipped'; return 'skipped'; }
  return postSigned(notify.webhookUrl, report, notify, fetchImpl);
}

/** Sign and POST a payload. Never throws. */
export async function postSigned(url: string, payload: unknown, notify: NotifyPolicy, fetchImpl?: typeof fetch): Promise<'sent' | 'failed'> {
  // Sign at send time (not report time) so outbox retries get a fresh timestamp.
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...signatureHeaders(body, notify.signingSecret),
  };
  if (notify.token) headers[notify.headerName] = notify.token;
  try {
    let status = 0;
    const proxy = fetchImpl ? null : cloudProxy();
    if (proxy) {
      try {
        status = await proxyPoster(proxy)(url, headers, body, notify.timeoutMs);
      } catch (err) {
        // After a timeout it may have arrived, so sending again could duplicate the alert.
        if ((err as Error).name === 'AbortError') throw err;
      }
    }
    if (fetchImpl) {
      status = await fetchPoster(fetchImpl)(url, headers, body, notify.timeoutMs);
    } else if (status < 200 || status >= 300) {
      try {
        status = await postIPv4(url, headers, body, notify.timeoutMs);
      } catch (err) {
        const code = (err as { code?: string }).code ?? '';
        if (!/ENOTFOUND|EAI_|EADDRNOTAVAIL|ENETUNREACH/.test(code)) throw err;
        status = await fetchPoster(fetch)(url, headers, body, notify.timeoutMs);
      }
    }
    lastSendDetail = `HTTP ${status}`;
    return status >= 200 && status < 300 ? 'sent' : 'failed';
  } catch (err) {
    const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string } };
    lastSendDetail = e?.name === 'AbortError'
      ? `timeout after ${notify.timeoutMs}ms`
      : `network error: ${e?.code ?? e?.cause?.code ?? e?.message ?? String(err)}`.slice(0, 200);
    return 'failed';
  }
}
