const { test } = require('node:test')
const assert = require('node:assert/strict')
const { report, summary, updateBody } = require('./report')

const sha = 'a'.repeat(40)
const other = 'b'.repeat(40)
const repo = 'navikt/test'
const issueUrl = 'https://api.github.com/repos/navikt/test/issues/17'
const metadata = { version: 1, repository: repo, repo_id: '23', run_id: '100', run_attempt: '1', aw_workflow_id: 'dependenator', publishing_job: { key: 'safe_outputs', check_run_id: '42' } }

function fixture({ verdict = 'ready', initial = sha, draft = true, head = sha } = {}) {
  const env = { PR_NUMBER: '17', EXPECTED_HEAD: sha, ANALYSIS_RUN: '100', COMMENT_ID: '22', GITHUB_RUN_ATTEMPT: '1',
    PROFILE: 'next-demo', VALIDATED_HEAD: sha, VALIDATION_RESULT: 'success', BUILD_RESULT: 'success',
    SCAN_RESULT: 'success', CHECKS_RESULT: 'success', SMOKE_RESULT: 'success', DEPLOY_RESULT: 'skipped' }
  const context = { eventName: 'workflow_dispatch', ref: 'refs/heads/main', repo: { owner: 'navikt', repo: 'test' },
    runId: 102, serverUrl: 'https://github.com', payload: { repository: { full_name: repo, default_branch: 'main', id: 23 } } }
  const pull = { state: 'open', user: { login: 'dependabot[bot]' }, issue_url: issueUrl, draft, mergeable: true, node_id: 'PR123',
    head: { repo: { full_name: repo }, ref: 'dependabot/npm/date-fns', sha: head }, base: { repo: { full_name: repo }, ref: 'main' } }
  const comment = { id: 22, created_at: '2026-12-16T04:02:01Z', performed_via_github_app: { id: 15368 }, issue_url: issueUrl, user: { login: 'github-actions[bot]', id: 41898282 },
    body: ['Vurderingen av migreringen.', verdict === 'ready' ? '**Vurdering:** Klar for review etter grønn validering.' : '**Vurdering:** Trenger manuell oppfølging.', `<!-- gh-aw-execution: ${JSON.stringify(metadata)} -->`,
      `<!-- dependency-validation 100 ${sha} ${verdict} -->`, '<!-- dependency-validation-pending -->\nAvventer validering.\n<!-- /dependency-validation-pending -->', `<!-- dependenator-head ${initial} -->`].join('\n\n') }
  const analysisRun = { id: 100, head_sha: other, event: 'workflow_dispatch', path: '.github/workflows/dependenator.lock.yml', head_branch: 'main', head_repository: { id: 23 } }
  const writes = []
  const job = { id: 42, run_id: 100, run_attempt: 1, head_sha: other, name: 'safe_outputs',
    status: 'completed', conclusion: 'success', started_at: '2026-12-16T04:02:00Z', completed_at: '2026-12-16T04:02:04Z' }
  const github = { paginate: async () => [], request: async (route, args) => {
    assert.equal(route, 'GET /repos/{owner}/{repo}/actions/jobs/{job_id}')
    assert.deepEqual(args, { ...context.repo, job_id: 42 })
    return { data: job }
  }, rest: {
    pulls: { get: async () => ({ data: structuredClone(pull) }) },
    actions: { getWorkflowRun: async () => ({ data: analysisRun }), listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [] } }) },
    issues: { getComment: async () => ({ data: structuredClone(comment) }),
      updateComment: async ({ body }) => { comment.body = body; writes.push('comment') } },
  }, graphql: async mutation => {
    pull.draft = mutation.includes('convertPullRequestToDraft'); writes.push(pull.draft ? 'draft' : 'ready')
  } }
  return { env, context, pull, comment, analysisRun, job, writes, github, invoke: () => report({ github, context, env, info: () => {} }) }
}

test('a no-change assessment names the validated commit, preserves the analysis and becomes ready once', async () => {
  const f = fixture()
  await f.invoke()
  await f.invoke()
  assert.deepEqual(f.writes, ['comment', 'ready'])
  assert.match(f.comment.body, /Vurdert som trygg å ta til review uten kodeendring/)
  assert.match(f.comment.body, /Deploy til dev med etterkontroll: ikke kjørt/)
  assert.ok(!f.comment.body.includes('Avventer validering'))
  assert.ok(f.comment.body.startsWith('Vurderingen av migreringen.'))
  assert.ok(f.comment.body.endsWith(`<!-- dependenator-head ${sha} -->`))
})

test('the generated lock commit is the reviewed head after a change', async () => {
  const f = fixture({ initial: other })
  await f.invoke()
  assert.deepEqual(f.writes, ['comment', 'ready'])
  assert.match(f.comment.body, /Endringene er klare/)
  assert.ok(!f.comment.body.includes('uten kodeendring'))
})

test('failed or missing results, wrong SHA or a manual verdict stay draft even after a retry', async () => {
  for (const changes of [{ BUILD_RESULT: 'failure' }, { SCAN_RESULT: '' }, { CHECKS_RESULT: 'failure' }, { SMOKE_RESULT: 'skipped' },
    { DEPLOY_RESULT: 'failure' }, { VALIDATED_HEAD: other }, { VALIDATION_RESULT: 'cancelled' }, {}]) {
    const f = fixture({ verdict: Object.keys(changes).length ? 'ready' : 'manual', draft: false })
    Object.assign(f.env, changes)
    await f.invoke()
    assert.deepEqual(f.writes, ['comment', 'draft'])
    assert.ok(!f.comment.body.includes('Vurdert som trygg'))
  }
})

test('files for a different PR, author, workflow or analysis run do not change status', async () => {
  for (const mutate of [f => { f.comment.issue_url += '0' }, f => { f.comment.user.id = 1 },
    f => { f.comment.body = f.comment.body.replace('"run_id":"100"', '"run_id":"20"') },
    f => { f.comment.body = f.comment.body.replace('"safe_outputs"', '"agent"') },
    f => { f.analysisRun.head_branch = 'test' }, f => { f.context.ref = 'refs/heads/dependabot/npm/example' }]) {
    const f = fixture()
    mutate(f)
    await assert.rejects(f.invoke)
    assert.deepEqual(f.writes, [])
  }
})

test('closed PR, moved head or another repository is skipped', async () => {
  for (const mutate of [f => { f.pull.head.sha = other }, f => { f.pull.state = 'closed' },
    f => { f.pull.head.repo.full_name = 'other/test' }]) {
    const f = fixture()
    mutate(f)
    await f.invoke()
    assert.deepEqual(f.writes, [])
  }
})

test('a head that moved during ready transition is returned to draft', async () => {
  const f = fixture()
  const toggle = f.github.graphql
  f.github.graphql = async query => { await toggle(query); f.pull.head.sha = other }
  await f.invoke()
  assert.deepEqual(f.writes, ['comment', 'ready', 'draft'])
})

test('the comment must be published by this run’s verified safe_outputs job', async () => {
  for (const mutate of [
    f => { f.comment.performed_via_github_app = null },
    f => { f.comment.created_at = '2026-12-16T04:02:05Z' },
    f => { f.comment.body = f.comment.body.replace('Klar for review', 'Manuell') },
    f => { f.analysisRun.id++ },
    f => { f.job.run_id++ },
    f => { f.job.run_attempt++ },
    f => { f.job.head_sha = sha },
    f => { f.job.name = 'another_job' },
    f => { f.job.conclusion = 'failure' },
  ]) {
    const f = fixture()
    mutate(f)
    await assert.rejects(f.invoke)
    assert.deepEqual(f.writes, [])
  }
})

test('edits during reporting and a changed head after the comment stop promotion', async () => {
  const edited = fixture()
  edited.github.paginate = async () => { edited.comment.body += 'edited'; return [] }
  await edited.invoke()
  assert.deepEqual(edited.writes, [])
  const moved = fixture()
  const update = moved.github.rest.issues.updateComment
  moved.github.rest.issues.updateComment = async args => { await update(args); moved.pull.head.sha = other }
  await moved.invoke()
  assert.deepEqual(moved.writes, ['comment'])
})

test('a PR with a merge conflict stays draft after a successful validation', async () => {
  const f = fixture()
  f.pull.mergeable = false
  await f.invoke()
  assert.deepEqual(f.writes, ['comment'])
  assert.match(f.comment.body, /har konflikt med default-branchen/)
})

test('newer results replace the previous section, older runs and attempts leave it intact', () => {
  const f = fixture()
  const v1 = updateBody(f.comment.body, 'gamle resultater', '200', '1')
  const v2 = updateBody(v1, 'nye resultater', '200', '2')
  assert.ok(v2.includes('nye resultater') && !v2.includes('gamle resultater'))
  assert.equal(updateBody(v2, 'eldre', '199', '3'), null)
  assert.equal(updateBody(v2, 'eldre', '200', '1'), null)
  assert.throws(() => updateBody(v2.replace('<!-- /dependency-validation-result -->', ''), 'nye', '201', '1'))
})

test('a repo with no configured runtime smoke reports it explicitly', () => {
  const { env } = fixture()
  const result = summary({ ...env, PROFILE: 'gradle', SMOKE_RESULT: 'skipped' }, { initial: sha, verdict: 'ready' }, 'https://github.com')
  assert.equal(result.ready, true)
  assert.match(result.body, /Test av kjørende applikasjon: ikke kjørt/)
})

test('a newer authenticated assessment on the same commit takes precedence', async () => {
  const f = fixture()
  const next = structuredClone(f.comment)
  next.id++
  next.body = next.body.replace('"run_id":"100"', '"run_id":"101"').replace('validation 100 ', 'validation 101 ').replace(' ready -->', ' manual -->')
  f.github.paginate = async () => [next]
  await f.invoke()
  assert.deepEqual(f.writes, [])
})

test('PR CI waiting for approval is reported without synthesizing successful checks', async () => {
  const f = fixture({ initial: other })
  f.github.rest.actions.listWorkflowRunsForRepo = async ({ head_sha, status }) => {
    assert.equal(head_sha, sha)
    assert.equal(status, 'action_required')
    return { data: { workflow_runs: [{ event: 'pull_request' }] } }
  }
  await f.invoke()
  assert.deepEqual(f.writes, ['comment', 'ready'])
  assert.match(f.comment.body, /venter på godkjenning/)
  assert.match(f.comment.body, /erstatter ingen/)
})

test('an unknown merge status and a late conflict cannot promote the PR', async () => {
  for (const dirtyAt of [2, 3, Infinity]) {
    const f = fixture()
    let reads = 0
    f.github.rest.pulls.get = async () => ({ data: { ...f.pull, mergeable: ++reads >= dirtyAt ? false : dirtyAt === Infinity ? null : true } })
    await f.invoke()
    assert.deepEqual(f.writes, ['comment'])
    assert.match(f.comment.body, /har konflikt|ikke bekreftet/)
  }
})

function appFixture(options) {
  const f = fixture(options)
  f.env.COMMENT_ID = 'app'
  f.env.DEPENDENATOR_COMMENTS = '88:77:dep-test'
  f.comment.user = { id: 77, login: 'dep-test[bot]' }
  f.comment.performed_via_github_app.id = 88
  const review = f.comment.body.split('\n').filter(line => !line.startsWith('<!-- gh-aw-execution:')).join('\n')
  const heading = '<!-- dependenator-status 100 102 1 -->\n### Dependenator · Klar for review\n\n'
  f.comment.body = heading + updateBody(review, 'Validering bestått.', '102', '1')
  f.github.paginate = async () => [structuredClone(f.comment)]
  return f
}

test('Appen eier kommentaren også ved ny kjøring av bare rapportjobben', async () => {
  for (const id of ['app', '22']) {
    const f = appFixture({ initial: other })
    f.env.COMMENT_ID = id
    f.env.GITHUB_RUN_ATTEMPT = '2'
    await f.invoke()
    await f.invoke()
    assert.deepEqual(f.writes, ['ready'])
  }
})

test('Bare bekreftet app, riktig jobb og én entydig kommentar kan endre draft-status', async () => {
  for (const change of [
    f => { f.env.DEPENDENATOR_COMMENTS = 'true' }, f => { f.env.COMMENT_ID = '23' },
    f => { f.comment.user.id++ }, f => { f.comment.user.login = 'other[bot]' },
    f => { f.comment.performed_via_github_app.id++ }, f => { f.comment.issue_url += '0' },
    f => { f.analysisRun.head_repository.id++ }, f => { f.github.paginate = async () => [f.comment, f.comment] },
    f => { f.comment.body = f.comment.body.replace('100 102 1', '100 101 1') },
    f => { f.comment.body = f.comment.body.replace('result 102 1', 'result 102 2') },
    f => { f.comment.body = f.comment.body.replace('validation 100', 'validation 99') },
    f => { f.comment.body = f.comment.body.replace(sha, other) },
    f => { f.comment.body = f.comment.body.replace('**Vurdering:**', '**Anbefaling:**') },
    f => { f.comment.body += '\n<!-- dependenator-head ' + sha + ' -->' },
    f => { f.comment.body = f.comment.body.replace('Validering bestått.', '<!-- dependency-validation-result 102 1 -->') },
    f => { f.comment.body = f.comment.body.replace('<!-- /dependency-validation-result -->', '') },
  ]) {
    const f = appFixture()
    change(f)
    await assert.rejects(f.invoke)
    assert.deepEqual(f.writes, [])
  }
})

test('Appen og de faktiske sjekkene må begge bekrefte at PR-en er klar', async () => {
  for (const change of [
    f => { f.env.BUILD_RESULT = 'failure' }, f => { f.env.VALIDATED_HEAD = other },
    f => { f.pull.mergeable = null }, f => { f.pull.mergeable_state = 'dirty' },
    f => { f.comment.body = f.comment.body.replace('### Dependenator · Klar for review', '### Dependenator · Klar for review?') },
    f => { f.comment.body = f.comment.body.replace(' ready -->', ' manual -->') },
  ]) {
    const f = appFixture({ draft: false })
    change(f)
    await f.invoke()
    assert.deepEqual(f.writes, ['draft'])
  }
})

test('Nyere vurdering, redigert kommentar eller flyttet head stanser gammel rapport', async () => {
  for (const change of [
    ...['101 101 1', '100 103 1', '100 102 2'].map(order => f => { f.comment.body = f.comment.body.replace('100 102 1', order) }),
    f => { f.github.rest.issues.getComment = async () => ({ data: { ...f.comment, body: 'Endret' } }) },
    f => { f.github.rest.issues.getComment = async () => { f.pull.head.sha = other; return { data: f.comment } } },
  ]) {
    const f = appFixture()
    change(f)
    await f.invoke()
    assert.deepEqual(f.writes, [])
  }
  const f = appFixture()
  const toggle = f.github.graphql
  f.github.graphql = async query => { await toggle(query); f.pull.head.sha = other }
  await f.invoke()
  assert.deepEqual(f.writes, ['ready', 'draft'])
})
