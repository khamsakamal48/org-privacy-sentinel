# Org Privacy Sentinel

An org-wide privacy guardrail for **Claude Code** (CLI and the Claude Desktop Code tab).

| What | Where it came from | Result |
|---|---|---|
| Email addresses, phone numbers | Typed, pasted, attached, in a file, from a command, or from a connector (Gmail, Drive, CRM) | **Blocked** before Claude sees them, and reported |
| Email addresses, phone numbers | Found by Claude with its own web search or page fetch | Allowed. A page with 20 or more also raises an alert |
| Email addresses, phone numbers | On GitHub raw files, cloud storage, Trello, app-hosting sites, short links, or any `.csv`, `.xlsx`, `.json` or similar file on the web | **Withheld** from Claude, and reported. File-sharing sites (Drive, Dropbox, GoFile) are not opened at all |
| Email addresses, phone numbers | In files Claude loads by itself: `CLAUDE.md`, rules, memory, skills, agents | **Blocked**. Skills and agents may cite one or two sample addresses |
| Street addresses, card numbers, secrets | Anywhere | Notice and report only |
| Files that can't be fully checked (damaged, over 200 MB, old `.xls`/`.doc`, `.xlsb`, scans that take too long) | Anywhere | **Blocked**, and reported as medium or higher |
| Password-protected files | Anywhere | **Blocked**, not reported (Claude can't read them either) |

- **File types read:** text, CSV, JSON, HTML, Excel, Word, PowerPoint, OpenDocument, PDF (including scans), ZIP, GZIP, and PNG, JPEG, WebP, GIF and TIFF images. Files inside other files are read too: email attachments (`.eml`), pictures in web pages and notebooks, and `.tar`. The type is detected from the content, so renaming a file changes nothing. `.xlsb` and Apple Numbers, Pages and Keynote files are blocked: save them as `.xlsx`, `.docx` or `.pptx`.
- **Phone numbers without a usual shape** (foreign numbers without `+`, landlines without the leading 0) count only after a label such as "phone:" or in a phone column. On their own they could be any number, so they are not blocked.
- **Working copies:** Claude is told to save its own copies of data as `.csv` or `.xlsx`. Pickle, Parquet and similar formats cannot be checked, so they are always stopped. Amounts inside them are not reported as phone numbers.
- **Safe copy:** type `safe copy "C:\\path\\donors.xlsx"` in the chat. It is handled on the laptop and never reaches Claude. Emails and phones become codes (`EMAIL_0001`). **Names and postal addresses stay in.** The code list is saved next to it as `*.PRIVATE-KEY-do-not-share.csv`.
- **n8n only receives masked reports.** The decision is made on the laptop, so if n8n is down, clean chats continue, donor data is still blocked, and reports are queued.
- **If the checker itself breaks, the message is blocked.**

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
                     hooks/hooks.json ──▶ sh runtime/sentinel (launcher; Git Bash on Windows)
                                          │ first time only: unpacks runtime/sentinel-windows-x64.exe.gz
                                          │ to %USERPROFILE%\.cache\org-privacy-sentinel\<build>\
                                          ▼
                     sentinel-windows-x64.exe  (scans, runs about 0.3 s, then exits)
                       ├─ blocks contacts, or shows a notice
                       └─ POSTs a masked, signed report ──▶ n8n webhook ──▶ data table + email
```

- **What the `.exe` is.** A standalone build of the TypeScript in `src/sentinel/`. Node.js and Python aren't needed. GitHub Actions builds it on every push, and it is committed gzipped because the raw file is 114 MB, over GitHub's limit.
- **Mac and Linux.** The launcher picks `-darwin-` or `-linux-` instead. The Linux build is used by Cowork's VM and WSL.
- **Updates.** Push to `main`, then run the *Commit binaries* workflow. `autoUpdate: true` makes laptops pull the new version. The new `BUILD_ID` triggers a fresh unpack.
- **If n8n is unreachable**, reports queue in `sentinel-outbox.jsonl` and go out with the next successful one. **If the checker fails** (no binary, a crash, a timeout), the prompt or tool call is blocked.

## Deploy

### Prerequisites (one-time)
1. **Repo reachable from every laptop: done.** Claude Code clones the plugin with the laptop's own git credentials. The repo is **public**, so no GitHub login is needed. It holds **no secrets**: the token and signing key live only in managed settings and in n8n.
2. **Binaries committed.** In GitHub, go to **Actions → "Test and build binaries" → Run workflow**, tick **Commit the built binaries**, and check that `runtime/*.gz` and `runtime/BUILD_ID` exist.
3. **n8n ready.** Fill the two credentials, activate the workflow, and run `scripts/send-test-report.sh`. All five checks should pass. See `docs/INSTALL-AND-TEST.md`, Part B.

### Step 1: Pilot on one machine (manual, no admin console)
On the test laptop, open Claude Desktop, go to the **Code** tab, and type:
```
/plugin marketplace add khamsakamal48/org-privacy-sentinel
/plugin install org-privacy-sentinel@org-ai-guardrails
```
Then add the webhook settings to `%USERPROFILE%\.claude\settings.json` under `"env"`: URL, token and signing secret. Restart the session. Full test cases are in `docs/INSTALL-AND-TEST.md`, Part C.

### Step 2: Org-wide rollout (Owner, in the claude.ai admin console)
Two routes are needed. **Required** covers Cowork and unified chats; **managed settings** cover Claude Code and the Code tab. Do the steps in this order: a missing binary blocks every message on that surface.

1. **Commit the built binaries, then merge to `main`.** Run the GitHub workflow with **Commit the built binaries** ticked. Claude Code installs from `main`, and without the binaries the checker can't start, so it blocks everything.
2. **Build the two private files:** `ORG_UUID=<organisation id> scripts/package-org.sh`. They land in `~/.config/org-privacy-sentinel/release/` and hold the webhook token and signing key. Never put them in this repo or a shared folder.
3. **Test the zip on your own account:** [claude.ai/customize/plugins](https://claude.ai/customize/plugins) → **Add → Upload plugin**. Repeat the lock and surface checks in `docs/INSTALL-AND-TEST.md`, Part D.
4. **Managed settings:** Organization settings → Claude Code → Managed settings. Paste `managed-settings.private.json`.
5. **Plugin:** Organization settings → Plugins & skills → **Add → Upload a plugin**, then set **Default access** to **Required**. Not "Installed by default": members can turn that off.
6. Keep **Chat and Cowork unified** on (Organization settings → Capabilities). Old-style chats ignore plugin hooks.
7. **Code in the browser (claude.ai/code):** blocking works, but its cloud machines can't reach n8n by default, so no alert is sent. Either turn cloud sessions off for the organisation, or: Organization settings → Cloud environments → create a shared environment with **Limited** network access and `n8n.iitbacr.space` under **Allowed domains**; make it the default (Organization settings → Claude Code); then turn off **Allow members to create personal environments**.
8. Tell staff what is monitored, that emails and phone numbers are blocked, that only masked details leave the laptop, and that each laptop checks in when Claude starts.

Two settings to handle with care:
- `forceLoginOrgUUID`: a wrong id locks everyone out of Claude Code. Copy it from Organization settings. It only reaches laptops that already get our settings, so it backs up the IT audit and doesn't replace it.
- `disableSideloadFlags` is left out on purpose. Deployed on a laptop, it makes the desktop app skip Required plugins. A forced plugin already wins over a side-loaded copy.

### Check-ins
When a session starts, the plugin sends "this laptop is protected" (user, machine, version; nothing about the work), at most twice a day. Every Monday n8n emails a list of laptops that went quiet for 7 days, and accounts that are not on the team list. It is off until `SENTINEL_CHECKIN_URL` is set.

To turn it on: create the n8n table `AI Champions - Check-ins` with text columns `machine`, `hostname`, `os_user`, `email`, `platform`, `plugin_version`, `last_seen`; import `n8n/checkin-workflow.json`; pick the webhook, signing key and Outlook credentials; set the email address; publish. Then rebuild with `SENTINEL_CHECKIN_URL` set. Never use the alert webhook for this.

### Rotating secrets or changing the webhook
1. Generate a new value with `openssl rand -hex 32`.
2. Update the n8n credential, run `scripts/package-org.sh`, then replace **both** the managed settings and the uploaded plugin at the same time. Laptops pick up the change on their next session.
3. Reports signed with the old key are rejected (401) until each laptop restarts.

### Removing it
Delete the plugin entries from managed settings, and set the uploaded plugin to **Not available**. Optionally, users can delete `%USERPROFILE%\.cache\org-privacy-sentinel`.

## Layout
| Path | What it is |
|---|---|
| `org-policy.json` | Org policy, shipped in the plugin. Users **cannot** override it; their `.privacy-guard.json` is ignored unless `honorUserAllowlists` is on, and even then it can only add allowlist entries |
| `hooks/hooks.json` | `UserPromptSubmit`, `UserPromptExpansion`, `PreToolUse`, `PostToolUse`, `PostToolBatch`, `PreSkillShellCommand` → `runtime/sentinel`, all with `onFailure: "block"` |
| `runtime/sentinel` | `sh` launcher. Picks `sentinel-<os>-<arch>[.exe].gz`, unpacks it once into the cache, and runs it |
| `runtime/*.gz`, `runtime/BUILD_ID` | The built binaries, committed by CI. Don't edit them by hand |
| `src/sentinel/` | `guard.ts` (what to block), `contacts.ts` (detector), `extract.ts` (file reading), `paths.ts`, `provenance.ts` (web research), `transcript.ts` (safety net), `safecopy.ts`, plus `address.ts`, `policy.ts`, `report.ts`, `main.ts` |
| `native/` | Entry point of the compiled binary, with the PDF and image readers |
| `tests/scenarios.mjs` | Bypass scenarios, run against the compiled binary |
| `src/scanner/pii.ts` | Gains the `indianPhone` detector |
| `scripts/package-org.sh` | Builds the private upload zip (Windows, Mac, Linux) and the filled-in managed settings |
| `n8n/checkin-workflow.json`, `n8n/quiet-laptops.js` | Check-in intake and the weekly quiet-laptops email |
| `scripts/send-test-report.sh` | Sends signed fake reports to n8n and checks that the handshake accepts and rejects correctly |
| `docs/managed-settings.example.json` | What to paste into Managed settings |
| `docs/INSTALL-AND-TEST.md` | Step-by-step pilot test |
| `docs/phase0-spike.md`, `spike/` | Pre-rollout checks on one Windows machine |

## Build (developers only; CI does this for you)
```sh
npm ci
npm test            # jest, including tests/sentinel.test.ts
npm run build       # tsc → dist/ (Node fallback)
npm run build:bin   # bun --compile → runtime/sentinel-{windows-x64.exe,linux-x64,linux-arm64,darwin-arm64}
```
Don't commit the raw binaries; `.gitignore` blocks them. Instead, run the GitHub workflow with **Commit the built binaries** ticked. It gzips them, smoke-tests the `.exe` on Windows, and commits.

## Limits (say these to leadership plainly)
- **Old-style chats are not covered**, because they ignore plugin hooks. Anthropic's documentation says unified chats and Cowork do run them; confirm each one in the pilot.
- **Requires Claude Code 2.1.348 or later.** Older versions don't tell hooks about attached images.
- **Not impossible to bypass.** A local administrator can remove the plugin, and anyone can use a personal device or account. A script written to scramble data on purpose (for example, hiding the file name *and* shifting every digit) can get past a content check.
- **Images:** blurry, handwritten or non-English text can be missed.
- **Names alone are not detected**, and neither are PAN, Aadhaar or bank details.
- `!` commands typed by the user have no hook. Their output is caught at the next message, which closes that chat.
- **Plugin skills** are not checked before they load. One with three or more contacts stops the chat at the next message.
- A donor list published on an ordinary public website counts as web research. It raises an alert if it holds 20 or more contacts.
