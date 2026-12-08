/**
 * Turns scan findings into a privacy-safe incident report and sends it to the
 * org's n8n webhook.
 *
 * Invariant: no raw PII or secret value ever leaves the machine. Reports carry
 * types, counts, heavily masked samples, and where the data came from.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Finding } from '../types/findings.js';
import { NotifyPolicy, OrgPolicy, ReportSeverity, severityRank } from './policy.js';

export type ReportSource = 'prompt' | 'tool_output';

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
  // A person typing someone's details straight into a prompt is deliberate.
  if (source === 'prompt' && n > 0 && findings.some((f) => f.category === 'pii')) return 'medium';
  return 'low';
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
    osUser = os.userInfo().username;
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
export async function sendReport(
  report: Report,
  notify: NotifyPolicy,
  fetchImpl: typeof fetch = fetch
): Promise<'sent' | 'failed' | 'skipped'> {
  if (!shouldNotify(report, notify)) return 'skipped';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), notify.timeoutMs);
  try {
    // Sign at send time (not report time) so outbox retries get a fresh timestamp.
    const body = JSON.stringify(report);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...signatureHeaders(body, notify.signingSecret),
    };
    if (notify.token) headers[notify.headerName] = notify.token;
    const res = await fetchImpl(notify.webhookUrl, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
    return res.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}
