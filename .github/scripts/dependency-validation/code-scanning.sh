#!/usr/bin/env bash
# Only accept GitHub's aggregate check on the exact commit. Individual
# analysis jobs can succeed even when code scanning reports new alerts.
set -euo pipefail
runs=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/commits/$HEAD_SHA/check-runs?filter=latest&per_page=100")
checks=$(jq --arg sha "$HEAD_SHA" '[.[].check_runs[] | select(.name == "CodeQL" and .app.slug == "github-advanced-security" and .head_sha == $sha)]' <<< "$runs")
if jq -e 'length == 0' <<< "$checks" >/dev/null; then
  echo absent
elif jq -e 'any(.status != "completed")' <<< "$checks" >/dev/null; then
  echo pending
elif jq -e 'all(.conclusion == "success" and ((.output.summary // "") | test("may not have found all|missing configuration"; "i") | not))' <<< "$checks" >/dev/null; then
  echo success
# Default setup analyserer ikke Dependabot-PR-er. Sjekken sier da bare at
# konfigurasjonene fra default-branchen mangler, og den lokale analysen tar over.
elif jq -e 'all(.conclusion == "neutral" and ((.output.title // "") | test("^[1-9][0-9]* configurations? not found$")))' <<< "$checks" >/dev/null; then
  echo absent
else
  echo failure
fi
