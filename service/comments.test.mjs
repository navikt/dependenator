import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { publish } from './comments.mjs'
import { report } from '../actions/dependency-validation-report/report.js'

const sha = 'a'.repeat(40), release = 'c'.repeat(40)
const issue = 'https://api.github.com/repos/navikt/test/issues/17'
const repository = { name: 'navikt/test', branch: 'main', id: '23' }
const config = { slug: 'dep-test', botId: '77', appId: '88' }
const identity = { user: { id: 77, login: 'dep-test[bot]' }, performed_via_github_app: { id: 88 }, issue_url: issue }
const ready = '**Vurdering:** Klar for review etter grønn validering.'
const digest = data => 'sha256:' + createHash('sha256').update(data).digest('hex')

function fixture() {
  const claims = { run_id: '101', run_attempt: '1', job_workflow_sha: release, sha }
  const step = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion })
  const jobs = ['Kontroller PR og velg analyser', 'Bygg og test', 'Vurder valideringen']
    .map(name => ({ name: 'validate / ' + name, status: 'completed', conclusion: 'success', head_sha: sha, run_id: 101 }))
  jobs[1].steps = [step('Bygg og test den validerte PR-committen'), step('Start demoserveren og sjekk beredskap og skjema', 'skipped')]
  jobs[2].steps = [step('Kontroller CodeQL-resultat og åpne varsler på PR-en'),
    step('Kontroller publiserte sjekker og statuser på PR-committen'), step('Bekreft at PR-en fortsatt har samme head')]
  const run = { display_title: 'Avhengighetskontroll #17 · ' + sha + ' · 100', created_at: '2026-12-16T04:04:01Z',
    referenced_workflows: [{ sha: release, path: 'navikt/dependenator/.github/workflows/dependency-validation.yaml@' + release }] }
  const pull = { number: 17, user: { login: 'dependabot[bot]', id: 49699333 }, state: 'open', draft: true, node_id: 'test',
    head: { ref: 'dependabot/npm/lib', repo: { id: 23, full_name: repository.name }, sha }, base: { ref: 'main', repo: { id: 23, full_name: repository.name } },
    mergeable: true, issue_url: issue }
  const source = { id: 100, event: 'workflow_dispatch', head_repository: { id: 23 }, head_sha: sha,
    path: '.github/workflows/dependenator.lock.yml', head_branch: 'main' }
  const original = ['agent', 'detection', 'package_guard', 'head_guard', 'safe_outputs', 'app_review']
    .map(name => ({ name, id: 42, run_id: 100, run_attempt: 1, head_sha: sha,
      status: 'completed', conclusion: 'success', started_at: '2026-12-16T04:00:00Z', completed_at: '2026-12-16T04:02:00Z' }))
  const data = { number: '17', analysis: '100', initial: 'b'.repeat(40), head: sha, body: 'Ktor er oppdatert.\n\n' + ready }
  const review = Buffer.from(JSON.stringify(data))
  const artifact = { name: 'dependenator-review.json', created_at: '2026-12-16T04:01:00Z', expired: false, digest: digest(review) }
  const comments = [], writes = [], later = [], approvals = []
  const f = { run, jobs, source, original, review, artifact, pull, comments, writes, claims, later, approvals }
  f.set = changes => {
    f.review = Buffer.from(JSON.stringify({ ...data, ...changes }))
    artifact.digest = digest(f.review)
  }
  async function request(method, url, payload) {
    assert.ok(url.startsWith('/repos/navikt/test/'))
    if (method === 'GET') {
      if (url.endsWith('/pulls/17')) return structuredClone(pull)
      if (url.endsWith('/actions/runs/100')) return source
      if (url.endsWith('/attempts/1/jobs?per_page=100')) return { total_count: original.length, jobs: original }
      if (url.endsWith('/artifacts?name=dependenator-review.json')) return { total_count: 1, artifacts: [artifact] }
      if (url.includes('/actions/workflows/')) return { total_count: later.length, workflow_runs: later }
      if (url.includes('status=action_required')) {
        f.beforeWrite?.()
        return { workflow_runs: approvals }
      }
      if (url.includes('/issues/17/comments?')) return comments
      if (url.endsWith('/issues/comments/33')) return comments.find(c => c.id === 33)
    }
    assert.equal(url, '/repos/navikt/test/issues/' + (method === 'POST' ? '17/comments' : 'comments/33'))
    writes.push(method)
    const saved = { ...identity, id: 33, ...payload }
    if (method === 'POST') comments.push(saved)
    else comments[comments.findIndex(c => c.id === 33)] = saved
    return saved
  }
  f.invoke = () => publish({ config, repository, run, claims, jobs, request, review: f.review })
  return f
}

test('En samlet kommentar inneholder hele vurderingen og valideringen og oppdateres på samme ID', async () => {
  const f = fixture()
  f.approvals.push({ event: 'pull_request' })
  assert.equal((await f.invoke()).status, 'created')
  const body = f.comments[0].body
  for (const text of ['Klar for review', 'Ktor er oppdatert.', '### Validering', 'Bygg og tester: bestått',
    'Code Scanning: bestått', 'PR-CI venter', '/actions/runs/100', '/actions/runs/101/attempts/1']) assert.ok(body.includes(text), text)
  assert.doesNotMatch(body, /#issuecomment-|gh-aw-execution/)
  assert.equal((await f.invoke()).status, 'unchanged')
  f.claims.run_attempt = '2'
  f.jobs[2].conclusion = 'failure'
  f.jobs[2].steps[1].conclusion = 'failure'
  assert.equal((await f.invoke()).status, 'updated')
  assert.match(f.comments[0].body, /Trenger oppfølging/)
  assert.match(f.comments[0].body, /statuser: feilet/)
  assert.deepEqual(f.writes, ['POST', 'PATCH'])
  assert.equal(f.comments.length, 1)
  assert.equal(f.comments[0].id, 33)
})

test('Rapportjobben bekrefter appens resultat før draft endres og skriver ingen kommentar', async () => {
  const f = fixture()
  await f.invoke()
  const github = { paginate: async () => f.comments, rest: {
    pulls: { get: async () => ({ data: f.pull }) }, actions: { getWorkflowRun: async () => ({ data: f.source }) },
    issues: { listComments() {}, getComment: async () => ({ data: f.comments[0] }) },
  }, graphql: async mutation => { assert.match(mutation, /markPullRequestReadyForReview/); f.pull.draft = false } }
  const context = { repo: { owner: 'navikt', repo: 'test' }, runId: 101, eventName: 'workflow_dispatch', ref: 'refs/heads/main',
    payload: { repository: { full_name: repository.name, default_branch: 'main', id: 23 } } }
  const env = { DEPENDENATOR_COMMENTS: '88:77:dep-test', COMMENT_ID: 'app', PR_NUMBER: '17', EXPECTED_HEAD: sha,
    ANALYSIS_RUN: '100', GITHUB_RUN_ATTEMPT: '1', PROFILE: 'gradle', VALIDATED_HEAD: sha, VALIDATION_RESULT: 'success',
    BUILD_RESULT: 'success', CHECKS_RESULT: 'success', SCAN_RESULT: 'success', SMOKE_RESULT: 'skipped', DEPLOY_RESULT: 'skipped' }
  await report({ github, context, env, info: assert.fail })
  assert.equal(f.pull.draft, false)
  assert.deepEqual(f.writes, ['POST'])
})

test('Feil kilde, endret tekst, ukjente markører eller feil commit stoppes før skriving', async () => {
  for (const change of [
    f => { f.pull.head.repo.id++ }, f => { f.pull.user.id++ }, f => { f.original[1].conclusion = 'failure' },
    f => { f.original[5].run_id++ }, f => { f.source.head_branch = 'topic' },
    f => { f.artifact.expired = true }, f => { f.artifact.created_at = '2026-12-16T04:04:00Z' },
    f => { f.review = Buffer.from('other') }, f => { f.jobs.pop() }, f => { f.set({ head: release }) },
    f => { f.set({ number: '19' }) }, f => { f.set({ analysis: '123' }) },
    f => { f.set({ body: '<!-- dependency-validation-result 2 3 -->' }) },
    f => { f.run.referenced_workflows[0].sha = sha }, f => { f.run.display_title += 'x' },
  ]) {
    const f = fixture()
    change(f)
    await assert.rejects(f.invoke())
    assert.deepEqual(f.writes, [])
  }
})

test('Uten en entydig positiv vurdering blir det manuell oppfølging', async () => {
  const f = fixture()
  f.set({ body: ready + '\n' + ready })
  await f.invoke()
  assert.match(f.comments[0].body, /Trenger oppfølging/)
  assert.match(f.comments[0].body, /manual -->/)
})

test('Flyttet head, nyere bestilling eller nyere kommentar stopper forsinket publisering', async () => {
  for (const change of [
    f => { f.beforeWrite = () => { f.pull.head.sha = release } },
    f => { f.later.push({ id: 111, display_title: f.run.display_title.replace(' · 100', ' · 110') }) },
    f => { f.comments.push({ ...identity, id: 33, body: '<!-- dependenator-status 100 102 1 -->\nNy' }) },
  ]) {
    const f = fixture()
    change(f)
    assert.equal((await f.invoke()).status, 'outdated')
    assert.deepEqual(f.writes, [])
  }
})
