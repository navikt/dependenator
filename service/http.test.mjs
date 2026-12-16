import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { server } from './http.mjs'
import { checkPolicy, config } from './config.mjs'
import { send } from '../actions/app/request.mjs'

const sha = 'a'.repeat(40)
const repo = { id: '23', name: 'navikt/test', branch: 'main' }
const policy = { ownerId: '11848947', repositories: [repo], releases: [sha] }
const origin = 'https://dependenator-automerge.nav.no'
const env = { ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-only',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://vstoken.actions.githubusercontent.com/oidc?job=42' }
const claims = { repository: repo.name, repository_id: repo.id, repository_owner: 'navikt', repository_owner_id: policy.ownerId,
  event_name: 'workflow_dispatch', ref: 'refs/heads/main', ref_type: 'branch', runner_environment: 'github-hosted',
  workflow_ref: repo.name + '/.github/workflows/dependenator-automerge.yaml@refs/heads/main', workflow_sha: sha,
  job_workflow_ref: 'navikt/dependenator/.github/workflows/automerge-app.yaml@' + sha, job_workflow_sha: sha,
  environment: 'dependenator-automerge', sha, run_id: '100', check_run_id: '12', run_attempt: '1', exp: Date.now() / 1000 + 240, jti: 'one' }

test('Tom tilgangsliste tillates, mens uklare repoer og versjoner avvises', () => {
  checkPolicy(policy)
  checkPolicy({ ...policy, repositories: [], releases: [] })
  for (const override of [{ repositories: [repo, repo] }, { repositories: [{ ...repo, id: 23 }] },
    { repositories: [{ ...repo, name: 'navikt/dependenator' }] }, { ownerId: '355' },
    { repositories: [{ ...repo, branch: 'main/../dev' }] }, { repositories: [{ ...repo, extra: true }] },
    { releases: ['main'] }, { releases: ['0'.repeat(40)] }]) {
    assert.throws(() => checkPolicy({ ...policy, ...override }))
  }
})

test('Tjenesten har fast mottaker og tillater bare egen og oppførte versjoner', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const release = 'b'.repeat(40)
  const settings = {
    DEPENDENATOR_RELEASE_SHA: release, DEPENDENATOR_APP_ID: '123', DEPENDENATOR_APP_SLUG: 'demo-automerge',
    DEPENDENATOR_BOT_ID: '456', DEPENDENATOR_APP_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }
  const empty = config(settings)
  assert.equal(empty.origin, origin)
  assert.deepEqual(empty.policy, { ownerId: policy.ownerId, repositories: [], releases: [release] })
  const configured = config({ ...settings, DEPENDENATOR_POLICY: JSON.stringify(policy) })
  assert.deepEqual(configured.policy, { ...policy, releases: [sha, release] })
  for (const key of Object.keys(settings)) assert.throws(() => config({ ...settings, [key]: '' }))
})

test('Jobben sender bare OIDC til en fast tjeneste og krever fullstendig bekreftelse', async () => {
  const masked = []
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (url instanceof URL) {
      assert.equal(url.searchParams.get('audience'), origin)
      assert.equal(options.headers.authorization, 'Bearer request-only')
      return Response.json({ value: 'oidc.valid.test' })
    }
    assert.deepEqual(masked, ['oidc.valid.test'])
    assert.equal(url, origin + '/v1/automerge')
    assert.equal(options.headers.authorization, 'Bearer oidc.valid.test')
    assert.equal(options.method, 'POST')
    assert.equal(options.body, undefined)
    return Response.json({ ok: true, candidates: 2, enqueued: 1 })
  }
  assert.equal(await send(env, request, value => masked.push(value)), 'Kandidater 2 · lagt i kø 1')
  await assert.rejects(send({ ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.org' }, request))
  for (const result of [{ ok: false }, { ok: true }, { ok: true, candidates: 1, enqueued: '1' }]) {
    await assert.rejects(send(env, async (url, opts) => url instanceof URL ? request(url, opts)
      : Response.json(result), () => {}))
  }
})

async function start(t, options) {
  const app = server({ origin, policy, slug: 'demo-automerge' }, options)
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  return 'http://127.0.0.1:' + app.address().port
}

test('Godkjent jobb bruker kun valgt repo og får bare antall kandidater og køinnslag', async t => {
  const run = '/repos/navikt/test/actions/runs/100'
  const responses = new Map([
    [run, { id: 100, run_attempt: 1, head_sha: sha, head_branch: 'main', status: 'in_progress',
      path: '.github/workflows/dependenator-automerge.yaml', event: 'workflow_dispatch', head_repository: { id: 23 } }],
    [run + '/jobs?filter=latest&per_page=100', { total_count: 1, jobs: [{
      run_id: 100, run_attempt: 1, head_sha: sha, status: 'in_progress',
      check_run_url: 'https://api.github.com/repos/navikt/test/check-runs/12',
    }] }],
    ['/repos/navikt/test/branches/main', { protected: true, commit: { sha } }],
    ['/repos/navikt/test/pulls?state=open&per_page=100&page=1', []],
  ])
  const base = await start(t, {
    log() {},
    verify: async () => claims,
    install: async (_, repository, perform) => {
      assert.equal(repository, repo)
      return perform(async (method, path) => {
        assert.equal(method, 'GET')
        assert.ok(responses.has(path))
        const data = responses.get(path)
        responses.delete(path)
        return data
      })
    },
  })
  const result = await fetch(base + '/v1/automerge', { method: 'POST', headers: { authorization: 'Bearer test' } })
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { ok: true, candidates: 0, enqueued: 0 })
  assert.equal(responses.size, 0)
})

test('Ugyldig jobb, ekstra data og gjenbruk har ingen tilgang. Logger inneholder ingen hemmeligheter.', async t => {
  const logs = []
  let calls = 0
  const base = await start(t, {
    log: line => logs.push(line),
    verify: async token => token === 'test-token' ? claims : { ...claims, repository_id: '123' },
    install: async () => { calls++; throw Error('sensitive-information') },
  })
  const request = ({ path = '/v1/automerge', token = 'test-token', body } = {}) => fetch(base + path,
    { method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {}, body })
  for (const path of ['/internal/live', '/internal/ready']) assert.equal((await fetch(base + path)).status, 200)
  assert.equal((await fetch(base + '/v1/automerge')).status, 404)
  assert.equal((await request({ path: '/v1/other' })).status, 404)
  assert.equal((await request({ path: '/v1/automerge?repo=other' })).status, 404)
  assert.equal((await request({ token: '' })).status, 401)
  assert.equal((await request({ token: 'other' })).status, 403)
  assert.equal((await request({ body: '{}' })).status, 400)
  assert.equal(calls, 0)
  const failed = await request()
  assert.equal(failed.status, 502)
  assert.equal((await request()).status, 409)
  assert.equal(calls, 1)
  assert.doesNotMatch(logs.join('') + await failed.text(), /sensitive-information|test-token/)
})

test('Prøver kun på nytt ved eksplisitt kø før behandling', async () => {
  for (const [status, busy] of [[429, true], [429, false], [502, true]]) {
    let calls = 0
    const invoke = () => send(env, async url => {
      if (url instanceof URL) return Response.json({ value: 'test.a.b' })
      if (++calls === 1) return Response.json({ ok: false, busy }, { status })
      return Response.json({ ok: true, candidates: 0, enqueued: 0 })
    }, () => {}, async () => {})
    if (busy && status === 429) {
      assert.equal(await invoke(), 'Kandidater 0 · lagt i kø 0')
      assert.equal(calls, 2)
    } else {
      await assert.rejects(invoke())
      assert.equal(calls, 1)
    }
  }
})
