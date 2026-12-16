import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { send } from '../actions/app/request.mjs'

const yaml = (file, vars = {}) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
  'puts JSON.generate(YAML.safe_load(STDIN.read))'], {
  input: readFileSync(file, 'utf8').replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key]),
}))
const workflow = yaml('.github/workflows/deploy.yaml')
const { build, deploy } = workflow.jobs
const sha = 'a'.repeat(40)
// nais/docker-build-push v1.0.2 emits the first metadata tag followed by @digest.
const image = 'europe-north1-docker.pkg.dev/test/team-esyfo/dependenator:2026.12.16-13.00-abcdef0@sha256:' + 'c'.repeat(64)

// Run the workflow's own guards with no access to the caller's environment or GitHub credentials.
function run(job, extra = {}) {
  const stub = `
    gh() {
      case "$1 $2" in
        "api "*/releases/latest) jq -r "$4" <<< "$RELEASE" ;;
        "api "*/commits/refs%2Ftags%2Fv0.1.0) echo "$TAG_SHA" ;;
        "api "*/git/ref/heads/main) echo "$MAIN" ;;
        *) exit 99 ;;
      esac
    }
  `
  return spawnSync('bash', ['-c', stub + job.steps.find(step => step.run).run], {
    env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'navikt/dependenator', GITHUB_SHA: sha, MAIN: sha, TAG_SHA: sha,
      RELEASE: '{"immutable":true,"tag_name":"v0.1.0"}', TARGET: 'comments', GITHUB_OUTPUT: '/dev/null', IMAGE: image, ...extra },
    timeout: 5000, encoding: 'utf8',
  }).status
}

test('only a current, immutable main release can select deployment targets', t => {
  assert.deepEqual(Object.keys(workflow.on ?? workflow.true), ['workflow_dispatch'])
  for (const gate of ["github.repository == 'navikt/dependenator'", "github.ref == 'refs/heads/main'",
    'github.ref_protected', "github.run_attempt == '1'"]) assert.ok(build.if.includes(gate))
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'))
  t.after(() => rmSync(dir, { recursive: true }))
  for (const target of ['comments', 'automerge', 'both']) {
    const output = join(dir, target)
    assert.equal(run(build, { TARGET: target, GITHUB_OUTPUT: output }), 0)
    const roles = target === 'both' ? ['comments', 'automerge'] : [target]
    assert.equal(readFileSync(output, 'utf8').trim(), 'capabilities=' + JSON.stringify(roles))
  }
  for (const bad of [{ MAIN: 'b'.repeat(40) }, { TAG_SHA: 'b'.repeat(40) }, { TARGET: 'unknown' },
    { RELEASE: '{"immutable":false,"tag_name":"v0.1.0"}' }]) assert.notEqual(run(build, bad), 0)
})

test('deployment rechecks main and requires a digest from the team registry', () => {
  assert.equal(deploy.needs, 'build')
  assert.equal(run(deploy), 0)
  assert.notEqual(run(deploy, { MAIN: 'b'.repeat(40) }), 0)
  for (const bad of [image.split('@')[0], image.slice(0, -1), image.replace('team-esyfo', 'other')]) {
    assert.notEqual(run(deploy, { IMAGE: bad }), 0)
  }
})

test('Nais routes each client to its own environment, secret and OIDC audience', async () => {
  assert.equal(deploy.environment, 'deploy-${{ matrix.capability }}')
  const { RESOURCE, VARS, VAR } = deploy.steps.at(-1).env
  assert.equal(VAR, 'image=${{ needs.build.outputs.image }},sha=${{ github.sha }}')
  for (const role of ['comments', 'automerge']) {
    const vars = yaml(VARS.replace('${{ matrix.capability }}', role))
    const { spec } = yaml(RESOURCE, { ...vars, sha, image })
    const env = Object.fromEntries(spec.env.map(item => [item.name, item.value]))
    assert.equal(spec.image, image)
    assert.equal(env.DEPENDENATOR_RELEASE_SHA, sha)
    assert.equal(env.DEPENDENATOR_CAPABILITY, role)
    assert.deepEqual(spec.envFrom, [{ secret: 'dependenator-' + role }])
    const calls = []
    await send({ CAPABILITY: role, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://test.actions.githubusercontent.com/token' }, async url => {
      calls.push(new URL(url))
      return Response.json({ value: 'a.b.c', ok: true, status: 'updated', candidates: 0, enqueued: 0 })
    }, () => {}, undefined, () => Buffer.from("test"))
    assert.equal(calls[0].searchParams.get('audience'), env.DEPENDENATOR_ORIGIN)
    assert.deepEqual(spec.ingresses, [calls[1].href])
  }
})
