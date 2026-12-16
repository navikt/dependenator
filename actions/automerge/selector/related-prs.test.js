'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { relatedPullRequests } = require('./related-prs.js')

const env = { REPO: 'example/app', PR_NUMBER: '77', HEAD_SHA: 'a'.repeat(40) }
const repo = { full_name: env.REPO }
const base = { ref: 'main', sha: 'b'.repeat(40), repo }
const head = { ref: 'dependabot/gradle/apps/proxy/group-abc', sha: 'c'.repeat(40), repo }
const pull = {
  number: 75, draft: true, state: 'open', head, base, user: { login: 'dependabot[bot]' },
  title: 'private title', body: 'private body',
}
const current = { ...pull, number: 77, head: { ...head, sha: env.HEAD_SHA, ref: 'dependabot/gradle/apps/api/group-def' } }

test('includes another module’s draft with follow-up commits, comparing immutable base and head', () => {
  const calls = []
  const filename = 'apps/proxy/gradle/libs.versions.toml'
  const result = relatedPullRequests(env, path => {
    calls.push(path)
    if (calls.length === 1) return [current, pull]
    return { files: [
      { filename, patch: '-netty = "4.2.21.Final"\n+netty = "4.2.22.Final"\n+# unrelated text' },
      { filename: 'apps/proxy/build.gradle.kts', patch: '+untrusted()' },
    ] }
  })
  assert.deepEqual(calls, [
    'repos/example/app/pulls?state=open&per_page=100',
    `repos/example/app/compare/${base.sha}...${head.sha}?per_page=1`,
  ])
  assert.deepEqual(result, [{
    number: 75, draft: true, head: head.sha, url: 'https://github.com/example/app/pull/75',
    files: [{ filename, hints: [{ key: 'netty', version: '4.2.22.Final' }] }, { filename: 'apps/proxy/build.gradle.kts', hints: [] }],
  }])
})

test('omits self, other ecosystems, forks, other bases, closed or malformed PRs and non-bot authors', () => {
  let requests = 0
  const found = relatedPullRequests(env, () => {
    requests++
    return [current, ...[
      { head: { ...head, ref: 'dependabot/docker/app' } }, { head: { ...head, ref: 'fix/gradle/app' } },
      { head: { ...head, repo: null } }, { head: { ...head, repo: { full_name: 'fork/app' } } },
      { head: { ...head, sha: '../main' } }, { base: { ...base, sha: '' } }, { base: { ...base, ref: 'dev' } },
      { state: 'closed' }, { number: -1 }, { user: { login: 'someone' } }, { draft: null }, { head: { ...head, ref: [head.ref] } },
    ].map(fields => ({ ...pull, ...fields }))]
  })
  assert.deepEqual(found, [])
  assert.equal(requests, 1)
})

test('a stale head or an unavailable API yields no hints', () => {
  assert.deepEqual(relatedPullRequests(env, () => [{ ...current, head }, pull]), [])
  assert.deepEqual(relatedPullRequests(env, () => { throw Error('unavailable') }), [])
  let calls = 0
  for (const change of [{ REPO: 'elsewhere/..' }, { PR_NUMBER: '0' }, { HEAD_SHA: 'malformed' }]) {
    assert.deepEqual(relatedPullRequests({ ...env, ...change }, () => { calls++ }), [])
  }
  assert.equal(calls, 0)
})

test('limits comparisons, manifests and assignments and keeps safe siblings on individual failure', () => {
  let calls = 0
  const found = relatedPullRequests(env, () => {
    calls++
    if (calls === 1) return [current, ...[10, 70, 71, 72, 73].map(number => ({ ...pull, number }))]
    if (calls === 2) throw Error('not found')
    const patch = [
      '+ "private": "https://example.invalid/download",', '+ "token": "12345678901",',
      '+ "bad key": "1.2.3",', '+ "@org/library": "^2.1.0",', '+ "more": "2.1.5",',
      ...Array(9).fill('+ "lib": "~1.0.0"'),
    ].join('\n')
    return { files: ['../package.json', 'path\nname/package.json', 'app.js', 'package.json', ...Array(5).fill('Dockerfile')]
      .map(filename => ({ filename, patch })) }
  })
  assert.equal(calls, 4)
  assert.deepEqual(found.map(p => p.number), [72, 71])
  assert.equal(found[0].files.length, 4)
  assert.equal(found[0].files[0].hints.length, 6)
  assert.deepEqual(found[0].files[0].hints[0], { key: '@org/library', version: '^2.1.0' })
  assert.doesNotMatch(JSON.stringify(found), /private|example\.invalid|token|bad key|app\.js/)
})
