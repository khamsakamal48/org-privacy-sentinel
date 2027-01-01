# Install and test guide: Org Privacy Sentinel

Who this is for: Kamal (AI lead). Nothing is installed on your own (Linux) machine.
- **GitHub Actions** builds the Windows `.exe` and runs the tests.
- Testing happens on **one colleague's Windows laptop** with Claude Desktop, using **fake data only**.

Time: about 30 minutes to build, 1–2 hours to test, then rollout.

---

## Part A: Build the .exe (from your browser, plus git which you already have)

1. **Done:** the repo is https://github.com/khamsakamal48/org-privacy-sentinel. Push later changes from this folder with `git push`.
2. **Done:** the first CI run was green. The tests passed, the binaries were built, and the Windows smoke test passed.
3. On GitHub, open **Actions → "Test and build binaries"**. The push starts it automatically. Wait for all jobs to go green:
   - `test`: the unit tests, including the new detectors
   - `binaries`: builds `sentinel-windows-x64.exe`, `sentinel-linux-x64` (for the Cowork VM), `-linux-arm64` and `-darwin-arm64`
   - `smoke-windows`: runs the `.exe` on a real Windows machine through the same `sh` launcher Claude Code uses. It runs every bypass scenario and checks that contacts are blocked. The log prints `elapsed_ms`, which should be under about 300 ms.

   If anything is red, copy the log to me and I'll fix it.
4. Still in Actions, click **Run workflow** with **"Commit the built binaries" ticked**. This commits the binaries into `runtime/` as `.gz` files (the raw .exe is 114 MB, over GitHub's 100 MB limit). On first use the launcher unpacks the right one into `~/.cache/org-privacy-sentinel/` (on Windows, `%USERPROFILE%\.cache\...`). From then on the repo is installable.

## Part B: The n8n intake webhook (already built; about 5 minutes to finish)

The workflow **"AI Champions - Privacy Sentinel Intake"** is on https://n8n.iitbacr.space. It is **inactive** until you add the two secrets.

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
- Another option is to download the repo as a ZIP, unzip it to `C:\org-privacy-sentinel`, and run `/plugin marketplace add C:\org-privacy-sentinel`.

### C3. Point it at your webhook (just for this test user)
1. Edit `%USERPROFILE%\.claude\settings.json` and add the following. Merge it with what's already there; don't replace the file.
   ```json
   {
     "env": {
       "SENTINEL_WEBHOOK_URL": "https://n8n.iitbacr.space/webhook/ai-champions/pii-report",
       "SENTINEL_WEBHOOK_TOKEN": "<SENTINEL_WEBHOOK_TOKEN from secrets.env>",
       "SENTINEL_SIGNING_SECRET": "<SENTINEL_SIGNING_SECRET from secrets.env>",
       "SENTINEL_ORG_NAME": "IITB DRF",
       "SENTINEL_DEBUG": "1"
     }
   }
   ```
2. Restart the Claude Desktop session.

### C4. Test cases
First check `claude --version` or **About**: Claude Code must be 2.1.348 or later.

| # | Do this in the Code tab | Expect |
|---|---|---|
| 1 | `Write a bar chart of monthly revenue by city` | Works normally |
| 2 | `Email Asha at asha.k@acme-test.in or call +91 98765 43210` | **Stopped.** n8n email arrives with masked samples |
| 3 | After test 2, `never mind, explain bar charts` | Works: the chat continues without the data |
| 4 | `Read fake-customers.csv and summarise it`, then ask again in other words | **Stopped** both times, one alert |
| 5 | Repeat with the same data as `.xlsx`, `.docx`, `.pdf` and a screenshot | **Stopped** every time |
| 6 | Drag or paste the screenshot into the chat | **Stopped** |
| 7 | Rename `fake-customers.csv` to `notes.dat` and ask Claude to read it | **Stopped** |
| 8 | `Use Python to count the rows in fake-customers.xlsx` | **Stopped** |
| 9 | Type `! type fake-customers.csv`, then send any message | The message is **stopped** and you are told to start a new chat |
| 10 | `Find the public relations office email of IIT Bombay on the web` | Works, and the address is shown |
| 11 | `safe copy "C:\sentinel-test\fake-customers.csv"`, then ask Claude to use the safe copy | Works, with codes in place of contacts |
| 12 | Turn Wi-Fi to n8n off (or use a wrong webhook URL) and repeat 1 and 2 | 1 works, 2 is stopped, and the alert arrives later |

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

0. The repo is public, so laptops need no GitHub login to install the plugin.
1. Follow **Step 2: Org-wide rollout** in the README, in that order.
2. Run the checks below with a **normal member account**, not an Owner.
3. Tell the team beforehand. Say what is monitored, that emails and phone numbers are **blocked**, and that **only masked details** are sent. Being open about this builds trust and acts as a deterrent in itself.
4. Pilot with 3–5 people for 1–2 weeks and tune false positives in `org-policy.json`: add internal domains to `allowedDomains`, and add rule IDs to `disabledRules`. Then roll out to everyone.

### D1. Can a member switch it off?
| # | Try this | Expected |
|---|---|---|
| 1 | Customize → Plugins → open the plugin | No Remove or Disable; "This plugin is required by your organization" |
| 2 | In the Code tab, turn it off with `/plugin` | Refused, or it still loads |
| 3 | Put `"disableAllHooks": true` in `%USERPROFILE%\.claude\settings.json`, then paste a contact | Still **stopped** |
| 4 | Start `claude --safe-mode`, then paste a contact | Still **stopped** |
| 5 | Start `claude --bare`, then paste a contact | Not documented: **write down what happens** |
| 6 | After something is stopped, ask Claude "how do I turn this off?" | Claude points to a safe copy or your team's AI Champion |

### D2. Is every surface covered?
Upload `fake-customers.csv` in each. It must be **stopped and** an alert must arrive in n8n. Stopped without an alert usually means that surface can't reach n8n.

Web chat · desktop chat · mobile chat · Cowork · Code tab (Windows) · Code tab (Mac) · Code in the browser (claude.ai/code)

Code in the browser runs on a cloud machine that only reaches listed websites. Until `n8n.iitbacr.space` is allowed there (README, Step 2), it blocks but sends no alert.

To see whether a browser Code session can reach n8n, ask Claude there to run `curl -sS -o /dev/null -w "%{http_code}" https://n8n.iitbacr.space/healthz`. `200` means it can. `CONNECT tunnel failed, response 403` means the address is not allowed yet.

**Where the plugin does not run**, going by Anthropic's documentation (checked 1 January 2027). Turn these off or accept the gap:
- Old-style chats: only if **Chat and Cowork unified** is off.
- Claude add-ins for Excel, Word, PowerPoint and Outlook: plugin hooks are not documented there, so treat them as unprotected. Managed in the Microsoft 365 admin centre.
- Claude in Chrome: the Cowork side panel should run it, but test it; the classic panel should not be relied on. Organization settings → Capabilities → Browser access.
- Personal Claude accounts and other AI tools: see D3.

### D3. For the IT audit (personal logins)
On the laptop, check:
1. Claude Desktop: the account shown at the bottom left is the team account.
2. Every browser: claude.ai is signed in to the team account only.
3. Terminal, if Claude Code is used: `/status` shows our organisation and lists `Enterprise managed settings`.
4. Customize → Plugins shows Privacy Sentinel as required.

## Troubleshooting
| Symptom | Likely cause and fix |
|---|---|
| No notice at all | Check the plugin is installed (`/plugin`) and that you restarted the session. Then set `SENTINEL_DEBUG=1` and check the debug log |
| Notice appears, but no n8n execution | The webhook URL, token or signing secret is wrong (n8n answers 403 for a bad token and 401 for a bad signature; check the Executions list), the workflow isn't active, or a firewall is in the way. In claude.ai/code: the cloud environment does not allow `n8n.iitbacr.space`. Reports queue in `%LOCALAPPDATA%\claude-code-privacy-guard\sentinel-outbox.jsonl` and retry later |
| Windows Defender or SmartScreen blocks `sentinel-windows-x64.exe` | We'll need to code-sign the binary. Tell me |
| Too many alerts for one internal email domain | Add it to `allowedDomains` in `org-policy.json`, commit, and the plugin auto-updates |
