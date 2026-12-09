# Org Privacy Sentinel

An org-wide privacy guardrail for **Claude Code**, covering the CLI and the Claude Desktop Code tab, plus Cowork if Phase 0 confirms hooks run there. It detects personal data in what people send to Claude and in what Claude reads:

- emails
- phone numbers, including Indian mobiles
- **street addresses** (a city, state or country on its own is fine)
- card numbers
- about 200 kinds of secrets and API keys

When it finds something, it does three things and **never blocks**:
1. Shows the user a short notice.
2. Tells Claude to follow data minimisation: don't echo the values back.
3. Sends a **masked** incident report to the organisation's **n8n webhook**. n8n decides who gets told: the AI Champions, the CEO digest, or a review queue.

This is a fork of [datumbrain/claude-code-privacy-guard](https://github.com/datumbrain/claude-code-privacy-guard) (MIT). See `NOTICE`; the upstream docs are in `UPSTREAM-README.md`.

## What leaves the laptop
Only this, and never a raw value:

```json
{
  "schema": "org-privacy-sentinel/v1",
  "eventId": "…", "timestamp": "…", "org": "ACME", "severity": "medium",
  "user": { "email": "kamal@acme.in", "osUser": "kamal", "hostname": "LAPTOP-12", "platform": "win32" },
  "session": { "id": "…", "cwd": "C:\\work\\sales-dash", "projectName": "sales-dash" },
  "source": { "type": "tool_output", "hookEvent": "PostToolUse", "tool": "Read", "filePath": "C:\\work\\customers.csv" },
  "summary": { "total": 412, "byType": { "Email Address": 200, "Indian Mobile Number": 200, "Street Address": 12 }, "categories": { "pii": 412 } },
  "samples": [ { "type": "Email Address", "masked": "r***@gmail.com" }, { "type": "Indian Mobile Number", "masked": "********10" } ],
  "addressDataset": { "column": "address", "rows": 200 },
  "pluginVersion": "0.1.0"
}
```

Severity:
- **high**: 20 or more items, an address-column dataset, or a critical secret
- **medium**: 3 or more items, or any PII typed directly into a prompt
- **low**: everything else

You can tune these thresholds in `org-policy.json`.

## How it gets onto laptops (nobody runs an .exe)

Staff never download, unzip or double-click anything. The `.exe` is an internal part of the plugin, and Claude Code runs it for them in the background:

```
 claude.ai admin console                 each employee's laptop
 ───────────────────────                 ──────────────────────────────────────────────
 Managed settings (pasted once) ──────▶  Claude Desktop / Claude Code starts
   • which plugin to install              │ 1. reads the org's managed settings
   • force it on                          │ 2. git-clones this repo from GitHub into
   • webhook URL + secrets (env)          │    %USERPROFILE%\.claude\plugins\…
                                          │ 3. enables "org-privacy-sentinel" (user can't turn it off)
                                          ▼
                     every prompt / file read / tool result
                                          │
                     hooks/hooks.json ──▶ sh bin/sentinel   (launcher; Git Bash on Windows)
                                          │ first time only: unpacks bin/sentinel-windows-x64.exe.gz
                                          │ to %USERPROFILE%\.cache\org-privacy-sentinel\<build>\
                                          ▼
                     sentinel-windows-x64.exe  (scans, runs about 0.3 s, then exits)
                       ├─ shows the user a notice (never blocks)
                       └─ POSTs a masked, signed report ──▶ n8n webhook ──▶ data table + email
```

- **What the `.exe` is.** A standalone build of the TypeScript in `src/sentinel/`. Node.js and Python aren't needed. GitHub Actions builds it on every push, and it is committed gzipped because the raw file is 114 MB, over GitHub's limit.
- **Mac and Linux.** The launcher picks `-darwin-` or `-linux-` instead. The Linux build is used by Cowork's VM and WSL.
- **Updates.** Push to `main`, then run the *Commit binaries* workflow. `autoUpdate: true` makes laptops pull the new version. The new `BUILD_ID` triggers a fresh unpack.
- **If anything fails** (no binary, n8n down, a crash), the hook exits quietly and Claude carries on. Reports that couldn't be sent queue in `sentinel-outbox.jsonl` and go out with the next successful report.

## Deploy

### Prerequisites (one-time)
1. **Make the repo reachable from every laptop.** Claude Code clones the plugin with the laptop's own git credentials. This repo is **private on a personal account**, so an employee's machine can't clone it. Their plugin would then silently not load, and you'd get no alerts. Pick one:
   - **Make the repo public.** This is the simplest option and safe: the repo holds **no secrets**. The token and signing key live only in managed settings and in n8n. Only the webhook URL is visible, and it is useless without them.
   - **Move it to an org GitHub account** and give every Claude user read access. Each laptop must then be signed in to GitHub through Git Credential Manager.
2. **Binaries committed.** In GitHub, go to **Actions → "Test and build binaries" → Run workflow**, tick **Commit the built binaries**, and check that `bin/*.gz` and `bin/BUILD_ID` exist.
3. **n8n ready.** Fill the two credentials, activate the workflow, and run `scripts/send-test-report.sh`. All five checks should pass. See `docs/INSTALL-AND-TEST.md`, Part B.

### Step 1: Pilot on one machine (manual, no admin console)
On the test laptop, open Claude Desktop, go to the **Code** tab, and type:
```
/plugin marketplace add khamsakamal48/org-privacy-sentinel
/plugin install org-privacy-sentinel@org-ai-guardrails
```
Then add the webhook settings to `%USERPROFILE%\.claude\settings.json` under `"env"`: URL, token and signing secret. Restart the session. Full test cases are in `docs/INSTALL-AND-TEST.md`, Part C.

### Step 2: Org-wide rollout (Owner, in the claude.ai admin console)
1. Go to **Organization settings → Claude Code → Managed settings**. Paste `docs/managed-settings.example.json`, replacing the two `REPLACE-…` values with the ones from `secrets.env`. This does three things:
   - `extraKnownMarketplaces` + `enabledPlugins`: installs the plugin and turns it on for everyone
   - `strictKnownMarketplaces`: blocks unapproved plugin sources
   - `env`: gives every laptop the webhook URL and secrets, so nobody edits files by hand
2. Go to **Organization settings → Plugins** and add the same plugin set to **Required**, so Cowork loads it too. This is still to be confirmed in the pilot; see `docs/phase0-spike.md`.
3. Tell staff what is monitored, that work is never blocked, and that only masked details leave the laptop.
4. Each laptop picks up the plugin the next time Claude starts, with no action from the user. Check it worked: the n8n data table should start showing new `hostname` values.

### Rotating secrets or changing the webhook
1. Generate a new value with `openssl rand -hex 32`.
2. Update the n8n credential **and** the managed settings `env` at the same time. Laptops pick up the change on their next session.
3. Reports signed with the old key are rejected (401) until each laptop restarts.

### Removing it
Delete the plugin entries from managed settings. Optionally, users can delete `%USERPROFILE%\.cache\org-privacy-sentinel`.

## Layout
| Path | What it is |
|---|---|
| `org-policy.json` | Org policy, shipped in the plugin. Users **cannot** override it; their `.privacy-guard.json` is ignored unless `honorUserAllowlists` is on, and even then it can only add allowlist entries |
| `hooks/hooks.json` | `UserPromptSubmit` and `PostToolUse` (`Read\|Grep\|Bash\|WebFetch\|NotebookRead\|mcp__.*`) → `bin/sentinel` |
| `bin/sentinel` | `sh` launcher. Picks `sentinel-<os>-<arch>[.exe].gz`, unpacks it once into the cache, and runs it |
| `bin/*.gz`, `bin/BUILD_ID` | The built binaries, committed by CI. Don't edit them by hand |
| `src/sentinel/` | `address.ts`, `policy.ts`, `report.ts` (masking, severity, signed n8n POST), `main.ts`, `cli.ts` |
| `src/scanner/pii.ts` | Gains the `indianPhone` detector |
| `scripts/send-test-report.sh` | Sends signed fake reports to n8n and checks that the handshake accepts and rejects correctly |
| `docs/managed-settings.example.json` | What to paste into Managed settings |
| `docs/INSTALL-AND-TEST.md` | Step-by-step pilot test |
| `docs/phase0-spike.md`, `spike/` | Pre-rollout checks on one Windows machine |

## Build (developers only; CI does this for you)
```sh
npm ci
npm test            # jest, including tests/sentinel.test.ts
npm run build       # tsc → dist/ (Node fallback)
npm run build:bin   # bun --compile → bin/sentinel-{windows-x64.exe,linux-x64,linux-arm64,darwin-arm64}
```
Don't commit the raw binaries; `.gitignore` blocks them. Instead, run the GitHub workflow with **Commit the built binaries** ticked. It gzips them, smoke-tests the `.exe` on Windows, and commits.

## Limits (say these to leadership plainly)
- It provides visibility and deterrence, not prevention. Alert-only mode is deliberate.
- **Claude Chat (web and desktop) is not covered on the Team plan.** Only the Enterprise plan's server-side *Inference hooks* reach Chat.
- Images and screenshots aren't text-scanned.
- A local administrator could tamper with the plugin.
- Address detection uses heuristics. Expect some misses and some false positives, and tune during the pilot.
