# Phase 0: verification spike (about 1 day, one Windows Team machine)

Goal: answer the questions the docs leave open **before** rolling out. Use only
**fake** test data. The probe writes raw hook payloads to `~/sentinel-spike.log`.

## Setup
1. Copy the `spike/` folder to the test machine, for example to `C:\sentinel-spike`.
2. In Claude Desktop, open the **Code** tab and run
   `/plugin marketplace add C:\sentinel-spike`. If that's rejected, wrap it in a
   local marketplace. Then install `sentinel-spike` and restart the session.
3. Create `fake-customers.csv` with 20 rows of made-up names, emails, mobiles
   and addresses, and `fake-customers.xlsx` with the same data.

## Checks (record each result)
| # | Question | How | Pass if |
|---|---|---|---|
| 1 | Hooks fire in the Desktop **Code tab** | Type any prompt | A `UserPromptSubmit` entry appears in `%USERPROFILE%\sentinel-spike.log` |
| 2 | Hooks run under Git Bash, so `sh` works | Check `uname=` in the log | `MINGW64_NT…` or `MSYS…` |
| 3 | Shape of Read output | "Read fake-customers.csv" | A `PostToolUse` entry with `tool_response` holding the CSV text |
| 4 | Excel through Python | "Summarise fake-customers.xlsx with pandas" | A `PostToolUse` Bash entry with the printed rows |
| 5 | @-mention gap | Type `@fake-customers.csv summarise this` | Is there a PreToolUse/PostToolUse `Read` entry? If not, the gap is real: set `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` (already in the managed-settings template) |
| 6 | Account email for reports | Open `%USERPROFILE%\.claude.json` | `oauthAccount.emailAddress` exists |
| 7 | Cowork | Org settings → Plugins → upload the plugin as **Required**, then run a Cowork task that reads the CSV | Log entries appear inside Cowork. The log is in the VM, so ask Claude in Cowork to `cat ~/sentinel-spike.log` |
| 8 | Cowork → n8n reachability | In Cowork, ask Claude to `curl -s -o /dev/null -w "%{http_code}" https://<n8n-host>/healthz` | Returns 200 |
| 9 | Bypass check | In the user `~/.claude/settings.json`, add `"disableAllHooks": true` while the plugin is force-enabled via managed settings | Hooks still fire. If they stop, note it as a known limitation |
| 10 | Binary start-up | Run `bin\sentinel-windows-x64.exe < sample.json` from PowerShell and time it | Under 150 ms, with no Defender or SmartScreen block. If it's blocked, plan code signing |

## Decision table after the spike
- 1–4 pass: Claude Code coverage confirmed and Phase 3 rollout can start.
- 7–8 pass: Cowork is covered. If they fail, Cowork goes on the "Chat gap" list for leadership.
- 9 fails: document it and rely on audit (users who disable it also stop sending reports, which n8n can flag as "silent machines").
