#!/usr/bin/env bash
# Sends initialize and tools/list to `<command…> mcp` on stdio and checks both answers.
#   scripts/smoke-mcp.sh /usr/bin/trama
set -euo pipefail
out="$(mktemp)"
{
  echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
  sleep 2
  echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  echo '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  sleep 3
} | timeout 60 "$@" mcp > "$out" || true
cat "$out"
jq -s -e 'map(select(.id == 1))[0].result.serverInfo.name' "$out" > /dev/null || { echo "::error::$* mcp did not answer initialize"; exit 1; }
tools="$(jq -s 'map(select(.id == 2))[0].result.tools | length' "$out")"
[[ "$tools" -gt 0 ]] || { echo "::error::$* mcp listed no tools"; exit 1; }
echo "$* mcp: initialize ok, $tools tools"
