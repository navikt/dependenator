const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { test } = require('node:test')
const { Script } = require('node:vm')

const file = path.join(__dirname, '../workflows/shared/dependenator.md')
const ruby = 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).fetch("jobs"))'
const jobs = JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', ruby, file]))
const scripts = ['ci_instruction', 'finalize'].map(key =>
  new Script('(async () => {\n' + jobs[key].steps[0].with.script + '\n})()'))
const initial = '1'.repeat(40)
const pushed = '2'.repeat(40)
const final = '3'.repeat(40)
const marker = '<!-- dependenator-head ' + initial + ' -->'
const actor = { id: 41898282, login: 'github-actions[bot]' }

function setup() {
  const env = { NUMBER: '42', PUSHED_SHA: pushed, FINAL: '', VALIDATED_SHA: initial, CI_START: 'ready-for-review',
    AGENT_RESULT: 'success', CI_RESULT: 'success', FOLLOW_UP_RESULT: 'skipped', GITHUB_SERVER_URL: 'https://github.com' }
  const repository = { default_branch: 'main', id: 21 }
  const context = { runId: 7, repo: { owner: 'org', repo: 'app' }, eventName: 'workflow_dispatch',
    ref: 'refs/heads/main', payload: { repository } }
  const pr = { draft: true, state: 'open', user: { login: 'dependabot[bot]' }, base: { ref: 'main', repo: repository },
    head: { ref: 'dependabot/test', repo: repository, sha: pushed } }
  const meta = { version: 1, repo_id: '21', repository: 'org/app', run_id: '7', run_attempt: '1',
    aw_workflow_id: 'dependenator', publishing_job: { key: 'safe_outputs', check_run_id: '8' } }
  const assessment = { id: 10, user: actor, body: 'Vurderingen.\n<!-- gh-aw-execution: ' + JSON.stringify(meta) + ' -->' }
  const comments = [assessment]
  const writes = []
  const issues = {
    listComments() {},
    updateComment({ comment_id, body }) { comments.find(c => c.id === comment_id).body = body; writes.push('edit') },
    createComment({ body }) { comments.push({ id: 12, user: actor, body }); writes.push('new') },
    addLabels() { writes.push('label') },
  }
  const github = { rest: { pulls: { get: () => ({ data: pr }) }, issues }, paginate: () => comments }
  const core = { notice() {}, setOutput() {} }
  const run = index => scripts[index].runInNewContext({ context, github, process: { env }, core })
  return { env, pr, assessment, comments, writes, github, ci: () => run(0), finalize: () => run(1) }
}

test('CI-instruks og overlevering oppdaterer bare vurderingen fra riktig jobb', async () => {
  const f = setup()
  const copied = { ...f.assessment, id: 5, user: { ...actor, id: 1 } }
  const other = { ...f.assessment, id: 6, body: f.assessment.body.replace('"7"', '"8"') }
  f.comments.push(copied, other)
  f.assessment.body += '\n<!-- dependency-validation 7 ' + pushed + ' ready -->\n' + marker
  await f.ci()
  await f.finalize()
  await f.finalize()
  assert.deepEqual(f.writes, ['edit', 'edit', 'label', 'label'])
  assert.match(f.assessment.body, /dependenator\.png.*Dependenator/)
  assert.match(f.assessment.body, /Ready for review/)
  assert.match(f.assessment.body, /Vurderingen\./)
  assert.doesNotMatch(f.assessment.body, /dependency-validation/)
  assert.ok(f.assessment.body.endsWith(marker))
  assert.doesNotMatch(copied.body + other.body, /Ready for review/)
})

test('en bekreftet lockfil ved omkjøring erstatter advarselen i samme kommentar', async () => {
  const f = setup()
  Object.assign(f.env, { TREE: '4'.repeat(40), LOCKFILE: 'pnpm-lock.yaml', FOLLOW_UP_RESULT: 'failure' })
  await f.ci()
  await f.finalize()
  assert.match(f.assessment.body, /Ikke start CI/)
  assert.match(f.assessment.body, /Endringene kunne ikke bekreftes/)
  assert.doesNotMatch(f.assessment.body, /Se rettelsen/)
  assert.deepEqual(f.writes, ['edit'])
  Object.assign(f.env, { FINAL: final, FOLLOW_UP_RESULT: 'success', CI_START: 'empty-commit' })
  f.pr.head.sha = final
  await f.ci()
  await f.finalize()
  assert.equal(f.comments.length, 1)
  assert.doesNotMatch(f.assessment.body, /Ikke start CI/)
  assert.match(f.assessment.body, /git commit --allow-empty/)
  assert.match(f.assessment.body, /pnpm-lock\.yaml/)
  assert.ok(f.assessment.body.includes('/compare/' + initial + '...' + final))
  assert.equal(f.assessment.body.match(/Endret av Dependenator/g).length, 1)
  assert.equal(f.writes.at(-1), 'label')
})

test('kontroll uten lockfilendring bekrefter samme commit, manglende bekreftelse gir ingen etikett', async () => {
  for (const head of ['', pushed]) {
    const f = setup()
    Object.assign(f.env, { TREE: '4'.repeat(40), FINAL: head, FOLLOW_UP_RESULT: 'success' })
    await f.ci()
    await f.finalize()
    assert.equal(f.writes.includes('label'), Boolean(head))
    assert.equal(f.assessment.body.includes('Ikke start CI'), !head)
  }
})

test('manglende analyse gir én reserve også når jobbene kjøres om igjen', async () => {
  for (const push of [false, true]) {
    const f = setup()
    f.comments.length = 0
    if (!push) {
      f.env.PUSHED_SHA = ''
      f.env.GUARD_RESULT = 'failure'
      f.pr.head.sha = initial
    }
    for (let i = 0; i < 2; i++) {
      if (push) await f.ci()
      await f.finalize()
    }
    assert.equal(f.comments.length, 1)
    assert.match(f.comments[0].body, /dependenator\.png/)
    assert.match(f.comments[0].body, push ? /Vurderingen mangler/ : /Ingen endringer ble pushet/)
    assert.ok(f.comments[0].body.endsWith(marker))
    assert.equal(f.comments[0].body.match(/Endret av Dependenator/g).length, 1)
  }
})

test('uten push beholdes analysen og samme logo uten CI-instruks', async () => {
  const f = setup()
  f.env.PUSHED_SHA = ''
  f.pr.head.sha = initial
  await f.finalize()
  await f.finalize()
  assert.match(f.assessment.body, /Vurderingen\./)
  assert.equal(f.assessment.body.match(/dependenator\.png/g).length, 1)
  assert.doesNotMatch(f.assessment.body, /Start CI/)
  assert.equal(f.assessment.body.match(/Endret av Dependenator/g).length, 1)
  assert.match(f.assessment.body, /Ingen endringer i denne vurderingen/)
  assert.ok(f.assessment.body.endsWith(marker))
})

test('endret head, feil repo eller tvetydig opphav stopper skriving', async () => {
  for (const change of [f => { f.pr.head.sha = final }, f => { f.pr.head.repo = { id: 2 } }, f => { f.pr.state = 'closed' }]) {
    const f = setup()
    change(f)
    await f.ci()
    await f.finalize()
    assert.deepEqual(f.writes, [])
  }
  const f = setup()
  f.comments.push({ ...f.assessment, id: 17 })
  await assert.rejects(f.ci(), /Flere kommentarer/)
  assert.deepEqual(f.writes, [])
  const moved = setup()
  await moved.ci()
  moved.pr.head.sha = final
  await moved.finalize()
  assert.deepEqual(moved.writes, ['edit'])
})

test('automatisk validering har eneansvar for kommentaren også ved feil', async () => {
  const f = setup()
  Object.assign(f.env, { CI_START: 'automatic', NIGHT_RESULT: 'success' })
  await f.ci()
  await f.finalize()
  f.env.NIGHT_RESULT = 'failure'
  await assert.rejects(f.finalize(), /Overlevering/)
  assert.deepEqual(f.writes, [])
})

test('én norsk kommandoveiledning erstatter den engelske teksten', async () => {
  const f = setup()
  f.assessment.body += '\n> <sub>Comment <em>/dependenator</em> to run again</sub>\n<!-- dependenator-revalidated ' + initial + ' ' + final + ' -->'
  await f.ci()
  await f.finalize()
  await f.finalize()
  const text = f.assessment.body
  assert.equal(text.split('`/dependenator <din melding>`').length, 2)
  assert.match(text, /ny kommentar.*Sjekk om testen også feiler på main/)
  assert.doesNotMatch(text, /to run again|dependenator-revalidated/)
  assert.ok(text.endsWith('<!-- dependenator-head ' + initial + ' -->'))
})
