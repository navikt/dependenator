#!/usr/bin/env bash
# Lint the entire demo, including static assets. Its two original Next.js
# starter logos already fail one accessibility rule in the reviewed base.
set -euo pipefail
report=$RUNNER_TEMP/lint.json
if pnpm exec biome lint --reporter=json --diagnostic-level=error --max-diagnostics=none . > "$report"; then
  exit 0
else
  status=$?
fi
if [ "$status" != 1 ] || ! jq -e '
  .command == "lint" and .summary.errors > 0 and .summary.diagnosticsNotPrinted == 0 and
  .summary.errors == (.diagnostics | length) and all(.diagnostics[];
    .severity == "error" and .category == "lint/a11y/noSvgWithoutTitle" and
    (.location.path == "public/next.svg" or .location.path == "public/vercel.svg"))
' "$report" >/dev/null; then
  jq -r '.diagnostics[] | [.category, .location.path] | @tsv' "$report" || true
  exit 1
fi
for path in $(jq -r '[.diagnostics[].location.path] | unique[]' "$report"); do
  case "$path" in
    public/next.svg) expected=5174b28c565c285e3e312ec5178be64fbeca8398 ;;
    public/vercel.svg) expected=d2f84222734f27b623d1c80dda3561b04d1284af ;;
    *) exit 1 ;;
  esac
  test "$(git rev-parse "$BASE_SHA:$path")" = "$expected"
  test "$(git hash-object --no-filters "$path")" = "$expected"
  echo "Eksisterende lintfunn på uendret eksempelgrafikk: $path (lint/a11y/noSvgWithoutTitle)."
done
