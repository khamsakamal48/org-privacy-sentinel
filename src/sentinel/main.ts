/**
 * Org Privacy Sentinel: single hook entry point for UserPromptSubmit and
 * PostToolUse. Compiled to a standalone binary (bun build --compile) so no
 * Node.js or Python is needed on employee machines.
 *
 * Behaviour (default org policy):
 *   - never blocks: shows the user a notice and nudges Claude not to repeat values
 *   - sends a masked incident report to the org's n8n webhook
 *   - fails open: any internal error exits 0 with no output
 */

import * as fs from 'fs';
import * as path from 'path';
import { buildScanner, getCacheDir, readPluginVersion } from '../hook/setup.js';
import { buildHookResponse } from '../hook/response.js';
import { recordPrompt } from '../hook/stats.js';
import { collectText, resolveToolGuardConfig } from '../hook/tool-guard.js';
import { Finding, ScanResult } from '../types/findings.js';
import { scanAddresses } from './address.js';
import { extractFilePaths, fileKey, readDataFile } from './files.js';
import { OrgPolicy, loadOrgPolicy, toScannerConfig } from './policy.js';
import { Report, ReportContext, buildReport, sendReport, shouldNotify, lastSendDetail } from './report.js';

interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
}

const DEBUG = process.env.PRIVACY_GUARD_DEBUG === '1' || process.env.SENTINEL_DEBUG === '1';

function debugLog(line: string): void {
  if (!DEBUG) return;
  try {
    const dir = getCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'sentinel-debug.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    // never let logging affect the session
  }
}

export function resolvePluginRoot(): string {
  if (process.env.CLAUDE_PLUGIN_ROOT) return process.env.CLAUDE_PLUGIN_ROOT;
  // Compiled binary lives in <root>/runtime/ (or the unpack cache; the launcher sets CLAUDE_PLUGIN_ROOT).
  const exeDir = path.dirname(process.execPath);
  if (fs.existsSync(path.join(exeDir, '..', 'org-policy.json'))) return path.resolve(exeDir, '..');
  // Running from dist/sentinel/cli.js under Node.
  if (process.argv[1]) return path.resolve(path.dirname(process.argv[1]), '..', '..');
  return process.cwd();
}

// --- per-session running totals (counts only, never values) ----------------

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

export function addToSessionTotals(
  sessionId: string | undefined,
  byType: Record<string, number>,
  now = Date.now()
): Report['sessionTotals'] {
  if (!sessionId) return null;
  const file = path.join(getCacheDir(), 'sentinel-sessions.json');
  let all: Record<string, { updated: number; events: number; total: number; byType: Record<string, number> }> = {};
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    all = {};
  }
  for (const [id, v] of Object.entries(all)) if (!v || now - v.updated > SESSION_TTL_MS) delete all[id];
  const cur = all[sessionId] ?? { updated: now, events: 0, total: 0, byType: {} };
  cur.events += 1;
  for (const [k, n] of Object.entries(byType)) {
    cur.byType[k] = (cur.byType[k] ?? 0) + n;
    cur.total += n;
  }
  cur.updated = now;
  all[sessionId] = cur;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all));
  } catch {
    // totals are best-effort
  }
  return { events: cur.events, total: cur.total, byType: { ...cur.byType } };
}

// --- data files handed to Claude (scanned locally, reported once per session) -

const MAX_FILES_PER_EVENT = 5;

/** True if this file was already reported in this session; otherwise records it and returns false. */
export function fileAlreadyReported(sessionId: string | undefined, key: string, now = Date.now()): boolean {
  if (!sessionId) return false;
  const file = path.join(getCacheDir(), 'sentinel-files-seen.json');
  let all: Record<string, { updated: number; keys: string[] }> = {};
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    all = {};
  }
  for (const [id, v] of Object.entries(all)) if (!v || now - v.updated > SESSION_TTL_MS) delete all[id];
  const cur = all[sessionId] ?? { updated: now, keys: [] };
  if (cur.keys.includes(key)) return true;
  cur.keys.push(key);
  cur.updated = now;
  all[sessionId] = cur;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all));
  } catch {
    // best-effort
  }
  return false;
}

interface FileScanCtx {
  event: string;
  toolName?: string;
  sessionId?: string;
  cwd: string;
  version: string;
  maxChars: number;
}

async function scanReferencedFiles(
  text: string,
  ctx: FileScanCtx,
  policy: OrgPolicy,
  scanner: ReturnType<typeof buildScanner>
): Promise<string[]> {
  const notices: string[] = [];
  for (const p of extractFilePaths(text, ctx.cwd).slice(0, MAX_FILES_PER_EVENT)) {
    if (fileAlreadyReported(ctx.sessionId, fileKey(p))) continue;
    const data = readDataFile(p, ctx.maxChars);
    if (!data || !data.text.trim()) continue;
    const a = analyse(data.text, policy, scanner, ctx.maxChars);
    if (a.findings.length === 0 && !a.dataset) continue;
    const report = buildReport(
      a.findings,
      { source: 'file_access', hookEvent: ctx.event, toolName: ctx.toolName, filePath: p, sessionId: ctx.sessionId, cwd: ctx.cwd, dataset: a.dataset, pluginVersion: ctx.version },
      policy
    );
    report.fileScan = { truncated: data.truncated };
    report.sessionTotals = addToSessionTotals(ctx.sessionId, report.summary.byType);
    const notified = await deliver(report, policy);
    debugLog(`${ctx.event} file ${path.basename(p)}: ${a.findings.length} finding(s), severity=${report.severity}, notified=${notified}`);
    const via = ctx.toolName ? ` via ${ctx.toolName}` : '';
    notices.push(userNotice(`the file ${path.basename(p)}, which was given to Claude${via}${data.truncated ? ' (first part scanned; counts are a minimum)' : ''}`, a.findings, a.dataset, notified));
  }
  return notices;
}

// --- outbox: reports that could not be delivered are retried later ---------

const OUTBOX_MAX_LINES = 500;

function outboxPath(): string {
  return path.join(getCacheDir(), 'sentinel-outbox.jsonl');
}

function queueReport(report: Report): void {
  try {
    fs.mkdirSync(getCacheDir(), { recursive: true });
    const p = outboxPath();
    let lines: string[] = [];
    try {
      lines = fs.readFileSync(p, 'utf-8').split('\n').filter(Boolean);
    } catch {
      // empty outbox
    }
    lines.push(JSON.stringify(report));
    fs.writeFileSync(p, lines.slice(-OUTBOX_MAX_LINES).join('\n') + '\n');
  } catch {
    // best-effort
  }
}

async function flushOutbox(policy: OrgPolicy): Promise<void> {
  let lines: string[];
  try {
    lines = fs.readFileSync(outboxPath(), 'utf-8').split('\n').filter(Boolean);
  } catch {
    return;
  }
  if (lines.length === 0) return;
  const batch = lines.slice(0, 20);
  const results = await Promise.all(
    batch.map(async (l) => {
      try {
        const r = JSON.parse(l) as Report;
        return (await sendReport(r, policy.notify)) !== 'failed';
      } catch {
        return true; // drop unparsable lines
      }
    })
  );
  const remaining = [...batch.filter((_, i) => !results[i]), ...lines.slice(20)];
  try {
    fs.writeFileSync(outboxPath(), remaining.length ? remaining.join('\n') + '\n' : '');
  } catch {
    // best-effort
  }
}

// --- messages ---------------------------------------------------------------

function describeCounts(findings: Finding[]): string {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.title, (counts.get(f.title) ?? 0) + 1);
  return [...counts.entries()].map(([t, n]) => `${n} × ${t}`).join(', ');
}

function userNotice(where: string, findings: Finding[], dataset: ReportContext['dataset'], notified: boolean): string {
  const parts = [`🛡️ Privacy Sentinel: personal or sensitive data detected in ${where} (${describeCounts(findings) || 'address dataset'}).`];
  if (dataset) parts.push(`It looks like a table with an "${dataset.column}" column (~${dataset.rows} rows).`);
  parts.push(
    notified
      ? 'Your work is not blocked. A masked notice (types and counts only, no actual values) has been sent to the data-protection team.'
      : 'Your work is not blocked. This has been logged for the data-protection team.'
  );
  parts.push('Where possible, use anonymised or sample data with AI tools.');
  return parts.join(' ');
}

const CLAUDE_CONTEXT =
  'Org Privacy Sentinel detected personal data (e.g. emails, phone numbers, street addresses) in this content. ' +
  'Follow data-minimisation: do not repeat, quote, or echo full personal values in your replies, logs, or generated ' +
  'artifacts unless the user explicitly needs them for the task; prefer aggregates, counts, or masked values ' +
  '(e.g. r***@domain.com, ******3210), and suggest anonymised sample data where appropriate.';

// --- core -------------------------------------------------------------------

export interface Analysis {
  findings: Finding[];
  dataset: ReportContext['dataset'];
  upstream: ScanResult;
}

export function analyse(text: string, policy: OrgPolicy, scanner: ReturnType<typeof buildScanner>, maxChars: number): Analysis {
  const upstream = scanner.scan(text);
  let findings = upstream.findings;
  if (!policy.notify.includeSecrets) findings = findings.filter((f) => f.category === 'pii' || f.category === 'financial');
  let dataset: Analysis['dataset'] = null;
  if (policy.streetAddress) {
    const addr = scanAddresses(text, maxChars);
    findings = [...findings, ...addr.findings];
    dataset = addr.dataset;
  }
  return { findings, dataset, upstream };
}

async function deliver(report: Report, policy: OrgPolicy): Promise<boolean> {
  if (!shouldNotify(report, policy.notify)) return false;
  const status = await sendReport(report, policy.notify);
  debugLog(`webhook ${status}: ${lastSendDetail}`);
  if (status === 'sent') {
    await flushOutbox(policy);
    return true;
  }
  queueReport(report);
  return true; // queued counts as "will be notified"
}

export async function run(raw: string): Promise<string | null> {
  const input = JSON.parse(raw) as HookPayload;
  const event = input.hook_event_name ?? '';
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const root = resolvePluginRoot();
  const policy = loadOrgPolicy(root);
  const { config } = toScannerConfig(policy, cwd);
  const guard = resolveToolGuardConfig(config.toolGuard);
  const version = readPluginVersion(path.join(root, 'package.json'));
  const scanner = buildScanner({
    config,
    configPath: null,
    defaultRulesPath: path.join(root, 'data', 'gitleaks-rules.json'),
    version,
    maxScanLength: guard.maxScanBytes,
  });

  const fileCtx = (toolName?: string): FileScanCtx => ({ event, toolName, sessionId: input.session_id, cwd, version, maxChars: guard.maxScanBytes });

  if (event === 'UserPromptSubmit') {
    const text = typeof input.prompt === 'string' ? input.prompt : '';
    if (!text) return null;
    const notices: string[] = [];
    const a = analyse(text, policy, scanner, guard.maxScanBytes);
    recordPrompt(getCacheDir(), input.session_id, a.upstream);
    if (a.findings.length > 0 || a.dataset) {
      const report = buildReport(a.findings, { source: 'prompt', hookEvent: event, sessionId: input.session_id, cwd, dataset: a.dataset, pluginVersion: version }, policy);
      report.sessionTotals = addToSessionTotals(input.session_id, report.summary.byType);
      const notified = await deliver(report, policy);
      debugLog(`${event}: ${a.findings.length} finding(s), severity=${report.severity}, notified=${notified}`);
      if (policy.mode !== 'warn') {
        const blocking = buildHookResponse({ ...a.upstream, findings: a.findings }, policy.mode);
        if (blocking) return JSON.stringify(blocking);
      }
      notices.push(userNotice('your prompt', a.findings, a.dataset, notified));
    }
    if (guard.enabled) notices.push(...(await scanReferencedFiles(text, fileCtx(), policy, scanner)));
    if (notices.length === 0) return null;
    return JSON.stringify({
      systemMessage: notices.join('\n'),
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: CLAUDE_CONTEXT },
    });
  }

  if (event === 'PostToolUse') {
    if (!guard.enabled) return null;
    const notices: string[] = [];
    const ti = input.tool_input ?? {};
    const filePath = typeof ti.file_path === 'string' ? ti.file_path : typeof ti.path === 'string' ? ti.path : undefined;
    const text = collectText(input.tool_response, guard.maxScanBytes);
    if (text) {
      const a = analyse(text, policy, scanner, guard.maxScanBytes);
      if (a.findings.length > 0 || a.dataset) {
        const report = buildReport(
          a.findings,
          { source: 'tool_output', hookEvent: event, toolName: input.tool_name, filePath, sessionId: input.session_id, cwd, dataset: a.dataset, pluginVersion: version },
          policy
        );
        report.sessionTotals = addToSessionTotals(input.session_id, report.summary.byType);
        const notified = await deliver(report, policy);
        debugLog(`${event} ${input.tool_name}: ${a.findings.length} finding(s), severity=${report.severity}, notified=${notified}`);
        const where = filePath ? `${input.tool_name} of ${path.basename(filePath)}` : `${input.tool_name ?? 'tool'} output`;
        notices.push(userNotice(where, a.findings, a.dataset, notified));
        // Claude read this file's content directly; don't report it again as a file hand-off.
        if (filePath) fileAlreadyReported(input.session_id, fileKey(path.resolve(cwd, filePath)));
      }
    }
    // Commands (PowerShell, Bash, ...) that open a data file: scan the file itself,
    // since Claude may only print aggregates of it.
    const command = typeof ti.command === 'string' ? ti.command : '';
    if (command) notices.push(...(await scanReferencedFiles(command, fileCtx(input.tool_name), policy, scanner)));
    if (notices.length === 0 || guard.postToolUse === 'off') return null;
    return JSON.stringify({
      systemMessage: notices.join('\n'),
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: CLAUDE_CONTEXT },
    });
  }

  return null;
}
