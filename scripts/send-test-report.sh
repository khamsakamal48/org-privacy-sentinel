#!/usr/bin/env bash
# Send signed FAKE Privacy Sentinel reports to the n8n intake webhook and check
# the handshake: a valid report must be accepted, and tampered ones rejected.
#
# Usage:  [SAMPLE=blocked] scripts/send-test-report.sh [secrets-file]
#   SAMPLE=blocked sends a high-severity BLOCKED file instead of a notice.
#   secrets-file defaults to ~/.config/org-privacy-sentinel/secrets.env and must
#   define SENTINEL_WEBHOOK_TOKEN and SENTINEL_SIGNING_SECRET.
#   SENTINEL_WEBHOOK_URL may be set in the file or the environment.
#
# Secrets are never printed. Needs: bash, curl, openssl.
set -euo pipefail

SECRETS="${1:-$HOME/.config/org-privacy-sentinel/secrets.env}"
[ -r "$SECRETS" ] || { echo "Cannot read $SECRETS" >&2; exit 2; }
# shellcheck disable=SC1090
set -a; . "$SECRETS"; set +a
URL="${SENTINEL_WEBHOOK_URL:-https://n8n.iitbacr.space/webhook/ai-champions/pii-report}"
: "${SENTINEL_WEBHOOK_TOKEN:?missing in secrets file}"
: "${SENTINEL_SIGNING_SECRET:?missing in secrets file}"

now=$(date +%s)
iso=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
eid="test-$(openssl rand -hex 6)"

# Compact JSON, same shape the plugin sends (JSON.stringify of the report).
body='{"schema":"org-privacy-sentinel/v1","eventId":"'"$eid"'","timestamp":"'"$iso"'","org":"IITB ACR (TEST)","severity":"medium","user":{"email":"test.user@iitbacr.com","osUser":"testuser","hostname":"TEST-LAPTOP","platform":"win32"},"session":{"id":"test-session","cwd":"C:/work/demo","projectName":"demo"},"source":{"type":"prompt","hookEvent":"UserPromptSubmit","tool":null,"filePath":null},"summary":{"total":3,"byType":{"Email address":1,"Indian mobile number":1,"Street address":1},"categories":{"pii":3}},"samples":[{"type":"Email address","masked":"r***@acme-test.in"},{"type":"Indian mobile number","masked":"********10"},{"type":"Street address","masked":"[street address]"}],"addressDataset":null,"pluginVersion":"0.1.0-test"}'

if [ "${SAMPLE:-}" = "blocked" ]; then
  body='{"schema":"org-privacy-sentinel/v1","eventId":"'"$eid"'","timestamp":"'"$iso"'","org":"IITB ACR (TEST)","severity":"high","action":"blocked","user":{"email":"test.user@iitbacr.com","osUser":"testuser","hostname":"TEST-LAPTOP","platform":"win32"},"session":{"id":"test-session","cwd":"C:/work/demo","projectName":"demo"},"source":{"type":"file_access","hookEvent":"PreToolUse","tool":"Read","filePath":"C:/work/demo/fake-donors-TEST.xlsx"},"summary":{"total":84,"byType":{"Email address":42,"Indian mobile number":42},"categories":{"pii":84}},"samples":[{"type":"Email address","masked":"r***@acme-test.in"},{"type":"Email address","masked":"p***@example.com"},{"type":"Indian mobile number","masked":"********10"}],"addressDataset":null,"pluginVersion":"0.2.0-test"}'
fi

sign() { # $1=timestamp $2=body
  printf '%s.%s' "$1" "$2" | openssl dgst -sha256 -hmac "$SENTINEL_SIGNING_SECRET" -r | cut -d' ' -f1
}

post() { # $1=label $2=expected-status, remaining args = extra curl headers
  local label="$1" want="$2"; shift 2
  local got
  got=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -X POST "$URL" \
        -H 'Content-Type: application/json' "$@" --data-binary "$body" || echo "000")
  if [ "$got" = "$want" ]; then echo "PASS  $label (HTTP $got)"; else echo "FAIL  $label (expected $want, got $got)"; fails=$((fails+1)); fi
}

fails=0
good_sig=$(sign "$now" "$body")
tok=(-H "X-Sentinel-Token: $SENTINEL_WEBHOOK_TOKEN")

echo "Target: $URL"
post "valid signed report is accepted (email should arrive)" 202 \
  "${tok[@]}" -H "X-Sentinel-Timestamp: $now" -H "X-Sentinel-Signature: $good_sig"
post "missing token is refused" 403 \
  -H "X-Sentinel-Timestamp: $now" -H "X-Sentinel-Signature: $good_sig"
post "wrong token is refused" 403 \
  -H "X-Sentinel-Token: not-the-token" -H "X-Sentinel-Timestamp: $now" -H "X-Sentinel-Signature: $good_sig"
post "bad signature is rejected" 401 \
  "${tok[@]}" -H "X-Sentinel-Timestamp: $now" -H "X-Sentinel-Signature: $(printf '0%.0s' {1..64})"
old=$((now - 900))
post "replayed (15-min-old) report is rejected" 401 \
  "${tok[@]}" -H "X-Sentinel-Timestamp: $old" -H "X-Sentinel-Signature: $(sign "$old" "$body")"

echo
if [ "$fails" -eq 0 ]; then echo "All handshake checks passed. Look for event $eid in the data table / inbox."; else echo "$fails check(s) failed."; exit 1; fi
