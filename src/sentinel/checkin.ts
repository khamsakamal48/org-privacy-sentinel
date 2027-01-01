/**
 * "This laptop is protected": a small signed message when a session starts, at
 * most twice a day. Without it, a laptop whose plugin was removed looks exactly
 * like one that never handles personal data. Says who and which machine, never
 * anything about the work. Best-effort: it can't delay or block a session.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getCacheDir } from '../hook/setup.js';
import { OrgPolicy } from './policy.js';
import { claudeAccountEmail, postSigned } from './report.js';

const EVERY_MS = 12 * 3600 * 1000;

export async function checkIn(policy: OrgPolicy, pluginVersion: string, now = Date.now()): Promise<'sent' | 'failed' | 'skipped'> {
  const { notify } = policy;
  // Cloud sessions run on throwaway machines: nothing to keep an eye on.
  if (!notify.enabled || !notify.checkInUrl || process.env.CLAUDE_CODE_REMOTE === 'true') return 'skipped';
  const email = claudeAccountEmail();
  const stamp = path.join(getCacheDir(), 'sentinel-checkin.json');
  const key = `${email}|${pluginVersion}`;
  try {
    const last = JSON.parse(fs.readFileSync(stamp, 'utf-8')) as { key?: string; at?: number };
    const age = now - Number(last.at);
    if (last.key === key && age >= 0 && age < EVERY_MS) return 'skipped';
  } catch {
    // first check-in on this machine
  }
  let osUser = 'unknown';
  try {
    osUser = os.userInfo().username;
  } catch {
    // ignore
  }
  const status = await postSigned(
    notify.checkInUrl,
    {
      schema: 'org-privacy-sentinel/checkin-v1',
      eventId: crypto.randomUUID(),
      timestamp: new Date(now).toISOString(),
      org: policy.orgName,
      user: { email, osUser, hostname: os.hostname(), platform: os.platform() },
      pluginVersion,
    },
    notify
  );
  if (status === 'sent') {
    try {
      fs.mkdirSync(path.dirname(stamp), { recursive: true });
      fs.writeFileSync(stamp, JSON.stringify({ key, at: now }));
    } catch {
      // it will simply check in again next time
    }
  }
  return status;
}
