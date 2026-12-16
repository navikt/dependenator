#!/usr/bin/env bash
# Start at the dispatch commit on the default branch. Both revisions must
# belong to the same history as the PR selected by the metadata-only job.
set -euo pipefail

[[ "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_REF" == "refs/heads/$DEFAULT_BRANCH" ]]
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ && "$BASE_SHA" =~ ^[0-9a-f]{40}$ && "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$HEAD_REF" == dependabot/* ]]
git check-ref-format "refs/heads/$HEAD_REF"
[[ "$(git rev-parse --verify HEAD)" == "$GITHUB_SHA" ]]
if [[ "$(git rev-parse --verify "refs/remotes/origin/$HEAD_REF")" != "$HEAD_SHA" ||
      "$(git merge-base --all "$GITHUB_SHA" "$HEAD_SHA")" != "$BASE_SHA" ]]; then
  echo "::error::PR-grenen eller felles stamfar er endret. Start en ny vurdering."
  exit 1
fi

case "$1" in
  base) target=$BASE_SHA ;;
  head) target=$HEAD_SHA ;;
  *) exit 1 ;;
esac
git checkout --quiet --detach "$target"
test "$(git rev-parse HEAD)" = "$target"
