---
name: Dependenator
description: Vurder en Dependabot-oppdatering, rett nødvendige endringer og rapporter hva som er kontrollert.
engine: copilot
model: claude-opus-5.5

on:
  # __SCHEDULE__
  slash_command:
    name: dependenator
    events: [pull_request_comment]
  workflow_dispatch:
    inputs:
      pr-number:
        description: Nummer på Dependabot-PR-en.
        required: false
        type: string
      instruction:
        description: Valgfri instruks til denne vurderingen.
        required: false
        type: string
  # The selector checks comment authors. Self-dispatch uses the Actions bot.
  roles: all
  reaction: none
  status-comment: false
  permissions:
    actions: write
    checks: read
    contents: read
    pull-requests: write
    statuses: read
  steps:
    - name: Velg Dependabot-PR
      id: select
      env:
        DEPENDENATOR_COMMENTS: ${{ vars.DEPENDENATOR_COMMENTS }}
      uses: navikt/dependenator/actions/automerge/selector@<full commit SHA>
      with:
        pr-number: ${{ github.event.inputs.pr-number }}
        instruction: ${{ github.event.inputs.instruction }}
        allow-queue: '__QUEUE__'

if: github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && github.run_attempt == '1' && needs.pre_activation.outputs.pr_number != ''

concurrency:
  group: dependenator${{ github.event_name == 'issue_comment' && format('-comment-{0}', github.event.comment.id) || '' }}
  cancel-in-progress: false
  queue: max
  job-discriminator: ${{ github.run_id }}

max-ai-credits: 300
max-daily-ai-credits: 1000
max-turns: 80
timeout-minutes: 45

permissions:
  actions: read
  checks: read
  contents: read
  pull-requests: read
  copilot-requests: write
  # __PACKAGES__

# __RUNTIMES__
network:
  allowed:
    - defaults
    - github
    # __NETWORK__

safe-outputs:
  report-incomplete: false
  add-comment:
    target: ${{ github.event.inputs.pr-number }}
    max: 1
    staged: __STAGED__

imports:
  - uses: navikt/dependenator/.github/workflows/shared/dependenator.md@<full commit SHA>
    with:
      ci-start: __CI__
      allow-nais: __NAIS__
---

## Bygg og verifiser

__INSTRUCTIONS__
