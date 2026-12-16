#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node --test actions/automerge/*.test.js actions/automerge/selector/*.test.js \
  actions/dependency-validation-report/*.test.js \
  .github/scripts/test-*.cjs .github/scripts/dependency-validation/*.test.cjs tests/*.test.mjs service/*.test.mjs
ruby .github/scripts/dependency-validation/registry-packages.test.rb
ruby .github/scripts/test-agent-install.rb
ruby .github/scripts/test-agent-workflow.rb
python3 -I -B actions/automerge/selector/test_flyway_notes.py
python3 -I -B actions/automerge/selector/test_ci_evidence.py
ruby tests/controls.rb
