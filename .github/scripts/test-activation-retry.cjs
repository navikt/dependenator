const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { test } = require('node:test')
const { Script } = require('node:vm')
const { selectDependenatorCandidate } = require('../../actions/automerge/automerge')

const source = execFileSync('ruby', ['-ryaml', '-e',
  'puts YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).dig("jobs","finalize","steps",0,"with","script")',
  path.join(__dirname, '../workflows/shared/dependenator.md')], { encoding: 'utf8' })
const script = new Script('(async () => {\n' + source + '\n})()')
const sha = 'a'.repeat(40)
const actions = { login: 'github-actions[bot]', id: 41898282 }
const time = '2026-01-01T01:02:03Z'

function fixture() {
  const repository = { id: 17, full_name: 'org/app', default_branch: 'main' }
  const pr = { number: 9, user: { login: 'dependabot[bot]' }, state: 'open', draft: true,
    head: { ref: 'dependabot/npm_and_yarn/demo', sha, repo: repository }, base: { ref: 'main', repo: repository },
    issue_url: 'https://api.github.com/repos/org/app/issues/9', mergeable: true, labels: [] }
  const commit = { sha, author: pr.user, committer: { login: 'web-flow' }, commit: { message: 'Upgrade', verification: { verified: true } } }
  const run = { id: 70, actor: actions, triggering_actor: actions, event: 'workflow_dispatch', run_attempt: 1, status: 'completed',
    conclusion: 'failure', head_repository: repository, head_branch: 'main', head_sha: 'b'.repeat(40),
    path: '.github/workflows/dependenator.lock.yml' }
  const jobs = ['validated', 'activation', 'agent', 'finalize'].map((name, i) => ({
    name, id: i + 1, run_id: 70, run_attempt: 1, head_sha: run.head_sha, status: 'completed',
    conclusion: ['success', 'failure', 'skipped', 'success'][i], started_at: time, completed_at: time,
  }))
  jobs[1].steps = [{ name: 'Upload info artifact', conclusion: 'failure' }]
  const annotations = [{ annotation_level: 'failure', message: 'getaddrinfo EAI_AGAIN example.test' }]
  const comments = [], dispatched = [], logs = []
  const bot = { user: actions, performed_via_github_app: { id: 15368 }, issue_url: pr.issue_url, created_at: time, updated_at: time }
  const github = { paginate: fn => fn(), rest: {
    issues: {
      listComments: () => comments,
      createComment: ({ body }) => comments.push({ ...bot, id: 50, body }),
      getComment: ({ comment_id }) => ({ data: comments.find(c => c.id === comment_id) }),
      updateComment: ({ comment_id, body }) => ({ data: Object.assign(comments.find(c => c.id === comment_id), { body }) }),
      deleteComment: ({ comment_id }) => { assert.equal(comment_id, 50); comments.shift() },
      addLabels: () => { pr.labels = [{ name: 'dependenator' }] },
    },
    pulls: { list: () => [pr], get: () => ({ data: pr }), listCommits: () => [commit],
      listFiles: () => [{ filename: 'package.json' }], listReviews: () => [] },
    repos: { getContent: () => { throw Object.assign(Error(), { status: 404 }) },
      getCombinedStatusForRef: () => ({ data: { total_count: 0 } }),
      listActivities: () => ({ data: [{ ref: 'refs/heads/' + pr.head.ref, after: sha, actor: pr.user, activity_type: 'branch_creation' }] }) },
    checks: { listForRef: () => [], listAnnotations: ({ check_run_id }) => {
      assert.equal(check_run_id, 2)
      return { data: annotations }
    } },
    actions: { getWorkflowRun: () => ({ data: run }), listWorkflowRunsForRepo: () => [],
      listJobsForWorkflowRun: () => ({ data: { jobs, total_count: jobs.length } }),
      createWorkflowDispatch: ({ inputs }) => { dispatched.push(inputs) } },
  } }
  const context = { eventName: 'workflow_dispatch', runId: 70, actor: actions.login,
    ref: 'refs/heads/main', repo: { owner: 'org', repo: 'app' }, payload: { repository, inputs: { 'pr-number': '9' } } }
  const env = { CI_START: 'automatic', NUMBER: '9', GITHUB_RUN_ATTEMPT: '1', GITHUB_SERVER_URL: 'https://github.com',
    ACTIVATION_RESULT: 'failure', AGENT_RESULT: 'skipped', NIGHT_RESULT: 'skipped', VALIDATED_SHA: sha }
  const finalize = () => script.runInNewContext({ context, github, process: { env } })
  async function select(inputs, overrides = {}) {
    const outputs = {}
    const core = { info: text => logs.push(text), warning: assert.fail, setFailed: text => { outputs.error = text },
      setOutput: (key, value) => { outputs[key] = value } }
    context.payload.inputs = inputs
    context.runId = inputs ? 72 : 71
    context.eventName = inputs ? 'workflow_dispatch' : 'schedule'
    await selectDependenatorCandidate({ context, github, core, requested: inputs?.['pr-number'], instruction: inputs?.instruction,
      defaultBranch: 'main', workflowFile: 'dependenator.lock.yml', allowQueue: true, ...overrides })
    return outputs
  }
  return { context, env, comments, dispatched, logs, finalize, select, pr, commit, jobs, run, annotations, github, bot }
}

async function queued() {
  const f = fixture()
  await f.finalize()
  await f.select()
  assert.deepEqual(f.dispatched, [{ 'pr-number': '9', retry: '70:50:' + sha }])
  assert.doesNotMatch(JSON.stringify([f.logs, f.comments]), /example\.test/)
  return f
}

test('en dokumentert DNS-feil bruker én planlagt plass og forbrukes før agentstart', async () => {
  const f = await queued()
  assert.equal((await f.select(f.dispatched[0])).head_sha, sha)
  assert.equal((await f.select(f.dispatched[0])).pr_number, undefined)
  await f.finalize()
  assert.equal(f.comments.length, 1)
  assert.match(f.comments[0].body, /Manuell oppfølging/)
  await f.select()
  assert.equal(f.dispatched.length, 1)
})

test('en patch med grønn CI trenger fremdeles ny vurdering så lenge den står som utkast', async () => {
  for (const greenBeforeQueue of [true, false]) {
    const f = fixture()
    f.commit.commit.message = [
      'Upgrade', '---', 'updated-dependencies:', '- dependency-name: demo',
      '  dependency-version: 2.1.1', '  update-type: version-update:semver-patch', '...',
    ].join('\n')
    const check = { name: 'Build', status: 'completed', conclusion: 'failure' }
    f.github.rest.checks.listForRef = () => [check]
    await f.finalize()
    if (greenBeforeQueue) check.conclusion = 'success'
    await f.select()
    assert.deepEqual(f.dispatched, [{ 'pr-number': '9', retry: '70:50:' + sha }])
    check.conclusion = 'success'
    f.pr.draft = false
    assert.equal((await f.select(f.dispatched[0])).pr_number, undefined)
    f.pr.draft = true
    assert.equal((await f.select(f.dispatched[0])).head_sha, sha)
  }
})

test('bare avgrensede nettverksfeil under artefaktopplasting gir ny vurdering', async () => {
  const cases = [
    ['read ECONNRESET', true], ['write ETIMEDOUT', true],
    ['connect ETIMEDOUT 192.0.2.8:443', true], ['connect ECONNRESET 2001:db8::1:443', true],
    ['connect ETIMEDOUT 192.0.2.8:80', false], ['connect ETIMEDOUT arbitrary:443', false],
    ['upload timed out', false], ['read ECONNRESET rejected by policy', false],
    ['getaddrinfo EAI_AGAIN example.test\nerror', false], ['getaddrinfo ENOTFOUND example.test', false],
  ]
  for (const [message, expected] of cases) {
    const f = fixture()
    f.jobs[1].steps[0].name = 'Upload activation artifact'
    f.annotations[0].message = message
    await f.finalize()
    await f.select()
    assert.equal(f.dispatched.length, Number(expected), message)
  }
})

test('bare en bekreftet ny kommentar erstatter den reserverte meldingen', async () => {
  const f = await queued()
  await f.select(f.dispatched[0])
  Object.assign(f.env, { ACTIVATION_RESULT: 'success', AGENT_RESULT: 'success', NIGHT_RESULT: 'success' })
  await f.finalize()
  assert.equal(f.comments[0].id, 50)
  const meta = { version: 1, repository: 'org/app', repo_id: '17', run_id: '72', run_attempt: '1',
    aw_workflow_id: 'dependenator', publishing_job: { key: 'safe_outputs', check_run_id: '88' } }
  const analysis = { ...f.bot, id: 51, body: '<!-- gh-aw-execution: ' + JSON.stringify(meta) +
    ' -->\n<!-- dependency-validation 72 ' + sha + ' ready -->\n<!-- dependenator-head ' + sha + ' -->' }
  f.comments.push(analysis)
  await f.finalize()
  assert.deepEqual(f.comments, [analysis])
})

test('ingen ny sjanse ved betalt jobb, manuelt oppdrag, feil i regler eller usikkert opphav', async () => {
  for (const mutate of [
    f => { f.env.AGENT_RESULT = 'failure' }, f => { f.env.ACTIVATION_RESULT = 'success' },
    f => { f.context.payload.inputs.instruction = 'Sjekk' }, f => { f.context.actor = 'someone' },
    f => { f.run.head_branch = 'elsewhere' }, f => { f.run.head_repository = { id: 42 } },
    f => { f.run.run_attempt = 2 }, f => { f.run.path = '.github/workflows/other.yml' },
    f => { f.run.triggering_actor = { id: 1 } }, f => { f.jobs.push({ name: 'policy', conclusion: 'failure' }) },
    f => { f.jobs[1].steps[0].name = 'Policy' }, f => { f.jobs[1].steps.push({ conclusion: 'failure' }) },
    f => { f.jobs[2].conclusion = 'success' }, f => { f.jobs[3].started_at = '2026-01-02T00:00:00Z' },
    f => { f.annotations[0].message = 'policy error: getaddrinfo EAI_AGAIN test' },
    f => { f.github.rest.checks.listAnnotations = () => { throw Error('private') } },
    f => { f.bot.performed_via_github_app = { id: 4 } }, f => { f.bot.updated_at = 'changed' },
  ]) {
    const f = fixture()
    mutate(f)
    await f.finalize()
    await f.select()
    assert.deepEqual(f.dispatched, [], String(mutate))
    assert.doesNotMatch(f.logs.join(' '), /private/)
  }
})

test('et nytt forsøk krever samme PR, head, bevis og en aktiv nattjobb', async () => {
  const f = await queued()
  const [request] = f.dispatched
  assert.equal((await f.select(request, { allowQueue: false })).pr_number, undefined)
  assert.equal((await f.select({ ...request, instruction: 'Ny instruks' })).pr_number, undefined)
  assert.equal((await f.select({ ...request, retry: '70:51:' + sha })).pr_number, undefined)
  assert.equal((await f.select({ 'pr-number': '9' })).pr_number, undefined)
  f.context.actor = 'someone'
  assert.equal((await f.select(request)).pr_number, undefined)
  f.context.actor = actions.login
  f.jobs[2].conclusion = 'failure'
  assert.equal((await f.select(request)).pr_number, undefined)
  f.jobs[2].conclusion = 'skipped'
  f.pr.head.sha = 'c'.repeat(40)
  assert.equal((await f.select(request)).pr_number, undefined)
  assert.equal(f.comments.length, 1)
  assert.match(f.comments[0].body, /dependenator-aktivering/)
})

test('et nytt innslag i historikken eller endring før reservasjon stopper vurderingen', async () => {
  for (const mutate of [
    f => { f.comments.unshift({ ...f.comments[0], id: 49 }) },
    f => { f.comments[0].issue_url = 'https://api.github.com/repos/org/app/issues/88' },
    f => { f.comments[0].body = f.comments[0].body.replace('aktivering 17 9', 'aktivering 17 8') },
    f => { f.comments[0].body = f.comments[0].body.replace('aktivering 17 9', 'aktivering 42 9') },
    f => {
      let reads = 0
      f.github.rest.pulls.get = () => ({ data: ++reads > 1 ? { ...f.pr, state: 'closed' } : f.pr })
    },
  ]) {
    const f = await queued()
    mutate(f)
    assert.equal((await f.select(f.dispatched[0])).pr_number, undefined, String(mutate))
    assert.match(f.comments.at(-1).body, /dependenator-aktivering/)
  }
})
