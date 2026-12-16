#!/bin/sh
# Appends each hook payload (truncated) plus environment facts to a log, then
# exits 0 silently. Use ONLY with fake test data: the log holds raw content.
out="${HOME:-/tmp}/sentinel-spike.log"
{
  echo "=== $(date -u +%FT%TZ) uname=$(uname -s 2>/dev/null)/$(uname -m 2>/dev/null) shell=$0"
  echo "CLAUDE_PLUGIN_ROOT=$CLAUDE_PLUGIN_ROOT"
  echo "node=$(command -v node || echo none) python=$(command -v python3 || command -v python || echo none)"
  head -c 4000
  echo
} >> "$out" 2>/dev/null
exit 0
