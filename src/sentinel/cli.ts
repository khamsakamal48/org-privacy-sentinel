/**
 * Process entry point for the hook binary. Kept separate from main.ts so the
 * logic can be imported by tests without running anything.
 *
 * Fail-open: whatever happens, exit 0. A broken guard must never stop work.
 */
import * as fs from 'fs';
import { run } from './main.js';

(async () => {
  try {
    const out = await run(fs.readFileSync(0, 'utf-8'));
    if (out) process.stdout.write(out + '\n');
  } catch {
    // swallowed by design (enable SENTINEL_DEBUG=1 and see sentinel-debug.log for run-level details)
  }
  process.exitCode = 0;
})();
