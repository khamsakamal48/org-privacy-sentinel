#!/usr/bin/env bash
# Build the two PRIVATE files an Owner needs for the rollout:
#   1. org-privacy-sentinel-<version>.zip   upload in Organization settings > Plugins & skills
#   2. managed-settings.private.json        paste in Organization settings > Claude Code
#
# Usage: [SENTINEL_CHECKIN_URL=...] [ORG_UUID=...] scripts/package-org.sh [secrets-file]
#
# Both hold the webhook token and signing key, so they are written outside the
# repo, readable only by you. Secrets are never printed. Needs: bun, gzip, python3.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
umask 077

SECRETS="${1:-$HOME/.config/org-privacy-sentinel/secrets.env}"
[ -r "$SECRETS" ] || { echo "Cannot read $SECRETS" >&2; exit 2; }
# shellcheck disable=SC1090
set -a; . "$SECRETS"; set +a
: "${SENTINEL_WEBHOOK_TOKEN:?missing in secrets file}"
: "${SENTINEL_SIGNING_SECRET:?missing in secrets file}"
export SENTINEL_WEBHOOK_URL="${SENTINEL_WEBHOOK_URL:-https://n8n.iitbacr.space/webhook/ai-champions/pii-report}"
export SENTINEL_ORG_NAME="${SENTINEL_ORG_NAME:-IITB DRF}"
export SENTINEL_CHECKIN_URL="${SENTINEL_CHECKIN_URL:-}" ORG_UUID="${ORG_UUID:-}"
export OUT="${OUT:-$HOME/.config/org-privacy-sentinel/release}"

# Windows laptops, Macs, and the Linux machines behind web chats. A missing one
# means that surface is blocked completely, so all three are required.
npm run -s build:bin:windows
npm run -s build:bin:linux
npm run -s build:bin:mac
# A new id makes every machine unpack the new binary instead of its cached one.
export BUILD_ID="$(date -u +%Y%m%d%H%M%S)"
mkdir -p "$OUT"

python3 - <<'PY'
import gzip, json, os, zipfile
E = os.environ
version = json.load(open('package.json'))['version']
out = os.path.join(E['OUT'], f'org-privacy-sentinel-{version}.zip')
binaries = ['sentinel-windows-x64.exe', 'sentinel-linux-x64', 'sentinel-darwin-arm64']
files = ['LICENSE', 'NOTICE', 'org-policy.json', 'package.json', 'hooks/hooks.json', 'hooks/session-note.json', 'data/gitleaks-LICENSE',
         'data/gitleaks-rules.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'runtime/sentinel']
private = {k: E[k] for k in ['SENTINEL_WEBHOOK_URL', 'SENTINEL_WEBHOOK_TOKEN', 'SENTINEL_SIGNING_SECRET', 'SENTINEL_CHECKIN_URL', 'SENTINEL_ORG_NAME'] if E[k]}
total = 0
def put(z, name, data, mode=0o644, how=zipfile.ZIP_DEFLATED):
    global total
    i = zipfile.ZipInfo(name, (2027, 1, 1, 0, 0, 0)); i.external_attr = (0o100000 | mode) << 16; i.compress_type = how
    z.writestr(i, data); total += len(data)
with zipfile.ZipFile(out, 'w') as z:
    for f in files: put(z, f, open(f, 'rb').read(), 0o755 if f == 'runtime/sentinel' else 0o644)
    put(z, 'runtime/BUILD_ID', E['BUILD_ID'] + '\n')
    put(z, 'org-private.json', json.dumps(private, indent=2))
    for b in binaries: put(z, f'runtime/{b}.gz', gzip.compress(open(f'runtime/{b}', 'rb').read(), 9), how=zipfile.ZIP_STORED)
if total > 200 * 1000 * 1000: raise SystemExit(f'Too big for claude.ai: {total / 1e6:.0f} MB unpacked, the limit is 200 MB')

m = json.load(open('docs/managed-settings.example.json'))
m['env'].update(private)
if not private.get('SENTINEL_CHECKIN_URL'): m['env'].pop('SENTINEL_CHECKIN_URL')
# A wrong organisation id locks everyone out of Claude Code: leave it out unless given.
if E['ORG_UUID']: m['forceLoginOrgUUID'] = E['ORG_UUID']
else: m.pop('forceLoginOrgUUID')
text = json.dumps(m, indent=2)
if 'REPLACE-' in text: raise SystemExit('A REPLACE- placeholder is left in the managed settings')
settings = os.path.join(E['OUT'], 'managed-settings.private.json')
open(settings, 'w').write(text + '\n')
print(f'{out}  ({total / 1e6:.0f} MB)\n{settings}')
print('Check-ins:', 'on' if private.get('SENTINEL_CHECKIN_URL') else 'off (no SENTINEL_CHECKIN_URL)')
print('Organisation login lock:', 'on' if E['ORG_UUID'] else 'left out (no ORG_UUID)')
PY
