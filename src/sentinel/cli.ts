/**
 * Process entry point for the hook binary. Kept separate from main.ts so the
 * logic can be imported by tests without running anything.
 *
 * Fail-closed: if the check itself breaks, exit 2, which blocks the prompt or
 * tool call. Otherwise breaking the checker would be the easiest way past it.
 * (A failed report to n8n is not a broken check: it is queued and retried.)
 */
import * as fs from 'fs';
import { run } from './main.js';

export async function main(): Promise<void> {
  try {
    const out = await run(fs.readFileSync(0, 'utf-8'));
    if (out) fs.writeSync(1, out + '\n');
    process.exit(0);
  } catch {
    fs.writeSync(2, "🛡️ Privacy Sentinel could not check this for personal data, so it was stopped. Try again; if it keeps happening, contact your respective team's AI Champion.\n");
    process.exit(2);
  }
}
