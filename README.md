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
3. Sends a **masked** incident report to the organisation's **n8n webhook**. n8n decides who gets told: the AI lead, the CEO digest, or a review queue.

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

## Layout
| Path | What it is |
|---|---|
| `org-policy.json` | Org policy, shipped in the plugin. Users **cannot** override it; their `.privacy-guard.json` is ignored unless `honorUserAllowlists` is on, and even then it can only add allowlist entries |
| `hooks/hooks.json` | `UserPromptSubmit` and `PostToolUse` (`Read\|Grep\|Bash\|WebFetch\|NotebookRead\|mcp__.*`) → `bin/sentinel` |
| `bin/sentinel` | `sh` launcher that picks `sentinel-<os>-<arch>[.exe]`. These are standalone binaries, so **no Node.js or Python is needed on laptops** |
| `src/sentinel/` | New code: `address.ts`, `policy.ts`, `report.ts` (masking, severity, n8n POST), `main.ts`, `cli.ts` |
| `src/scanner/pii.ts` | Gains the `indianPhone` detector |
| `docs/managed-settings.example.json` | What to paste into Claude.ai → Org settings → Claude Code → Managed settings |
| `docs/phase0-spike.md` | Checks to run on one Windows machine before rollout |
| `spike/` | Throwaway probe plugin for Phase 0 |

## Build
```sh
npm ci
npm test            # jest, including tests/sentinel.test.ts
npm run build       # tsc → dist/ (Node fallback)
npm run build:bin   # bun --compile → bin/sentinel-{windows-x64.exe,linux-x64,linux-arm64,darwin-arm64}
```
Commit the binaries. Plugins install from git, so make sure the files keep their executable bit:
`git update-index --chmod=+x bin/sentinel bin/sentinel-linux-* bin/sentinel-darwin-*`

## Roll out (Claude Team)
1. Push this repo to a **private** GitHub repo in your org.
2. Org settings → Claude Code → Managed settings: paste `docs/managed-settings.example.json` with your values filled in.
3. Org settings → Plugins: upload or add it, and set it to **Required** so Cowork picks it up too.
4. Pilot with 3–5 people, tune `allowedDomains` and `disabledRules` for false positives, then roll out to everyone.

## Limits (say these to leadership plainly)
- It provides visibility and deterrence, not prevention. Alert-only mode is deliberate.
- **Claude Chat (web and desktop) is not covered on the Team plan.** Only the Enterprise plan's server-side *Inference hooks* reach Chat.
- Images and screenshots aren't text-scanned.
- A local administrator could tamper with the plugin.
- Address detection uses heuristics. Expect some misses and some false positives, and tune during the pilot.
