const { test } = require('node:test')
const assert = require('node:assert/strict')
const { assessment, report, summary, updateBody } = require('./report')
const { changeSummary } = require('./changes')

const sha = 'a'.repeat(40)
const other = 'b'.repeat(40)
const repo = 'navikt/test'
const issueUrl = 'https://api.github.com/repos/navikt/test/issues/17'
const metadata = { version: 1, repository: repo, repo_id: '23', run_id: '100', run_attempt: '1', aw_workflow_id: 'dependenator', publishing_job: { key: 'safe_outputs', check_run_id: '42' } }

const middle = 'c'.repeat(40)
const bot = { id: 41898282, login: 'github-actions[bot]' }
const fix = (parent, oid) => ({ author: { ...bot }, sha: oid, parents: [{ sha: parent }] })
const file = filename => ({ filename, status: 'modified', sha: 'd'.repeat(40), patch: 'never display this', raw_url: 'https://invalid.example/' })
function comparison() {
  return {
    status: 'ahead', ahead_by: 2, behind_by: 0, total_commits: 2,
    base_commit: { sha: other }, merge_base_commit: { sha: other },
    commits: [fix(other, middle), fix(middle, sha)],
    files: [file('package.json'), file('pnpm-lock.yaml')], html_url: 'https://invalid.example/',
  }
}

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
  const diff = comparison()
  const comparisons = []
  const job = { id: 42, run_id: 100, run_attempt: 1, head_sha: other, name: 'safe_outputs',
    status: 'completed', conclusion: 'success', started_at: '2026-12-16T04:02:00Z', completed_at: '2026-12-16T04:02:04Z' }
  const github = { paginate: async () => [], request: async (route, args) => {
    if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') {
      comparisons.push(args)
      if (diff.error) throw diff.error
      return { data: diff, headers: diff.headers }
    }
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
  return { env, context, pull, comment, analysisRun, job, writes, github, comparisons, diff, invoke: () => report({ github, context, env, info: () => {} }) }
}

test('a no-change assessment names the validated commit, preserves the analysis and becomes ready once', async () => {
  const f = fixture()
  await f.invoke()
  await f.invoke()
  assert.deepEqual(f.writes, ['comment', 'ready'])
  assert.match(f.comment.body, /✅ \*\*Klar for review\*\* .*uten kodeendring/)
  assert.deepEqual(f.comparisons, [])
  assert.match(f.comment.body, /^\*\*Endret av Dependenator\*\* · Ingen endringer i denne vurderingen\.$/m)
  assert.match(f.comment.body, /Deploy til dev med etterkontroll \| — ikke kjørt/)
  assert.match(f.comment.body, /<details>\n<summary>.*<\/summary>\n\n\| Kontroll i valideringen .*[\s\S]*\n\n<\/details>/)
  assert.match(f.comment.body, /Publiserte PR-sjekker og statuser \| Ingen registrerte feil/)
  assert.ok(f.comment.body.indexOf('</details>') < f.comment.body.indexOf('Vurderingen av migreringen.'))
  assert.ok(!f.comment.body.includes('Avventer validering'))
  assert.ok(f.comment.body.startsWith('<!-- dependency-validation-result 102 1 -->'))
  assert.ok(f.comment.body.indexOf('Klar for review') < f.comment.body.indexOf('Vurderingen av migreringen.'))
  assert.match(f.comment.body, /Commit `aaaaaaaaaaaa`/)
  assert.match(f.comment.body, /^- Kontroll av publiserte GitHub-sjekker og statuser: bestått$/m)
  assert.ok(f.comment.body.endsWith(`<!-- dependenator-head ${sha} -->`))
})

test('the generated lock commit is the reviewed head after a change', async () => {
  const f = fixture({ initial: other })
  await f.invoke()
  assert.deepEqual(f.writes, ['comment', 'ready'])
  assert.match(f.comment.body, /✅ \*\*Klar for review\*\* .*etter rettelsen/)
  assert.ok(!f.comment.body.includes('uten kodeendring'))
  assert.equal(f.comparisons.length, 1)
  const { request, ...params } = f.comparisons[0]
  assert.deepEqual(params, { owner: 'navikt', repo: 'test', basehead: other + '...' + sha, per_page: 3 })
  assert.equal(request.redirect, 'error')
  assert.ok(request.signal instanceof AbortSignal)
  assert.ok(f.comment.body.includes('**Endret av Dependenator** · `package.json`, `pnpm-lock.yaml` · [Se rettelsen](https://github.com/navikt/test/compare/' + other + '...' + sha + ')'))
  assert.doesNotMatch(f.comment.body, /invalid\.example|never display this/)
})

function workspace(patch) {
  const f = fixture({ initial: other })
  f.diff.files[0] = { ...file('pnpm-workspace.yaml'), additions: 1, deletions: 1, changes: 2, patch }
  // safe_outputs uses GitHub's web flow. The follow-up is a local commit-tree
  // by github-actions[bot], and does not have a GitHub web signature.
  f.diff.commits[0].committer = { id: 19864447, login: 'web-flow' }
  Object.assign(f.diff.commits[1], { committer: { ...bot }, commit: { verification: { verified: false } } })
  return f
}

const pin = '@@ -10,4 +10,4 @@\n blockExoticSubdeps: true\n overrides:\n-  jsdom: 29.1.1\n+  jsdom: 31.3.0\n # never display this'

test('one exact pnpm override and the generated lock count as a single correction', async () => {
  for (const patch of [pin, pin.replaceAll('jsdom:', '"jsdom":').replace('29.1.1', '"29.1.1"').replace('31.3.0', '"31.3.0"')]) {
    const f = workspace(patch)
    await f.invoke()
    assert.match(f.comment.body, /Endret av Dependenator\*\* · `jsdom` 29\.1\.1 → 31\.3\.0 · `pnpm-workspace\.yaml`, `pnpm-lock\.yaml`/)
    assert.ok(f.comment.body.includes('/compare/' + other + '...' + sha))
    assert.doesNotMatch(f.comment.body, /blockExoticSubdeps|never display this/)
  }
})

test('an ambiguous patch or a sensitive package yields only the verified filename list', async () => {
  for (const patch of [
    undefined, pin.replace('overrides:', 'other:'), pin.replace('+  jsdom:', '+  another:'),
    pin.replace('31.3.0', '^31.3.0'), pin.replace('31.3.0', '31.3.0 # secret'),
    pin.replaceAll('jsdom', 'secret-token'), pin.replaceAll('jsdom', '`[link](https://invalid.example)'),
    pin + '\n+  other: 2.0.0', pin + 'a'.repeat(4096),
  ]) {
    const f = workspace(patch)
    await f.invoke()
    assert.match(f.comment.body, /Endret av Dependenator\*\* · `pnpm-workspace\.yaml`, `pnpm-lock\.yaml`/)
    assert.doesNotMatch(f.comment.body, /jsdom|31\.3|invalid\.example|secret|never display this/)
  }
})

test('a workspace correction cannot claim a different lockfile or extra changes', async () => {
  for (const mutate of [d => d.files.push(file('code.ts')), d => { d.files[1].filename = 'package-lock.json' }]) {
    const f = workspace(pin)
    mutate(f.diff)
    await f.invoke()
    assert.match(f.comment.body, /Endringene kunne ikke bekreftes/)
  }
})

test('one formatter commit links only the fix after the dependency update', async () => {
  const initial = '2721888849b9d8a7b92788d2ff013aed6e6a1437'
  const head = '5bcf71202b53caea58dbbfc0f66d26e8c4e1236d'
  const repo = { owner: 'navikt', repo: 'esyfo-microfrontends' }
  const data = { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, base_commit: { sha: initial },
    merge_base_commit: { sha: initial }, commits: [fix(initial, head)], files: [file('packages/shared/src/fetch.ts')] }
  const result = await changeSummary({ github: { request: async () => ({ data }) }, repo, initial, head })
  assert.equal(result.state, 'changed')
  assert.equal(result.line, '**Endret av Dependenator** · `packages/shared/src/fetch.ts` · [Se rettelsen](https://github.com/navikt/esyfo-microfrontends/compare/' + initial + '...' + head + ')')
})

test('reports exactly one field across retries, including a late conflict and a conflicting agent claim', async () => {
  const f = fixture({ initial: other })
  f.comment.body = '- **Endret av Dependenator:** bogus\n' + f.comment.body.replace('Avventer validering.', '**Endret av Dependenator** · venter')
  let reads = 0
  f.github.rest.pulls.get = async () => ({ data: { ...f.pull, mergeable: ++reads < 3 } })
  for (const attempt of ['1', '2']) {
    f.env.GITHUB_RUN_ATTEMPT = attempt
    await f.invoke()
    assert.equal(f.comment.body.match(/Endret av Dependenator/g)?.length, 1)
    assert.match(f.comment.body, /har konflikt.*\n[\s\S]*pnpm-lock\.yaml/)
    assert.doesNotMatch(f.comment.body, /bogus/)
    assert.doesNotMatch(f.comment.body, /venter$/m)
    assert.ok(f.comment.body.endsWith('<!-- dependenator-head ' + other + ' -->'))
  }
})

test('untrusted filenames stay out of Markdown and the preview is bounded, with the lockfile visible', async () => {
  const f = fixture({ initial: other })
  f.diff.files.push(...['src/ok.ts', 'src/another.ts', 'src/a`](https://invalid.example)', '.env.dev',
    'src/private-key.json', 'src/\u202Eabc.ts', 'src/a\n<!-- marker -->', 'abc12345678901.ts', 's'.repeat(200)].map(file))
  await f.invoke()
  assert.match(f.comment.body, /11 filer, blant annet `package\.json`, `src\/ok\.ts`, `pnpm-lock\.yaml`/)
  assert.doesNotMatch(f.comment.body, /invalid\.example|\.env|private-key|abc|marker|ssssssssss|another\.ts/)
})

test('unknown or incomplete GitHub comparisons never attribute a fix to Dependenator', async () => {
  for (const mutate of [
    d => { d.status = 'diverged' }, d => { d.ahead_by = 3 }, d => { d.behind_by = 1 },
    d => { d.total_commits = 1 }, d => { d.commits[0].parents[0].sha = sha },
    d => { d.base_commit.sha = sha }, d => { d.merge_base_commit.sha = sha },
    d => { d.commits[1].parents.push({ sha: other }) }, d => { d.commits[1].author.id = 123 },
    d => { d.commits[0].author.login = 'maintainer' }, d => { d.commits[1].sha = 'f'.repeat(40) },
    d => { d.files.pop() }, d => { d.files[1].status = 'removed' }, d => { d.files[1].sha = 'bad' },
    d => { d.files.push(d.files[1]) }, d => { d.files[0].filename = null },
    d => { d.files.push(...Array.from({ length: 298 }, (_, i) => file(i + '.ts'))) },
    d => { d.headers = { link: 'https://invalid.example' } }, d => { d.truncated = true },
    d => { d.headers = { 'content-length': '4194305' } },
    d => { d.error = Error('invalid.example') },
  ]) {
    const f = fixture({ initial: other })
    mutate(f.diff)
    await f.invoke()
    assert.match(f.comment.body, /\*\*Endret av Dependenator\*\* · Endringene kunne ikke bekreftes/)
    assert.match(f.comment.body, /Gjennomgå endringene manuelt/)
    assert.doesNotMatch(f.comment.body, /invalid\.example|Se rettelsen|etter rettelsen|uten kodeendring|never display this/)
  }
})

test('a sensitive path gets a count only and the exact diff stays accessible', async () => {
  const f = fixture({ initial: other })
  Object.assign(f.diff, { total_commits: 1, ahead_by: 1, commits: [fix(other, sha)], files: [file('secret-key.json')] })
  await f.invoke()
  assert.match(f.comment.body, /1 fil \(filnavn skjult\) · \[Se rettelsen\]/)
  assert.doesNotMatch(f.comment.body, /secret-key/)
})

test('does not compare or credit a different validated head', async () => {
  const f = fixture({ initial: other })
  f.env.VALIDATED_HEAD = middle
  await f.invoke()
  assert.deepEqual(f.comparisons, [])
  assert.match(f.comment.body, /Commit ikke bekreftet/)
  assert.match(f.comment.body, /Endringene kunne ikke bekreftes/)
  assert.doesNotMatch(f.comment.body, /Se rettelsen/)
})

test('failed or missing results, wrong SHA or a manual verdict stay draft even after a retry', async () => {
  for (const changes of [{ BUILD_RESULT: 'failure' }, { SCAN_RESULT: '' }, { CHECKS_RESULT: 'failure' }, { SMOKE_RESULT: 'skipped' },
    { DEPLOY_RESULT: 'failure' }, { VALIDATED_HEAD: other }, { VALIDATION_RESULT: 'cancelled' }, {}]) {
    const f = fixture({ verdict: Object.keys(changes).length ? 'ready' : 'manual', draft: false })
    Object.assign(f.env, changes)
    await f.invoke()
    assert.deepEqual(f.writes, ['comment', 'draft'])
    assert.doesNotMatch(f.comment.body, /✅ \*\*Klar for review/)
    assert.match(f.comment.body, /Trenger manuell oppfølging|Valideringen er ufullstendig|Commit ikke bekreftet/)
  }
})

function failedScan() {
  const f = fixture({ draft: false })
  f.context.sha = 'c'.repeat(40)
  Object.assign(f.env, { PROFILE: 'gradle', GITHUB_RUN_ATTEMPT: '2', VALIDATION_RESULT: 'failure', SCAN_RESULT: 'failure' })
  const job = (revision, id) => ({
    name: `validate / Sammenlign CodeQL (${revision}, java-kotlin)`, id, run_id: 102, run_attempt: 2,
    head_sha: f.context.sha, status: 'completed', conclusion: 'failure', html_url: 'https://invalid.example/',
    steps: [{ name: 'Bygg testklasser for CodeQL', status: 'completed', conclusion: 'failure' }],
  })
  const base = job('base', 45)
  const head = job('head', 46)
  const data = { total_count: 2, jobs: [head, base] }
  const publisher = f.github.request
  const requests = []
  f.github.request = async (route, args) => {
    if (args.job_id) return publisher(route, args)
    requests.push([route, args])
    if (data.error) throw data.error
    return { data }
  }
  return { ...f, requests, data, base, head }
}

test('paired CodeQL failures link the two jobs in the current attempt and keep the PR in draft', async () => {
  const f = failedScan()
  await f.invoke()
  assert.deepEqual(f.requests, [['GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs',
    { ...f.context.repo, run_id: 102, attempt_number: 2, per_page: 100 }]])
  assert.deepEqual(f.writes, ['comment', 'draft'])
  const body = f.comment.body
  assert.match(body, /Valideringen er ufullstendig.*CodeQL-jobbene feilet/)
  assert.ok(body.includes('**Java/Kotlin** · [Felles stamfar](https://github.com/navikt/test/actions/runs/102/job/45) · [PR-commit](https://github.com/navikt/test/actions/runs/102/job/46)'))
  assert.match(body, /Begge stoppet under `\.\/gradlew testClasses`.*Kotlin-versjonen/)
  assert.match(body, /Feilene kan ha ulike årsaker/)
  assert.match(body, /Code Scanning \| ⚠️ feilet/)
  assert.doesNotMatch(body, /invalid[.]example|✅ \*\*Klar for review/)
  assert.ok(body.endsWith(`<!-- dependenator-head ${sha} -->`))

  Object.assign(f.env, { GITHUB_RUN_ATTEMPT: '3', VALIDATION_RESULT: 'success', SCAN_RESULT: 'success' })
  await f.invoke()
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.writes, ['comment', 'draft', 'comment', 'ready'])
  assert.doesNotMatch(f.comment.body, /CodeQL-jobbene feilet|testClasses|job\/45/)
})

test('each language needs its own failure pair, and the Gradle hint needs both failed steps', async () => {
  const f = failedScan()
  f.env.PROFILE = 'pnpm'
  f.head.steps[0].conclusion = 'success'
  for (const language of ['actions', 'javascript-typescript']) {
    for (const job of [f.base, f.head]) {
      f.data.jobs.push({ ...job, name: job.name.replace('java-kotlin', language), id: 100 + f.data.jobs.length })
    }
  }
  f.data.total_count = f.data.jobs.length
  await f.invoke()
  for (const label of ['Java/Kotlin', 'JavaScript/TypeScript', 'GitHub Actions']) assert.ok(f.comment.body.includes('**' + label + '**'))
  assert.doesNotMatch(f.comment.body, /testClasses|Kotlin-versjonen/)
})

test('incomplete, unrelated or ambiguous job data leaves the generic failure intact', async () => {
  for (const mutate of [
    f => { f.base.run_id++ }, f => { f.head.run_attempt-- }, f => { f.head.head_sha = sha },
    f => { f.base.id = f.head.id }, f => { f.head.id = '99) [url](https://invalid.example/' },
    f => { f.base.status = 'in_progress' }, f => { f.head.conclusion = 'cancelled' }, f => { f.base.conclusion = 'success' },
    f => { f.base.name = f.base.name.replace('java-kotlin', 'actions') }, f => { f.head.name += ' invalid.example' },
    f => { f.data.total_count++ }, f => { f.data.jobs.push(f.base); f.data.total_count++ },
    f => { f.data.error = Error('invalid.example') },
  ]) {
    const f = failedScan()
    mutate(f)
    await f.invoke()
    assert.deepEqual(f.writes, ['comment', 'draft'])
    assert.match(f.comment.body, /Valideringen er ufullstendig.*Åpne kjøringen/)
    assert.doesNotMatch(f.comment.body, /CodeQL-jobbene feilet|invalid[.]example|testClasses/)
  }
})

test('an unconfirmed PR commit never gets a CodeQL comparison', async () => {
  const f = failedScan()
  f.env.VALIDATED_HEAD = other
  await f.invoke()
  assert.deepEqual(f.requests, [])
  assert.match(f.comment.body, /Commit ikke bekreftet/)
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
  assert.match(result.body, /Test av kjørende app \| — ikke kjørt/)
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
  assert.match(f.comment.body, /Publiserte PR-sjekker og statuser \| ⏳ PR-CI venter på godkjenning/)
  assert.doesNotMatch(f.comment.body, /<details>|Ingen registrerte feil|✅ \*\*Klar for review/)
  assert.match(f.comment.body, /^- Kontroll av publiserte GitHub-sjekker og statuser: bestått$/m)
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

test('a later failed assessment on the current commit blocks a stale promotion', async () => {
  for (const [run, head, initial, late, expected] of [
    ['101', '', sha, false, []], ['101', sha, other, false, []], ['101', sha, other, true, ['comment']],
    ['99', sha, sha, false, ['comment', 'ready']], ['101', other, other, false, ['comment', 'ready']],
  ]) {
    const f = fixture()
    const stop = `<!-- dependenator-uten-analyse ${run}${head ? ' ' + head : ''} -->\nManuell oppfølging.\n<!-- dependenator-head ${initial} -->`
    f.github.paginate = async () => late && !f.writes.length ? [] : [{ ...f.comment, id: 23, body: stop }]
    await f.invoke()
    assert.deepEqual(f.writes, expected)
  }
})

test('links only to one waiting PR run for the expected head, using the repository URL', async () => {
  for (const [rows, linked] of [
    [[{ event: 'pull_request', id: 234, head_sha: sha, conclusion: 'action_required', html_url: 'https://invalid.example/' }], true],
    [[{ event: 'pull_request', id: 234, head_sha: other, conclusion: 'action_required' }], false],
    [[{ event: 'pull_request', id: 234, head_sha: sha, conclusion: 'action_required' }, { event: 'pull_request' }], false],
  ]) {
    const f = fixture({ initial: other })
    f.github.rest.actions.listWorkflowRunsForRepo = async () => ({ data: { workflow_runs: rows } })
    await f.invoke()
    assert.equal(f.comment.body.includes('[kjøringen i Actions](https://github.com/navikt/test/actions/runs/234)'), linked)
    assert.doesNotMatch(f.comment.body, /invalid[.]example/)
  }
})

const { refresh } = require('./stale')

function moved({ initial = sha, head = other } = {}) {
  const f = fixture({ initial, head })
  f.pull.head.sha = head
  f.analysisRun.status = 'completed'
  f.github.paginate = async () => [structuredClone(f.comment)]
  f.refresh = () => refresh({ github: f.github, ...f.context.repo, pull_number: 17 }, f.pull, f.context.payload.repository)
  return f
}

test('warn in the existing assessment after a rebase, preserving the handoff and last line', async () => {
  const f = moved()
  const original = f.comment.body
  await f.refresh()
  assert.match(f.comment.body, /Vurderingen gjelder en eldre commit/)
  assert.ok(f.comment.body.endsWith(original))
  assert.ok(assessment(f.comment, f.pull, f.env, f.context.payload.repository))
  await f.refresh()
  assert.deepEqual(f.writes, ['comment'])
  f.pull.head.sha = 'c'.repeat(40)
  await f.refresh()
  assert.equal(f.comment.body.match(/dependenator-stale/g).length, 1)
  assert.ok(f.comment.body.includes('cccccccccccc'))
  f.pull.head.sha = sha
  await f.refresh()
  assert.equal(f.comment.body, original)
})

test('the final tested commit takes precedence over the initial commit, including a lockfile push', async () => {
  const f = moved({ initial: other, head: sha })
  await f.refresh()
  assert.deepEqual(f.writes, [])
  f.pull.head.sha = other
  await f.refresh()
  assert.match(f.comment.body, /Resultatet under gjelder .aaaaaaaaaaaa/)
})

test('manual reports use the final CI marker and retain the last line', async () => {
  const f = moved({ initial: other, head: sha })
  f.comment.body = f.comment.body.replace('<!-- dependency-validation 100 ' + sha + ' ready -->', '<!-- dependenator-ci 100 ' + sha + ' -->')
  await f.refresh()
  assert.deepEqual(f.writes, [])
  f.pull.head.sha = other
  await f.refresh()
  assert.ok(f.comment.body.endsWith('<!-- dependenator-head ' + other + ' -->'))
  assert.deepEqual(f.writes, ['comment'])
})

test('skip ambiguous, foreign or concurrently changed assessments', async () => {
  for (const change of [
    f => { f.comment.performed_via_github_app.id++ },
    f => { f.comment.issue_url += '0' },
    f => { f.analysisRun.status = 'in_progress' },
    f => { f.comment.body = '<!-- dependency-validation 105 ' + sha + ' ready -->\n' + f.comment.body },
    f => { f.github.rest.pulls.get = async () => ({ data: { ...f.pull, state: 'closed' } }) },
    f => { f.github.rest.issues.getComment = async () => ({ data: { ...f.comment, body: 'new report' } }) },
  ]) {
    const f = moved()
    change(f)
    await f.refresh()
    assert.deepEqual(f.writes, [])
  }
  const f = moved()
  f.job.name = 'other'
  await assert.rejects(f.refresh(), /bekrefte jobben/)
  assert.deepEqual(f.writes, [])
})
