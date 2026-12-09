# Install and test guide: Org Privacy Sentinel

Who this is for: Kamal (AI lead). Nothing is installed on your own (Linux) machine.
- **GitHub Actions** builds the Windows `.exe` and runs the tests.
- Testing happens on **one colleague's Windows laptop** with Claude Desktop, using **fake data only**.

Time: about 30 minutes to build, 1–2 hours to test, then rollout.

---

## Part A: Build the .exe (from your browser, plus git which you already have)

1. **Done:** the private repo is https://github.com/khamsakamal48/org-privacy-sentinel. Push later changes from this folder with `git push`.
2. **Done:** the first CI run was green. The tests passed, the binaries were built, and the Windows smoke test passed.
3. On GitHub, open **Actions → "Test and build binaries"**. The push starts it automatically. Wait for all jobs to go green:
   - `test`: the unit tests, including the new detectors
   - `binaries`: builds `sentinel-windows-x64.exe`, `sentinel-linux-x64` (for the Cowork VM), `-linux-arm64` and `-darwin-arm64`
   - `smoke-windows`: runs the `.exe` on a real Windows machine through the same `sh` launcher Claude Code uses. It checks that a warning comes out and that nothing is blocked. The log prints `elapsed_ms`, which should be under about 300 ms.

   If anything is red, copy the log to me and I'll fix it.
4. Still in Actions, click **Run workflow** with **"Commit the built binaries" ticked**. This commits the binaries into `bin/` as `.gz` files (the raw .exe is 114 MB, over GitHub's 100 MB limit). On first use the launcher unpacks the right one into `~/.cache/org-privacy-sentinel/` (on Windows, `%USERPROFILE%\.cache\...`). From then on the repo is installable.

## Part B: The n8n intake webhook (already built; about 5 minutes to finish)

The workflow **"AI Champions - Privacy Sentinel Intake"** (ID `fW80pLT1w0OQPtAB`) is on https://n8n.iitbacr.space. It is **inactive** until you add the two secrets.

**How the handshake works.** Every laptop runs the same plugin and calls the same URL, so the plugin proves each report three ways:
1. HTTPS plus the **`X-Sentinel-Token`** header. n8n checks it before the workflow runs, and a missing or wrong token gets **403**.
2. An **HMAC-SHA256 signature** over `timestamp + "." + body`, sent as `X-Sentinel-Timestamp` and `X-Sentinel-Signature`. If the signature is bad, the report has been altered in transit, or the timestamp is more than 5 minutes off (a replay), the plugin gets **401** and nothing is logged.
3. **Schema checks.** `schema` must be `org-privacy-sentinel/v1`, `severity` must be low, medium or high, and `summary.total` must be a number.

Accepted reports get a **202** reply and are logged to the data table **"AI Champions - PII Alerts"**. **High and medium** reports also send an email from *Kamal Outlook Account* to kamal.hamza@iitbacr.com. Low reports are only logged.

**Steps:**
1. Both secrets are in `~/.config/org-privacy-sentinel/secrets.env` on Kamal's Linux machine (chmod 600). Open it in a text editor. Don't paste it into chat, tickets or AI tools.
2. n8n → **Credentials**:
   - **"AI Champions Sentinel - Webhook Token"** (Header Auth): name `X-Sentinel-Token`, value = `SENTINEL_WEBHOOK_TOKEN`.
   - **"AI Champions Sentinel - Signing Key"** (Crypto): Hmac Secret = `SENTINEL_SIGNING_SECRET`.
3. Open the workflow and **Activate** it.
4. Check the handshake from Kamal's machine. This needs only bash, curl and openssl, and never prints the secrets:
   ```bash
   scripts/send-test-report.sh
   ```
   All five checks should say PASS:
   - valid gets 202, and an email arrives
   - no token gets 403
   - wrong token gets 403
   - bad signature gets 401
   - old timestamp gets 401
5. **Optional hardening:**
   - In the Webhook node, set **Options → IP(s) Whitelist** to your office or VPN egress IPs.
   - Rotate both secrets if a laptop is lost or someone leaves. Generate them with `openssl rand -hex 32`, then update the n8n credentials and the managed settings together.

> **Limits:** the token and signing key sit on every laptop, so a determined insider could forge or suppress reports. The handshake keeps outsiders, tampering and replays out. It does not stop a malicious admin of their own PC.

## Part C: Test on one Windows laptop (fake data only)

**Before you start:**
- Pick a colleague's machine that has Claude Desktop and is signed in to your Team org.
- Copy `tests/fixtures/fake-customers.csv` from the repo to `C:\sentinel-test\`. It holds 25 made-up customers with names, emails, +91 mobiles and street addresses.
- Optionally, open it in Excel and save a copy as `fake-customers.xlsx`.

### C1. (Recommended) Run the Phase 0 probe first
Follow `docs/phase0-spike.md`. It answers the open questions (does the Code tab run hooks, Cowork, `@file` mentions, the bypass check). Uninstall the probe when you're done.

### C2. Install the plugin for that one user
In Claude Desktop, open the **Code** tab and start a session in `C:\sentinel-test`, then type:
```
/plugin marketplace add khamsakamal48/org-privacy-sentinel
/plugin install org-privacy-sentinel@org-ai-guardrails
```
Then **restart the session**.
- The repo is private. If adding the marketplace fails with an authentication error, sign in to GitHub on that machine first (Git Credential Manager comes with Git for Windows).
- Another option is to download the repo as a ZIP, unzip it to `C:\org-privacy-sentinel`, and run `/plugin marketplace add C:\org-privacy-sentinel`.

### C3. Point it at your webhook (just for this test user)
1. Edit `%USERPROFILE%\.claude\settings.json` and add the following. Merge it with what's already there; don't replace the file.
   ```json
   {
     "env": {
       "SENTINEL_WEBHOOK_URL": "https://n8n.iitbacr.space/webhook/ai-champions/pii-report",
       "SENTINEL_WEBHOOK_TOKEN": "<SENTINEL_WEBHOOK_TOKEN from secrets.env>",
       "SENTINEL_SIGNING_SECRET": "<SENTINEL_SIGNING_SECRET from secrets.env>",
       "SENTINEL_ORG_NAME": "IITB ACR",
       "SENTINEL_DEBUG": "1"
     }
   }
   ```
2. Restart the Claude Desktop session.

### C4. Test cases
| # | Do this in the Code tab | Expect on screen | Expect in n8n (Executions) |
|---|---|---|---|
| 1 | `Write a bar chart of monthly revenue by city` | Nothing (clean prompt) | No execution |
| 2 | `Email Asha at asha.k@acme-test.in or call +91 98765 43210 about her order` | 🛡️ Privacy Sentinel notice; Claude still answers | One execution, `severity: "medium"`, samples `a***@acme-test.in` and `********10` |
| 3 | `My address is Flat 4B, Sunshine Apts, MG Road, Bengaluru 560001` | Notice that mentions Street Address | `byType` includes `Street Address`, sample `[street address]` |
| 4 | `I live in Bengaluru, Karnataka` | Nothing (city or state alone is allowed) | No execution |
| 5 | `Read fake-customers.csv and summarise it` | Notice mentioning `fake-customers.csv` and the `address_line1` column | `severity: "high"`, `source.filePath` ends in `fake-customers.csv`, `addressDataset.rows: 25` |
| 6 | `Use Python/pandas to show the first 10 rows of fake-customers.xlsx` | Notice on the Bash output | Execution with `source.tool: "Bash"` |
| 7 | Turn Wi-Fi off, repeat test 2, turn Wi-Fi on, repeat test 3 | Notices both times, and no slowdown while offline | The offline report arrives together with test 3 (outbox retry) |
| 8 | Check timing | Prompts feel no slower | — |

**Privacy check (important):** in n8n, open each execution's input JSON. It must contain **no full email, phone or address**: only masked samples, counts, the file path, and the user and machine names.

**Debug log**, if something doesn't fire: `%LOCALAPPDATA%\claude-code-privacy-guard\sentinel-debug.log`. It holds only counts and severities, never values.

### C5. Cowork (only if Phase 0 check 7 passed)
1. claude.ai → **Organization settings → Plugins**. Add the plugin from the GitHub repo, set it to **Available to install**, and limit it to yourself or a test group if your plan allows.
2. In Cowork, give it `fake-customers.csv` and ask for a summary. You should get the same notice and an n8n execution.

### C6. Clean up the test machine
- `/plugin uninstall org-privacy-sentinel`
- Remove the `env` block from `%USERPROFILE%\.claude\settings.json`
- Delete `C:\sentinel-test`

## Part D: Roll out to the team (after a successful pilot)

0. Make sure every laptop can clone the repo. It is private on a personal account today: either make it public (it holds no secrets) or move it to an org GitHub account. See README → Deploy → Prerequisites.
1. claude.ai → **Organization settings → Claude Code → Managed settings** (Owner role required). Paste `docs/managed-settings.example.json` with the webhook URL, token and signing secret filled in. This force-enables the plugin for everyone, and users can't switch it off.
2. **Organization settings → Plugins**: set the plugin to **Required**, so it also loads in Cowork.
3. Tell the team beforehand. Say what is monitored, that work is **never blocked**, and that **only masked details** are sent. Being open about this builds trust and acts as a deterrent in itself.
4. Pilot with 3–5 people for 1–2 weeks and tune false positives in `org-policy.json`: add internal domains to `allowedDomains`, and add rule IDs to `disabledRules`. Then roll out to everyone.

## Troubleshooting
| Symptom | Likely cause and fix |
|---|---|
| No notice at all | Check the plugin is installed (`/plugin`) and that you restarted the session. Then set `SENTINEL_DEBUG=1` and check the debug log |
| Notice appears, but no n8n execution | The webhook URL, token or signing secret is wrong (n8n answers 403 for a bad token and 401 for a bad signature; check the Executions list), the workflow isn't active, or a firewall is in the way. Reports queue in `%LOCALAPPDATA%\claude-code-privacy-guard\sentinel-outbox.jsonl` and retry later |
| Windows Defender or SmartScreen blocks `sentinel-windows-x64.exe` | We'll need to code-sign the binary. Tell me |
| Too many alerts for one internal email domain | Add it to `allowedDomains` in `org-policy.json`, commit, and the plugin auto-updates |
