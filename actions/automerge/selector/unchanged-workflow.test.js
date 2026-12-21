'use strict'

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { reportUnchangedWorkflow } = require('./unchanged-workflow.js')
const { selectDependenatorCandidate, classifyUpdate } = require('../automerge.js')

const from = 'a'.repeat(40), to = 'b'.repeat(40), sha = 'c'.repeat(40), parent = 'd'.repeat(40)
const base = 'navikt/teamesyfo-github-actions-workflows'
const path = '.github/workflows/gradle-dependency-submission.yaml'
const workflow = { name: base + '/' + path, version: '1.6.3', updateType: 'version-update:semver-minor' }
const issue_url = 'https://api.github.com/repos/navikt/example/issues/3'
const published = body => ({ id: 7, user: { login: 'github-actions[bot]', id: 41898282 },
  performed_via_github_app: { id: 15368 }, issue_url, body })
const caller = pin => 'on: push\njobs:\n  submit:\n    uses: ' + workflow.name + '@' + pin + '\n'
const prior = caller(from + ' # v1.5.0'), next = caller(to + ' # v1.6.3')
const action = 'gradle/actions/dependency-submission@' + from
const called = 'on:\n  workflow_call:\njobs:\n  submit:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ' + action +
  '\n        with:\n          exclude: ${{ inputs.exclude-projects }}\n'

function fixture(options = {}) {
  const comments = options.comments ?? []
  const user = { login: 'dependabot[bot]' }
  const repo = { full_name: 'navikt/example' }
  const pull = { number: 3, state: 'open', user, issue_url, base: { ref: 'main', repo, sha: parent },
    head: { ref: 'dependabot/github_actions/workflow', repo, sha }, commits: 1, changed_files: 1,
    mergeable: true, draft: false, ...options.pull }
  const file = { filename: '.github/workflows/submission.yaml', status: 'modified', sha: to, additions: 1, deletions: 1 }
  const message = '\n---\nupdated-dependencies:\n- dependency-name: ' + workflow.name + '\n  dependency-version: 1.6.3\n  update-type: version-update:semver-minor\n...\n'
  const commit = { author: user, committer: { login: 'web-flow' }, commit: { message, verification: { verified: true } },
    sha, parents: [{ sha: parent }], files: [file], ...options.commit }
  const writes = [], reads = []
  const blob = (text, id) => ({ type: 'file', path: file.filename, encoding: 'base64', size: Buffer.byteLength(text),
    sha: id, content: Buffer.from(text).toString('base64') })
  const request = async (url, opts) => {
    reads.push({ url, opts })
    if (options.oversized) return new Response(new Uint8Array(2 * 1024 * 1024 + 1))
    if (options.status) return new Response('', { status: options.status })
    if (url.endsWith('/blobs/' + from)) return Response.json(blob(options.called ?? called, from))
    const tree = { type: 'blob', mode: '100644', path, size: Buffer.byteLength(options.called ?? called), sha: from, ...options.file }
    if (options.newBlob && url.includes(to)) tree.sha = to
    return Response.json({ tree: [tree], truncated: false })
  }
  const github = { paginate: fn => fn(), rest: {
    pulls: { list: () => [pull], listFiles: () => [file], listCommits: () => [commit],
      listReviews: () => [], get: () => ({ data: options.current ?? pull }) },
    actions: { listWorkflowRunsForRepo: () => [], createWorkflowDispatch: data => writes.push({ dispatch: data }) },
    checks: { listForRef: () => [{ status: 'completed', conclusion: options.ci ?? 'success' }] },
    repos: {
      getCombinedStatusForRef: () => ({ data: { total_count: 0 } }),
      listActivities: ({ ref }) => ({ data: [{ ref, after: sha, actor: user, activity_type: 'push' }] }),
      getCommit: () => ({ data: commit }),
      getContent: ({ ref }) => ({ data: ref === sha ? blob(options.next ?? next, to) : blob(options.prior ?? prior, from) }),
    },
    issues: { listComments: () => comments, getComment: () => ({ data: options.latest ?? comments[0] }),
      createComment: data => writes.push(data), updateComment: data => writes.push(data) },
  } }
  const api = { github, owner: 'navikt', repo: 'example', pull_number: 3 }
  const core = { info() {}, setOutput() {} }
  const run = () => reportUnchangedWorkflow({ api, pull, workflow, core }, request)
  const select = () => selectDependenatorCandidate({ github, core, defaultBranch: 'main', allowQueue: true, requested: '',
    context: { eventName: 'schedule', repo: { owner: api.owner, repo: api.repo } } })
  return { run, request, select, reads, writes, comments }
}

it('reports the pinned workflow once without dispatch or approval, replacing the comment on rebase', async t => {
  const f = fixture()
  t.mock.method(globalThis, 'fetch', f.request)
  assert.equal(classifyUpdate([workflow], 'github_actions').automerge, false)
  await f.select()
  assert.equal(f.writes.length, 1)
  const { body, issue_number } = f.writes[0]
  assert.equal(issue_number, 3)
  assert.equal(body.match(/\*\*Endret av Dependenator\*\* · Ingen endringer i denne vurderingen\./g)?.length, 1)
  for (const part of [sha, from, to, path, 'uten egne tester']) assert.ok(body.includes(part))
  assert.equal(f.reads.length, 3)
  for (const { url, opts } of f.reads) {
    assert.ok(url.startsWith('https://api.github.com/repos/' + base + '/git/'))
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.credentials, 'omit')
    assert.ok(opts.signal instanceof AbortSignal)
    assert.equal(opts.signal, f.reads[0].opts.signal)
    assert.deepEqual(opts.headers, { Accept: 'application/vnd.github+json' })
  }
  f.comments.push(published(body))
  await f.select()
  assert.equal(f.writes.length, 1)
  assert.equal(f.reads.length, 6)
  f.comments[0].body = body.replace(sha, parent).replace(sha.slice(0, 12), parent.slice(0, 12))
  await f.select()
  assert.deepEqual(f.writes[1], { owner: 'navikt', repo: 'example', comment_id: 7, body })
})

it('upgrades exactly the original comparison in place, leaving changed legacy comments alone', async () => {
  const f = fixture()
  await f.run()
  const { body } = f.writes[0]
  assert.match(body, /dependenator <din melding>/)
  const prior = body.split('\n\n**Vil du følge opp?**')[0]
  const upgrade = fixture({ comments: [published(prior)] })
  assert.equal(await upgrade.run(), true)
  assert.equal(upgrade.writes[0].body, body)
  const legacy = prior.replace('**Endret av Dependenator** · Ingen endringer i denne vurderingen.\n\n', '')
  const g = fixture({ comments: [published(legacy)] })
  assert.equal(await g.run(), true)
  assert.deepEqual(g.writes, [{ owner: 'navikt', repo: 'example', comment_id: 7, body }])
  for (const options of [
    { comments: [published(legacy + 'edited')] },
    { comments: [published(legacy.replace(to, parent))] },
    { comments: [published(legacy)], latest: published(body) },
  ]) {
    const changed = fixture(options)
    assert.equal(await changed.run(), false)
    assert.deepEqual(changed.writes, [])
  }
})

it('never trusts a marker instead of the diff or overwrites an ambiguous or edited message', async () => {
  const f = fixture()
  await f.run()
  const { body } = f.writes[0]
  const prior = published(body.replace(sha, parent).replace(sha.slice(0, 12), parent.slice(0, 12)))
  for (const options of [
    { comments: [published(body)], newBlob: true },
    { comments: [published(body)], next: next + '# extra\n' },
    { comments: [published(body)], status: 403 },
    { comments: [published(body.split('\n')[0] + '\n')] },
    { comments: [published(body.replace(sha, parent))] },
    { comments: [published(body + 'other text')] },
    { comments: [published(prior.body.replace(to, parent))] },
    { comments: [prior, { ...prior, id: 8 }] },
    { comments: [{ ...prior, performed_via_github_app: { id: 5 } }] },
    { comments: [{ ...prior, user: { ...prior.user, id: 10 } }] },
    { comments: [{ ...prior, issue_url: issue_url + '4' }] },
    { comments: [prior], latest: { ...prior, body: 'edited after list' } },
    { comments: [published(body)], latest: { ...published(body), id: 8 } },
  ]) {
    const test = fixture(options)
    assert.equal(await test.run(), false, JSON.stringify(options))
    assert.deepEqual(test.writes, [])
  }
})

it('dispatches normally for changed, ambiguous, failed or security updates', async t => {
  for (const options of [{ newBlob: true }, { ci: 'failure' }, { pull: { labels: [{ name: 'security' }] } },
    { status: 403 }, { pull: { changed_files: 2 } }]) {
    const f = fixture(options)
    const mock = t.mock.method(globalThis, 'fetch', f.request)
    await f.select()
    mock.mock.restore()
    assert.deepEqual(f.writes.map(w => w.dispatch?.inputs['pr-number']), ['3'])
  }
})

it('does not publish for a moved PR or overwrite a spoofed marker', async () => {
  const f = fixture({ current: { state: 'open', head: { sha: parent } } })
  assert.equal(await f.run(), true)
  assert.deepEqual(f.writes, [])
  const g = fixture({ comments: [{ id: 8, user: { login: 'someone' }, body: '<!-- dependenator-unchanged-workflow ' + sha + ' -->\n' }] })
  await g.run()
  assert.equal(g.writes[0].issue_number, 3)
})

it('requires an unambiguous caller and self-contained, pinned upstream steps', async () => {
  for (const options of [
    { commit: { files: [] } }, { next: next + '# extra\n' }, { next: next.replace(to, 'main') },
    { prior: prior.replace(from, from.slice(0, 12)) }, { next: next.replace('workflow', 'other') },
    { prior: prior + '    secrets: inherit\n', next: next + '    secrets: inherit\n' },
    { prior: prior + '    with: {value: "${{ secrets.KEY }}"}\n', next: next + '    with: {value: "${{ secrets.KEY }}"}\n' },
    { prior: prior.replace('submit:', 'submit: |'), next: next.replace('submit:', 'submit: |') },
    { status: 302 }, { file: { mode: '120000' } }, { oversized: true }, { file: { size: 1 } },
    ...['./local', '$/actions/local', 'other/repo@main', '${{ inputs.name }}', '${{ github.workflow_ref }}'].map(value =>
      ({ called: called.replace(action, value) })),
    { called: called + '      - run: echo hello\n' }, { called: called + '          repository: owner/other\n' },
    { called: called.replace('uses:', '"uses": ./local\n        uses:') },
    { called: called.replace('workflow_call:', 'workflow_call:\n    secrets: {}') },
  ]) {
    const f = fixture(options)
    assert.equal(await f.run(), false, JSON.stringify(options))
    assert.deepEqual(f.writes, [])
  }
})
