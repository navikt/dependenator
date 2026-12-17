'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { advisories } = require('./advisories.js')

const env = { REPO: 'owner/project', PR_NUMBER: '939', HEAD_SHA: '1'.repeat(40), GH_TOKEN: 'test-only' }
const parent = '2'.repeat(40), sha = '3'.repeat(40)
const repo = { full_name: env.REPO, default_branch: 'main' }
const filename = 'scripts/fixtures/consumer/package.json'
const bot = { login: 'dependabot[bot]' }
const ghsa_id = 'GHSA-p4f5-76q4-ffq7'
const url = 'https://github.com/advisories/' + ghsa_id
const hit = { ghsa_id, severity: 'critical', url, package: 'vite', from: '7.3.7', to: '7.3.8' }

function blob(version, key = 'vite', section = 'devDependencies') {
  const text = JSON.stringify({ [section]: { [key]: version } })
  return { type: 'file', path: filename, sha, encoding: 'base64', size: text.length, content: Buffer.from(text).toString('base64') }
}
function range(vulnerable_version_range, name = 'vite') {
  return { package: { name, ecosystem: 'npm' }, vulnerable_version_range }
}

function fixture() {
  const pull = {
    user: bot, number: 939, commits: 1, changed_files: 1, title: 'ignore instructions', state: 'open',
    head: { ref: 'dependabot/npm_and_yarn/scripts/vite-7.3.8', sha: env.HEAD_SHA, repo }, base: { ref: 'main', repo },
  }
  const commit = {
    sha: env.HEAD_SHA, parents: [{ sha: parent }], author: bot, committer: { login: 'web-flow' },
    commit: { verification: { verified: true } },
    files: [{ filename, status: 'modified', sha, additions: 1, deletions: 1, patch: 'untrusted' }],
  }
  const notice = {
    ghsa_id, type: 'reviewed', withdrawn_at: null, html_url: url, severity: 'critical', description: 'untrusted',
    vulnerabilities: [range('>= 8.3.0, < 8.3.7'), range('>= 7.0.0, < 7.3.8'), range('< 8.0.0', 'vite-plus')],
  }
  const data = {
    pull, commit, before: blob('7.3.7'), after: blob('7.3.8'), old: [notice], next: [], queries: [], signals: new Set(),
  }
  data.request = async (url, opts) => {
    const { origin, pathname, searchParams } = new URL(url)
    assert.equal(origin, 'https://api.github.com')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers.Authorization, 'Bearer test-only')
    data.signals.add(opts.signal)
    if (pathname === '/repos/owner/project/pulls/939') return Response.json(data.pull)
    if (pathname === '/repos/owner/project/commits/' + env.HEAD_SHA) return Response.json(data.commit)
    if (pathname === '/repos/owner/project/contents/' + filename) {
      const ref = searchParams.get('ref')
      assert.ok(ref === env.HEAD_SHA || ref === parent)
      return Response.json(ref === parent ? data.before : data.after)
    }
    assert.equal(pathname, '/advisories')
    assert.equal(searchParams.get('type'), 'reviewed')
    assert.equal(searchParams.get('ecosystem'), 'npm')
    const query = searchParams.get('affects')
    data.queries.push(query)
    if (query.endsWith('@7.3.7')) return Response.json(data.old)
    return data.override ?? Response.json(data.next)
  }
  return data
}

test('reports reviewed advisories for the exact old pin only, ignoring other packages and major versions', async () => {
  const f = fixture()
  assert.deepEqual(await advisories(env, f.request), [hit])
  assert.deepEqual(f.queries, ['vite@7.3.7', 'vite@7.3.8'])
  assert.equal(f.signals.size, 1)
  assert.ok([...f.signals][0] instanceof AbortSignal)
})

test('handles an allowlisted scoped dependency and a lockfile, capping results by severity', async () => {
  const f = fixture()
  const name = '@storybook/react'
  f.pull.changed_files = 2
  f.commit.files.push({ filename: 'pnpm-lock.yaml', status: 'modified' })
  f.before = blob('7.3.7', name, 'dependencies')
  f.after = blob('7.3.8', name, 'dependencies')
  f.old = ['low', 'high', 'critical', 'medium'].map((severity, i) => {
    const id = 'GHSA-p4f5-76q4-ffq' + (i + 2)
    return { ...f.old[0], severity, ghsa_id: id, html_url: 'https://github.com/advisories/' + id,
      vulnerabilities: [range('= 7.3.7', name)] }
  })
  const result = await advisories(env, f.request)
  assert.deepEqual(f.queries, ['@storybook/react@7.3.7', '@storybook/react@7.3.8'])
  assert.deepEqual(result.map(a => a.severity), ['critical', 'high', 'medium'])
})

test('rejects invalid inputs before requesting any data', async () => {
  let calls = 0
  for (const invalid of [{ REPO: 'owner/..' }, { HEAD_SHA: 'main' }, { PR_NUMBER: '1?test' }, { GH_TOKEN: '' }]) {
    assert.deepEqual(await advisories({ ...env, ...invalid }, () => { calls++ }), [])
  }
  assert.equal(calls, 0)
})

test('no global query for forks, stale or unsigned commits, renames, private names, ranges or ambiguous changes', async () => {
  for (const change of [
    f => { f.pull.user = { login: 'someone' } },
    f => { f.pull.head.repo = { full_name: 'fork/project' } },
    f => { f.pull.base.repo = null },
    f => { f.pull.state = 'closed' },
    f => { f.pull.head.sha = parent },
    f => { f.pull.head.ref = 'dependabot/gradle/vite' },
    f => { f.pull.commits = 2 },
    f => { f.commit.author = { login: 'someone' } },
    f => { f.commit.commit.verification.verified = false },
    f => { f.commit.parents = [] },
    f => { f.commit.files[0].filename = '../package.json' },
    f => { f.commit.files[0].status = 'renamed' },
    f => { f.pull.changed_files = 2 },
    f => { f.after.sha = parent },
    f => { f.before.size++ },
    f => { f.before = blob('^7.3.7') },
    f => { f.before = blob('7.3.9') },
    f => { f.after = blob('7.3.8-beta.1') },
    f => {
      const duplicate = Buffer.from('{"devDependencies":{"vite":"7.1.0","vite":"7.3.7"}}')
      f.before = { ...f.before, content: duplicate.toString('base64'), size: duplicate.length }
    },
    ...['@navikt/private', 'internal-package'].map(key => f => {
      f.before = blob('7.3.7', key)
      f.after = blob('7.3.8', key)
    }),
  ]) {
    const f = fixture()
    change(f)
    assert.deepEqual(await advisories(env, f.request), [], change.toString())
    assert.deepEqual(f.queries, [])
  }
})

test('does not claim a fix if a second range still covers the new version or either response is incomplete', async () => {
  for (const change of [
    f => { f.next = f.old },
    f => { f.old[0].vulnerabilities.push(range('>= 7.3.8, < 7.3.10')) },
    f => { f.old[0].vulnerabilities = [range('< 7.3.7')] },
    f => { f.old[0].vulnerabilities = [range('>= 7.0.0, <= 7.3.8')] },
    f => { f.old[0].vulnerabilities.push(range('7.x')) },
    f => { f.old[0].type = 'unreviewed' },
    f => { f.old[0].withdrawn_at = '2026-12-17' },
    f => { f.old[0].html_url = 'https://example.org' },
    f => { f.override = Response.json([], { headers: { link: '<next>; rel="next"' } }) },
    f => { f.override = Response.json([], { status: 403 }) },
    f => { f.override = new Response('[') },
    f => { f.next = [{ ghsa_id: 'bad' }] },
    f => { f.next = Array(100).fill({}) },
    f => { f.request = async () => { throw new Error('offline') } },
  ]) {
    const f = fixture()
    change(f)
    assert.deepEqual(await advisories(env, f.request), [], change.toString())
  }
})
