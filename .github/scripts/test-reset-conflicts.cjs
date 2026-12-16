const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { test } = require('node:test')
const { Script } = require('node:vm')

const filename = path.join(__dirname, '../workflows/shared/dependenator.md')
const source = execFileSync('ruby', ['-ryaml', '-e',
  'puts YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).fetch("jobs").fetch("reset_conflicts").fetch("steps")[0].fetch("with").fetch("script")', filename], { encoding: 'utf8' })
const script = new Script('(async () => {\n' + source + '\n})()')
const target = '1'.repeat(40)
const head = '2'.repeat(40)
const ref = 'dependabot/gradle/kotlin-2.5.0'

function setup() {
  const repository = { id: 17, node_id: 'R_17', default_branch: 'main' }
  const context = { repo: { owner: 'org', repo: 'app' }, ref: 'refs/heads/main', payload: { repository } }
  const env = { RESETS: JSON.stringify([{ number: 9, ref, head, target }]) }
  const pr = { state: 'open', draft: false, node_id: 'PR_9', user: { login: 'dependabot[bot]' },
    base: { ref: 'main', repo: repository }, head: { ref, sha: head, repo: repository } }
  const commits = [{ sha: target, author: { login: 'dependabot[bot]' } }, { sha: head, author: { login: 'github-actions[bot]' } }]
  const writes = []
  const failures = []
  const api = {
    pulls: { get: async () => ({ data: pr }), listCommits() {} },
    repos: { get: async () => ({ data: repository }) },
    issues: { createComment: async ({ issue_number, body }) => { writes.push({ comment: issue_number, body }) } },
  }
  const github = {
    rest: api,
    paginate: async () => commits,
    graphql: async (query, variables) => { writes.push({ mutation: query.match(/(convertPullRequestToDraft|updateRefs)/)[1], variables }) },
  }
  const core = { notice() {}, warning() {}, setFailed: (message) => failures.push(message) }
  return { env, context, pr, commits, writes, failures,
    run: () => script.runInNewContext({ context, github, core, process: { env } }) }
}

test('gjør PR-en til utkast før branchen settes tilbake atomisk til Dependabots commit', async () => {
  const f = setup()
  await f.run()
  assert.deepEqual(f.writes.map((write) => write.mutation ?? 'comment'), ['convertPullRequestToDraft', 'updateRefs', 'comment'])
  assert.deepEqual({ ...f.writes[1].variables }, { repo: 'R_17', name: 'refs/heads/' + ref, before: head, after: target })
  assert.ok(f.writes[2].body.startsWith('<!-- dependenator-reset ' + head + ' ' + target + ' -->\n'))
  assert.deepEqual(f.failures, [])
})

test('lar en PR som har endret seg siden valget være i fred', async () => {
  const f = setup()
  f.pr.head.sha = '3'.repeat(40)
  await f.run()
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.failures, [])
})

test('setter aldri branchen til en commit som ikke er fra Dependabot', async () => {
  const f = setup()
  f.commits[0].author.login = 'maintainer'
  await f.run()
  assert.deepEqual(f.writes, [])
  assert.equal(f.failures.length, 1)
})

test('avviser ugyldige verdier og kjøringer utenfor default-branchen', async () => {
  const f = setup()
  f.env.RESETS = JSON.stringify([{ number: 9, ref: 'main', head, target }])
  await f.run()
  assert.deepEqual(f.writes, [])
  assert.equal(f.failures.length, 1)

  const g = setup()
  g.context.ref = 'refs/heads/' + ref
  await assert.rejects(g.run(), /default-branchen/)
  assert.deepEqual(g.writes, [])
})
