'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { evidence } = require('./workflow-evidence')
const { read } = require('../../../.github/scripts/dependency-validation/workflow-pin.cjs')

const path = '.github/workflows/gradle-dependency-submission.yaml'
const repo = 'navikt/teamesyfo-github-actions-workflows'
const pin = { workflow: repo + '/' + path, from: 'c'.repeat(40), to: 'd'.repeat(40) }
const change = { action: 'gradle/actions/dependency-submission', from: 'a'.repeat(40), to: 'b'.repeat(40) }
const text = 'jobs:\n  submit:\n    steps:\n      - uses: ' + change.action + '@' + change.from + ' # v6.4.1'
const updated = text.replace(change.from, change.to).replace('v6.4.1', 'v6.5.0')

function mock(old, next, truncated = false) {
  return async (url, options) => {
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.deepEqual(options.headers, { Accept: 'application/vnd.github+json' })
    assert.ok(url.startsWith('https://api.github.com/repos/' + repo + '/git/'))
    const sha = url.includes(pin.from) ? pin.from : pin.to
    if (url.includes('/commits/')) return Response.json({ sha, tree: { sha } })
    const bytes = Buffer.from(sha === pin.from ? old : next)
    const size = bytes.length
    return Response.json(url.includes('/trees/')
      ? { sha, truncated, tree: [{ path, sha, type: 'blob', mode: '100644', size }] }
      : { sha, size, encoding: 'base64', content: bytes.toString('base64') })
  }
}

test('expose verified public step pins or an identical caller target, never source text', async () => {
  assert.deepEqual(await evidence(pin, read, mock(text, updated)), { ...pin, changes: [change] })
  assert.deepEqual(await evidence(pin, read, mock(text, text)), { ...pin, changes: [] })
})

test('unrelated lines, scripts, other actions, partial trees and unknown repositories give no context', async () => {
  for (const candidate of [updated + '\n', updated.replace('steps:', 'run: |'), updated.replace(change.action, 'other/action')]) {
    assert.deepEqual(await evidence(pin, read, mock(text, candidate)), {})
  }
  assert.deepEqual(await evidence(pin, read, mock(text.replace('steps:', 'run: |'), updated.replace('steps:', 'run: |'))), {})
  assert.deepEqual(await evidence(pin, read, mock(text, updated, true)), {})
  let calls = 0
  assert.deepEqual(await evidence({ ...pin, workflow: 'x/y/' + path }, read, () => { calls++ }), {})
  assert.equal(calls, 0)
})
