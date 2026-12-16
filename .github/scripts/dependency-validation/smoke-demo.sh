#!/usr/bin/env bash
set -euo pipefail
port=3218
base="http://127.0.0.1:$port/oppfolgingsplan-lps"
cp -R public .next/standalone/public
mkdir -p .next/standalone/.next
cp -R .next/static .next/standalone/.next/static
HOSTNAME=127.0.0.1 PORT=$port node .next/standalone/server.js > "$RUNNER_TEMP/demo-server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
for _ in {1..30}; do
  if curl -fsS --max-time 2 "$base/api/isReady" > "$RUNNER_TEMP/demo-ready.json"; then break; fi
  kill -0 "$server"
  sleep 1
done
jq -e '.message == "Ready!"' "$RUNNER_TEMP/demo-ready.json"
curl -fsS --max-time 10 "$base" > "$RUNNER_TEMP/demo-form.html"
grep -Fq '<form' "$RUNNER_TEMP/demo-form.html"
grep -Fq 'Oppfølgingsplan for Kari Normann' "$RUNNER_TEMP/demo-form.html"
