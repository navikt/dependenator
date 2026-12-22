---
name: Dependenator
description: Vurder en Dependabot-oppdatering, rett nødvendige endringer og rapporter hva som er kontrollert.
engine: copilot
model: claude-sonnet-5.6
# USD per token. Fjern når gh-aw leverer de samme satsene i begge jobbene.
# https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
models:
  providers:
    github-copilot:
      models:
        claude-sonnet-5.6:
          cost:
            input: "2e-06"
            output: "1e-05"
            cache_read: "1e-07"
            cache_write: "2.5e-06"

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
      retry:
        description: Reservert for nattkjøringen. La feltet stå tomt.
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

imports:
  - uses: navikt/dependenator/.github/workflows/shared/dependenator.md@<full commit SHA>
    with:
      ci-start: __CI__
      allow-nais: __NAIS__
---

## Bygg og verifiser

__INSTRUCTIONS__
