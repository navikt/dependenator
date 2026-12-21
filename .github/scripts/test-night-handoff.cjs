const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { test } = require('node:test')
const { Script } = require('node:vm')

const filename = path.join(__dirname, '../workflows/shared/dependenator.md')
const source = execFileSync('ruby', ['-ryaml', '-e',
  'puts YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).fetch("jobs").fetch("night_validation").fetch("steps")[0].fetch("with").fetch("script")', filename], { encoding: 'utf8' })
const script = new Script('(async () => {\n' + source + '\n})()')
const initial = '1'.repeat(40)
const pushed = '2'.repeat(40)
const final = '3'.repeat(40)
const ready = '**Vurdering:** Klar for review etter grønn validering.'

function setup() {
  const env = { NUMBER: '9', INITIAL: initial, PUSHED: '', FINAL: '', TREE: '', LOCK_RESULT: 'skipped',
    GUARDS_OK: 'true', PUSH_REQUESTED: 'false', PUSH_FAILURES: '0',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_SERVER_URL: 'https://github.com' }
  const ref = { id: 17, default_branch: 'main' }
  const context = { repo: { owner: 'org', repo: 'app' }, runId: 70, eventName: 'workflow_dispatch',
    ref: 'refs/heads/main', payload: { repository: ref } }
  const pr = { state: 'open', draft: true, user: { login: 'dependabot[bot]' },
    base: { ref: 'main', repo: ref }, head: { ref: 'dependabot/example', repo: ref, sha: initial } }
  const meta = { version: 1, repo_id: '17', repository: 'org/app', run_id: '70', run_attempt: '1',
    aw_workflow_id: 'dependenator', publishing_job: { key: 'safe_outputs', check_run_id: '88' } }
  const analysis = { id: 11, user: { id: 41898282, login: 'github-actions[bot]' },
    body: ['Ingen kodeendring trengs. Oppdatert API brukes ikke.', ready, '<!-- gh-aw-execution: ' + JSON.stringify(meta) + ' -->'].join('\n') }
  const comments = [analysis]
  const writes = []
  const dispatches = []
  const runs = []
  let read = 0
  const api = {
    pulls: { get: async () => { read++; return { data: pr } } },
    issues: {
      listComments() {},
      updateComment: async ({ comment_id, body }) => { comments.find(c => c.id === comment_id).body = body; writes.push('edit') },
      createComment: async ({ body }) => { comments.push({ user: analysis.user, body }); writes.push('new') },
      addLabels: async () => { writes.push('label') }
    },
    actions: {
      listWorkflowRuns() {}, getWorkflowRun: async () => ({ data: { created_at: '2026-12-04T03:00:00Z' } }),
      createWorkflowDispatch: async req => { dispatches.push(req); writes.push('dispatch') }
    }
  }
  const github = { rest: api, paginate: async (action) => action === api.issues.listComments ? comments : runs }
  return { env, context, pr, analysis, comments, writes, dispatches, runs, api, reads: () => read,
    run: () => script.runInNewContext({ context, github, core: { notice() {} }, process: { env } }) }
}

test('en uendret major får en validering på vurdert head og én kommentar', async () => {
  const f = setup()
  await f.run()
  assert.deepEqual(f.writes, ['edit', 'label', 'dispatch'])
  const {workflow_id, ref, inputs} = f.dispatches[0]
  assert.equal(workflow_id, 'dependency-validation.yaml')
  assert.equal(ref, 'main')
  assert.deepEqual({...inputs}, { 'pr-number': '9', 'head-sha': initial, 'analysis-run': '70', 'comment-id': '11' })
  assert.match(f.analysis.body, /Ingen kodeendring trengs/)
  assert.match(f.analysis.body, /Endret av Dependenator\*\* · Ingen endringer i denne vurderingen\./)
  assert.ok(f.analysis.body.includes('<!-- dependency-validation 70 ' + initial + ' ready -->'))
  assert.ok(f.analysis.body.endsWith('<!-- dependenator-head ' + initial + ' -->'))
})

test('en endret major valideres først på siste lockfilcommit', async () => {
  const f = setup()
  Object.assign(f.env, { PUSH_REQUESTED: 'true', PUSHED: pushed, FINAL: final, TREE: '4'.repeat(40), LOCK_RESULT: 'success' })
  f.pr.head.sha = final
  f.analysis.body += '\n- **Endret av Dependenator:** Fabrikkert filnavn'
  await f.run()
  assert.equal(f.dispatches[0].inputs['head-sha'], final)
  assert.equal(f.analysis.body.match(/Endret av Dependenator/g).length, 1)
  assert.ok(f.analysis.body.includes('/compare/' + initial + '...' + final))
  assert.doesNotMatch(f.analysis.body, /Fabrikkert filnavn/)
  assert.ok(f.analysis.body.endsWith('<!-- dependenator-head ' + initial + ' -->'))
})

test('manglende eller motstridende vurdering beholder manuell oppfølging', async () => {
  for (const verdict of ['', '**Vurdering:** Trenger manuell oppfølging.', ready + '\n' + ready]) {
    const f = setup()
    f.analysis.body = f.analysis.body.replace(ready, verdict)
    await f.run()
    assert.ok(f.analysis.body.includes('<!-- dependency-validation 70 ' + initial + ' manual -->'))
  }
})

test('feil i kontroll, push eller lockfil stopper validering', async () => {
  for (const change of [{ GUARDS_OK: 'false' }, { PUSH_REQUESTED: 'true' }, { PUSH_FAILURES: '1' }, { PUSHED: pushed, TREE: final, LOCK_RESULT: 'failure' }]) {
    const f = setup(); Object.assign(f.env, change); f.pr.head.sha = f.env.PUSHED || initial
    await f.run()
    assert.deepEqual(f.writes, ['edit'])
    assert.ok(f.analysis.body.includes('Trenger manuell oppfølging'))
    assert.ok(!f.analysis.body.includes('<!-- dependency-validation '))
    // Velgeren tar ikke samme head igjen etter en feilet analyse.
    assert.ok(f.analysis.body.endsWith('<!-- dependenator-head ' + initial + ' -->'))
  }
})

test('en feilet analyse beholder ikke agentens egne overleveringsmarkører', async () => {
  const f = setup(); f.env.GUARDS_OK = 'false'
  f.analysis.body += '\n<!-- dependency-validation 1 ' + final + ' ready -->\n<!-- dependenator-head ' + final + ' -->'
  await f.run()
  assert.ok(!f.analysis.body.includes('<!-- dependency-validation '))
  assert.ok(!f.analysis.body.includes(final))
  assert.ok(f.analysis.body.endsWith('<!-- dependenator-head ' + initial + ' -->'))
})

test('annen forfatter, manglende bevis og feil kjøring gir ingen bestilling', async () => {
  for (const mutate of [
    f => { f.analysis.user.id = 42 }, f => { f.analysis.body = ready },
    f => { f.analysis.body = f.analysis.body.replace('"run_id":"70"', '"run_id":"69"') },
  ]) {
    const f = setup(); mutate(f); await f.run()
    assert.deepEqual(f.writes, ['new'])
    assert.ok(f.comments.at(-1).body.endsWith('<!-- dependenator-head ' + initial + ' -->'))
  }
})

test('oppdatert branch før håndoverførerens siste oppslag får aldri en bestilling', async () => {
  const f = setup()
  const get = f.api.pulls.get
  f.api.pulls.get = async () => { if (f.reads() === 3) f.pr.head.sha = final; return get() }
  await f.run()
  assert.equal(f.dispatches.length, 0)
})

test('nytt forsøk gjenbruker en bestilling med samme navn på samme branch', async () => {
  const f = setup()
  await f.run()
  f.env.GITHUB_RUN_ATTEMPT = '2'
  f.runs.push({display_title: 'Avhengighetskontroll #9 · ' + initial + ' · 70'})
  const original = f.analysis.body
  await f.run()
  assert.equal(f.dispatches.length, 1)
  assert.equal(f.analysis.body, original)
})

test('en avvist bestilling forklares i samme kommentar med mulighet for nytt forsøk', async () => {
  const f = setup()
  const dispatch = f.api.actions.createWorkflowDispatch
  f.api.actions.createWorkflowDispatch = async () => { throw Object.assign(new Error('Unavailable workflow'), { status: 404 }) }
  await assert.rejects(f.run, /Unavailable workflow/)
  assert.match(f.analysis.body, /Valideringen kunne ikke bestilles/)
  assert.equal(f.comments.length, 1)
  f.api.actions.createWorkflowDispatch = dispatch
  f.env.GITHUB_RUN_ATTEMPT = '2'
  await f.run()
  assert.equal(f.dispatches.length, 1)
  assert.doesNotMatch(f.analysis.body, /kunne ikke bestilles/)
})

test('draft-jobben har rettighetene GitHub krever og kjører aldri PR-kode', () => {
  const ruby = 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).fetch("jobs").fetch("validated"))'
  const draft = JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', ruby, filename], { encoding: 'utf8' }))
  assert.deepEqual(draft.permissions, { contents: 'write', 'pull-requests': 'write' })
  assert.ok(draft.steps.every(step => !step.uses))
  const toggle = draft.steps.find(step => step.run.includes('gh pr ready'))
  assert.ok(toggle)
  assert.equal(toggle.if, "steps.mode.outputs.ci_start == 'automatic'")
  assert.match(toggle.run, /"\$GITHUB_REF" = "refs\/heads\/\$BASE"/)
})

test('bare rapportjobben i konsumentmalen kan bytte reviewstatus', () => {
  const file = path.join(__dirname, '../../templates/dependency-validation.yaml')
  const ruby = 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])).fetch("jobs"))'
  const jobs = JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', ruby, file], { encoding: 'utf8' }))
  assert.deepEqual(jobs.report.permissions, { actions: 'read', contents: 'write', 'pull-requests': 'write' })
  assert.ok(Object.values(jobs.validate.permissions).every(permission => permission === 'read'))
  assert.deepEqual(jobs.report.steps.map(step => step.uses), [
    'navikt/dependenator/actions/dependency-validation-report@<full commit SHA>',
  ])
})

test('ferdig vurdering kan ikke starte neste PR i køen', () => {
  const ruby = 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).fetch("jobs").fetch("finalize"))'
  const job = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', ruby, filename], { encoding: 'utf8' }))
  assert.deepEqual(job.permissions, { 'pull-requests': 'write' })
  assert.equal(job.steps.length, 1)
  assert.doesNotMatch(job.steps[0].with.script, /createWorkflowDispatch/)
})

test('samme kommentar går fra venting via feil til grønt uten å miste vurdering eller avsender', async () => {
  const { assessment, summary, updateBody } = require('../../actions/dependency-validation-report/report')
  const f = setup()
  await f.run()
  const pending = f.analysis.body
  const title = pending.split('\n').find(line => line.startsWith('## <img '))
  assert.match(title, /raw\.githubusercontent\.com\/navikt\/dependenator\/[0-9a-f]{40}\/docs\/assets\/dependenator\.png".* Dependenator$/)
  assert.match(pending, /Avventer validering/)
  const env = { ANALYSIS_RUN: '70', EXPECTED_HEAD: initial, VALIDATED_HEAD: initial, PROFILE: 'pnpm',
    VALIDATION_RESULT: 'success', BUILD_RESULT: 'success', SCAN_RESULT: 'success', CHECKS_RESULT: 'failure',
    SMOKE_RESULT: 'skipped', DEPLOY_RESULT: 'skipped' }
  const verify = body => assessment({ ...f.analysis, body, performed_via_github_app: { id: 15368 } },
    f.pr, env, { id: 17, full_name: 'org/app' })
  const assess = verify(pending)
  assert.equal(assess.verdict, 'ready')
  const render = (body, attempt) => updateBody(body, summary(env, assess, 'https://github.com').body, '71', attempt)
  const failed = render(pending, '1')
  assert.doesNotMatch(failed, /✅ \*\*Klar for review/)
  assert.equal(failed.match(/Klar for review/g).length, 1)
  assert.ok(failed.includes('<!--\n' + ready + '\n-->'))
  assert.match(failed, /^- Kontroll av publiserte GitHub-sjekker og statuser: feilet$/m)
  assert.match(failed, /Publiserte PR-sjekker og statuser \| ⚠️ feilet/)
  assert.doesNotMatch(failed, /<details>/)
  env.CHECKS_RESULT = 'success'
  const passed = render(failed, '2')
  assert.equal(render(passed, '2'), passed)
  assert.match(passed, /✅ \*\*Klar for review\*\*/)
  assert.equal(passed.match(/<details>/g).length, 1)
  assert.doesNotMatch(passed, /⚠️ feilet/)
  const conclusions = passed.split('\n').filter(line => line.includes('Klar for review'))
  assert.equal(conclusions.length, 2)
  assert.match(conclusions[0], /^✅ \*\*Klar for review\*\*/)
  assert.equal(conclusions[1], ready)
  assert.ok(passed.includes('<!--\n' + ready + '\n-->'))
  for (const body of [failed, passed]) {
    assert.deepEqual(verify(body), assess)
    assert.equal(body.split(title).length, 2)
    assert.equal(body.match(/Endret av Dependenator/g).length, 1)
    assert.equal(body.match(/Ingen kodeendring trengs/g).length, 1)
    assert.doesNotMatch(body, /Avventer validering/)
  }
  assert.equal(f.comments.length, 1)
})

test('en stanset pakkeendring får én forklaring også ved nytt forsøk', async () => {
  const f = setup()
  f.comments.length = 0
  Object.assign(f.env, { GUARDS_OK: 'false', PACKAGE_RESULT: 'failure' })
  await f.run()
  f.env.GITHUB_RUN_ATTEMPT = '2'
  await f.run()
  assert.equal(f.comments.length, 1)
  assert.match(f.comments[0].body, /stoppet pushen/)
  assert.equal(f.dispatches.length, 0)
})

test('flere analyser fra samme kjøring gir verken en tredje kommentar eller validering', async () => {
  const f = setup()
  f.comments.push({ ...f.analysis, id: 12 })
  await assert.rejects(f.run, /Flere vurderinger/)
  assert.deepEqual(f.writes, [])
})

test('omkjøring som bekrefter lockfila erstatter feilen i samme kommentar', async () => {
  const f = setup()
  Object.assign(f.env, { PUSHED: pushed, TREE: final, LOCK_RESULT: 'failure' })
  f.pr.head.sha = pushed
  await f.run()
  assert.match(f.analysis.body, /Trenger manuell oppfølging/)
  Object.assign(f.env, { GITHUB_RUN_ATTEMPT: '2', FINAL: final, LOCK_RESULT: 'success' })
  f.pr.head.sha = final
  await f.run()
  assert.equal(f.comments.length, 1)
  assert.equal(f.analysis.body.match(/dependenator\.png/g).length, 1)
  assert.doesNotMatch(f.analysis.body, /Trenger manuell oppfølging|dependenator-uten-analyse/)
  assert.ok(f.analysis.body.includes('<!-- dependency-validation 70 ' + final + ' ready -->'))
  assert.equal(f.dispatches.length, 1)
})

test('én norsk kommandoveiledning erstatter den engelske teksten', async () => {
  const f = setup()
  f.analysis.body += '\n> <sub>Comment <em>/dependenator</em> to run again</sub>\n<!-- dependenator-revalidated ' + initial + ' ' + final + ' -->'
  await f.run()
  const text = f.analysis.body
  assert.equal(text.split('`/dependenator <din melding>`').length, 2)
  assert.match(text, /ny kommentar.*Sjekk om testen også feiler på main/)
  assert.doesNotMatch(text, /to run again|dependenator-revalidated/)
  assert.ok(text.endsWith('<!-- dependenator-head ' + initial + ' -->'))
})
