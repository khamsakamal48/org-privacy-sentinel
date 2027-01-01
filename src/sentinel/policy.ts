/**
 * Org policy: the single source of truth for how the sentinel behaves.
 *
 * Unlike upstream Privacy Guard, which reads .privacy-guard.json from the
 * user's project or home directory (so anyone could set "enabled": false),
 * policy here comes from:
 *   1. org-policy.json bundled in the plugin (shipped by the org), then
 *   2. SENTINEL_* environment variables, which the org sets through Claude
 *      Code managed settings ("env"), so they override user settings.
 * A user's .privacy-guard.json is consulted ONLY for allowlist additions, and
 * only when the org turns on `honorUserAllowlists`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ConfigLoader } from '../config/loader.js';
import { PiiProfile, PrivacyGuardConfig, PromptGuardMode, Severity, ToolGuardConfig } from '../types/findings.js';

export type ReportSeverity = 'low' | 'medium' | 'high';

export interface NotifyPolicy {
  enabled: boolean;
  webhookUrl: string;
  /** Sent as the value of `headerName` (n8n Header Auth credential). */
  token: string;
  headerName: string;
  /**
   * HMAC-SHA256 key. When set, every report carries X-Sentinel-Timestamp and
   * X-Sentinel-Signature = hex(HMAC(key, timestamp + "." + body)). The key is
   * never transmitted, so a captured request can't be altered or replayed
   * outside the receiver's time window.
   */
  signingSecret: string;
  minSeverity: ReportSeverity;
  timeoutMs: number;
  /** Also report secrets/API keys (gitleaks rules), not only PII. */
  includeSecrets: boolean;
  /** Where session-start check-ins go. Empty = no check-ins. Never the alert webhook: it would email people. */
  checkInUrl: string;
}

export interface BlockPolicy {
  /** Stop emails and phone numbers supplied by a user before Claude sees them. */
  enabled: boolean;
  /** Distinct contacts in one web result that trigger an alert (the result is still allowed). */
  webBulkAlert: number;
}

export interface OrgPolicy {
  block: BlockPolicy;
  mode: PromptGuardMode;
  piiProfile: PiiProfile;
  streetAddress: boolean;
  allowedDomains: string[];
  allowedValues: string[];
  allowedPatterns: string[];
  disabledRules: string[];
  toolGuard: ToolGuardConfig;
  notify: NotifyPolicy;
  /** Item counts at which an event is rated medium / high. */
  severity: { mediumCount: number; highCount: number };
  honorUserAllowlists: boolean;
  /** Org label included in every report (useful when n8n serves several orgs). */
  orgName: string;
}

export const DEFAULT_POLICY: OrgPolicy = {
  block: { enabled: true, webBulkAlert: 20 },
  mode: 'warn',
  piiProfile: { creditCard: true, phone: true, indianPhone: true },
  streetAddress: true,
  allowedDomains: [],
  allowedValues: [],
  allowedPatterns: [],
  disabledRules: [],
  toolGuard: { enabled: true, preToolUse: 'off', postToolUse: 'warn', maxScanBytes: 200_000 },
  notify: {
    enabled: true,
    webhookUrl: '',
    token: '',
    headerName: 'X-Sentinel-Token',
    signingSecret: '',
    minSeverity: 'low',
    timeoutMs: 4000,
    includeSecrets: true,
    checkInUrl: '',
  },
  severity: { mediumCount: 3, highCount: 20 },
  honorUserAllowlists: false,
  orgName: '',
};

const SEVERITIES: ReportSeverity[] = ['low', 'medium', 'high'];
const MODES: PromptGuardMode[] = ['warn', 'block', 'redact'];

const strList = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : undefined;
const posInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;

/** Merge a parsed org-policy.json over the defaults, ignoring malformed fields. */
export function mergePolicy(base: OrgPolicy, raw: unknown): OrgPolicy {
  const out: OrgPolicy = JSON.parse(JSON.stringify(base));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (MODES.includes(r.mode as PromptGuardMode)) out.mode = r.mode as PromptGuardMode;
  if (r.block && typeof r.block === 'object') {
    const b = r.block as Record<string, unknown>;
    if (typeof b.enabled === 'boolean') out.block.enabled = b.enabled;
    const n = posInt(b.webBulkAlert);
    if (n) out.block.webBulkAlert = n;
  }
  if (r.piiProfile && typeof r.piiProfile === 'object') {
    const p = r.piiProfile as Record<string, unknown>;
    for (const k of ['creditCard', 'ssn', 'phone', 'indianPhone'] as const) {
      if (typeof p[k] === 'boolean') out.piiProfile[k] = p[k] as boolean;
    }
  }
  if (typeof r.streetAddress === 'boolean') out.streetAddress = r.streetAddress;
  for (const k of ['allowedDomains', 'allowedValues', 'allowedPatterns', 'disabledRules'] as const) {
    const l = strList(r[k]);
    if (l) out[k] = l;
  }
  if (r.toolGuard && typeof r.toolGuard === 'object') {
    const t = r.toolGuard as Record<string, unknown>;
    if (typeof t.enabled === 'boolean') out.toolGuard.enabled = t.enabled;
    if (t.preToolUse === 'ask' || t.preToolUse === 'deny' || t.preToolUse === 'off') out.toolGuard.preToolUse = t.preToolUse;
    if (t.postToolUse === 'warn' || t.postToolUse === 'off') out.toolGuard.postToolUse = t.postToolUse;
    const max = posInt(t.maxScanBytes);
    if (max) out.toolGuard.maxScanBytes = max;
    const sp = strList(t.sensitivePaths);
    if (sp) out.toolGuard.sensitivePaths = sp;
    const ap = strList(t.allowedPaths);
    if (ap) out.toolGuard.allowedPaths = ap;
  }
  if (r.notify && typeof r.notify === 'object') {
    const n = r.notify as Record<string, unknown>;
    if (typeof n.enabled === 'boolean') out.notify.enabled = n.enabled;
    if (typeof n.webhookUrl === 'string') out.notify.webhookUrl = n.webhookUrl;
    if (typeof n.headerName === 'string' && n.headerName) out.notify.headerName = n.headerName;
    if (SEVERITIES.includes(n.minSeverity as ReportSeverity)) out.notify.minSeverity = n.minSeverity as ReportSeverity;
    const t = posInt(n.timeoutMs);
    if (t) out.notify.timeoutMs = Math.min(t, 5000);
    if (typeof n.includeSecrets === 'boolean') out.notify.includeSecrets = n.includeSecrets;
    if (typeof n.checkInUrl === 'string') out.notify.checkInUrl = n.checkInUrl;
  }
  if (r.severity && typeof r.severity === 'object') {
    const s = r.severity as Record<string, unknown>;
    const m = posInt(s.mediumCount);
    const h = posInt(s.highCount);
    if (m) out.severity.mediumCount = m;
    if (h) out.severity.highCount = h;
  }
  if (typeof r.honorUserAllowlists === 'boolean') out.honorUserAllowlists = r.honorUserAllowlists;
  if (typeof r.orgName === 'string') out.orgName = r.orgName;
  return out;
}

/** Apply SENTINEL_* environment overrides (set via managed settings "env"). */
export function applyEnv(policy: OrgPolicy, env: NodeJS.ProcessEnv): OrgPolicy {
  const out: OrgPolicy = JSON.parse(JSON.stringify(policy));
  if (env.SENTINEL_WEBHOOK_URL) out.notify.webhookUrl = env.SENTINEL_WEBHOOK_URL;
  if (env.SENTINEL_WEBHOOK_TOKEN) out.notify.token = env.SENTINEL_WEBHOOK_TOKEN;
  if (env.SENTINEL_SIGNING_SECRET) out.notify.signingSecret = env.SENTINEL_SIGNING_SECRET;
  if (env.SENTINEL_MIN_SEVERITY && SEVERITIES.includes(env.SENTINEL_MIN_SEVERITY as ReportSeverity)) {
    out.notify.minSeverity = env.SENTINEL_MIN_SEVERITY as ReportSeverity;
  }
  if (env.SENTINEL_CHECKIN_URL) out.notify.checkInUrl = env.SENTINEL_CHECKIN_URL;
  if (env.SENTINEL_ORG_NAME) out.orgName = env.SENTINEL_ORG_NAME;
  return out;
}

export function loadOrgPolicy(pluginRoot: string, env: NodeJS.ProcessEnv = process.env): OrgPolicy {
  let policy = DEFAULT_POLICY;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'org-policy.json'), 'utf-8'));
    policy = mergePolicy(DEFAULT_POLICY, raw);
  } catch {
    // Missing or malformed org-policy.json: secure defaults still apply.
  }
  return applyEnv(policy, readPrivateSettings(pluginRoot) ?? env);
}

/** In the package uploaded to claude.ai only (scripts/package-org.sh); never in the public repo. */
export const PRIVATE_FILE = 'org-private.json';
const PRIVATE_KEYS = ['SENTINEL_WEBHOOK_URL', 'SENTINEL_WEBHOOK_TOKEN', 'SENTINEL_SIGNING_SECRET', 'SENTINEL_CHECKIN_URL', 'SENTINEL_ORG_NAME'];

/**
 * Cowork and web chats never receive managed settings, so the uploaded package
 * carries the alert address itself. The environment is then ignored, because a
 * user could set it to send alerts nowhere.
 */
function readPrivateSettings(pluginRoot: string): Record<string, string> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, PRIVATE_FILE), 'utf-8')) as Record<string, unknown>;
    return Object.fromEntries(PRIVATE_KEYS.filter((k) => typeof raw[k] === 'string' && raw[k]).map((k) => [k, raw[k] as string]));
  } catch {
    return null; // the normal case outside the uploaded package
  }
}

/**
 * Build the upstream PrivacyGuardConfig the scanner expects. User config can
 * only ever ADD allowlist entries, and only if the org allows it.
 */
export function toScannerConfig(policy: OrgPolicy, cwd: string): { config: PrivacyGuardConfig; userConfigPath: string | null } {
  const config: PrivacyGuardConfig = {
    enabled: true,
    mode: policy.mode,
    allowedDomains: [...policy.allowedDomains],
    allowedValues: [...policy.allowedValues],
    allowedPatterns: [...policy.allowedPatterns],
    disabledRules: [...policy.disabledRules],
    piiProfile: { ...policy.piiProfile },
    toolGuard: { ...policy.toolGuard },
  };
  let userConfigPath: string | null = null;
  if (policy.honorUserAllowlists) {
    userConfigPath = ConfigLoader.findConfig(cwd);
    if (userConfigPath) {
      const user = new ConfigLoader(userConfigPath).getConfig();
      config.allowedDomains.push(...user.allowedDomains);
      config.allowedValues.push(...user.allowedValues);
      config.toolGuard = {
        ...config.toolGuard,
        allowedPaths: [...(config.toolGuard?.allowedPaths ?? []), ...(user.toolGuard?.allowedPaths ?? [])],
      };
      // allowedPatterns deliberately NOT merged: one ".*" would silence everything.
    }
  }
  return { config, userConfigPath };
}

export function severityRank(s: ReportSeverity | Severity): number {
  return s === 'critical' ? 3 : s === 'high' ? 2 : s === 'medium' ? 1 : 0;
}
