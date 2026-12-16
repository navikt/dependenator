import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
      RELEASE: '{"immutable":true,"tag_name":"v0.1.0"}', IMAGE: image, ...extra },
    timeout: 5000, encoding: 'utf8',
  }).status
}

test('deployment requires an immutable release on current protected main', () => {
  assert.deepEqual(Object.keys(workflow.on ?? workflow.true), ['workflow_dispatch'])
  for (const gate of ["github.repository == 'navikt/dependenator'", "github.ref == 'refs/heads/main'",
    'github.ref_protected', "github.run_attempt == '1'"]) assert.ok(build.if.includes(gate))
  assert.equal((workflow.on ?? workflow.true).workflow_dispatch, null)
  assert.equal(run(build), 0)
  for (const bad of [{ MAIN: 'b'.repeat(40) }, { TAG_SHA: 'b'.repeat(40) },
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

test('the automerge client and Nais agree on ingress and OIDC audience', async () => {
  assert.equal(deploy.environment, 'deploy-automerge')
  const { RESOURCE, VAR, CLUSTER } = deploy.steps.at(-1).env
  assert.equal(CLUSTER, 'prod-gcp')
  assert.equal(VAR, 'image=${{ needs.build.outputs.image }},sha=${{ github.sha }}')
  const { spec, metadata } = yaml(RESOURCE, { sha, image })
  assert.equal(metadata.namespace, 'team-esyfo')
  assert.equal(spec.image, image)
  assert.deepEqual(spec.env, [{ name: 'DEPENDENATOR_RELEASE_SHA', value: sha }])
  assert.deepEqual(spec.envFrom, [{ secret: 'dependenator-automerge' }])
  assert.deepEqual(spec.ingresses, ['https://dependenator-automerge.nav.no/v1/automerge'])
  const calls = []
  await send({ ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://test.actions.githubusercontent.com/token' }, async (url, options) => {
    calls.push(new URL(url))
    assert.equal(options.body, undefined)
    return Response.json({ value: 'a.b.c', ok: true, candidates: 0, enqueued: 0 })
  }, () => {})
  assert.equal(calls[0].searchParams.get('audience'), calls[1].origin)
  assert.deepEqual(spec.ingresses, [calls[1].href])
})
