import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { server } from './http.mjs'
import { checkPolicy } from './config.mjs'
import { send } from '../actions/app/request.mjs'

const review = () => Buffer.from('clean')
const sha = 'a'.repeat(40)
const repo = { id: '23', name: 'navikt/test', branch: 'main', comments: true, automerge: false }
const policy = { ownerId: '11848947', repositories: [repo], releases: [sha] }
const origin = 'https://dependenator.nav.no'
const env = { CAPABILITY: 'comments', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-only',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://vstoken.actions.githubusercontent.com/oidc?job=42' }
const claims = { repository: repo.name, repository_id: repo.id, repository_owner: 'navikt', repository_owner_id: policy.ownerId,
  event_name: 'workflow_dispatch', ref: 'refs/heads/main', ref_type: 'branch', runner_environment: 'github-hosted',
  workflow_ref: repo.name + '/.github/workflows/dependency-validation.yaml@refs/heads/main', workflow_sha: sha,
  job_workflow_ref: 'navikt/dependenator/.github/workflows/publish.yaml@' + sha, job_workflow_sha: sha,
  sha, run_id: '100', run_attempt: '1', exp: Date.now() / 1000 + 240, jti: 'one' }

test('Tom tilgangsliste tillates, mens uklare repoer og versjoner avvises', () => {
  checkPolicy(policy)
  checkPolicy({ ...policy, repositories: [], releases: [] })
  for (const override of [{ repositories: [repo, repo] }, { repositories: [{ ...repo, id: 23 }] },
    { repositories: [{ ...repo, name: 'navikt/dependenator' }] }, { ownerId: '355' },
    { repositories: [{ ...repo, automerge: 'true' }] }, { releases: ['main'] }]) {
    assert.throws(() => checkPolicy({ ...policy, ...override }))
  }
})

test('Jobben sender bare den renskede filen med OIDC til en fast tjeneste og krever en fullstendig bekreftelse', async () => {
  const masked = []
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (url instanceof URL) {
      assert.equal(url.searchParams.get('audience'), origin)
      assert.equal(options.headers.authorization, 'Bearer request-only')
      return Response.json({ value: 'oidc.valid.test' })
    }
    assert.deepEqual(masked, ['oidc.valid.test'])
    assert.equal(url, origin + '/v1/comments')
    assert.equal(options.headers.authorization, 'Bearer oidc.valid.test')
    assert.equal(options.method, 'POST')
    assert.deepEqual(options.body, review())
    return Response.json({ ok: true, status: 'updated' })
  }
  assert.equal(await send(env, request, value => masked.push(value), undefined, review), 'Vurdering og validering oppdatert.')
  await assert.rejects(send({ ...env, CAPABILITY: 'other' }, request))
  await assert.rejects(send({ ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.org' }, request, undefined, undefined, review))
  await assert.rejects(send(env, async (url, opts) => url instanceof URL ? request(url, opts)
    : Response.json({ ok: false }), () => {}, undefined, review))
})

test('Ugyldig jobb og gjenbruk har ingen tilgang. Logger inneholder ingen hemmeligheter.', async t => {
  const logs = []
  let calls = 0
  const app = server({ capability: 'comments', origin, policy }, {
    log: line => logs.push(line),
    verify: async token => token === 'test-token' ? claims : { ...claims, repository_id: '123' },
    install: async () => { calls++; throw Error('sensitive-information') },
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const base = 'http://127.0.0.1:' + app.address().port
  const request = (path = '/v1/comments', token = 'test-token', body = review()) => fetch(base + path,
    { method: 'POST', headers: { 'content-type': 'application/octet-stream', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body })
  assert.equal((await fetch(base + '/internal/live')).status, 200)
  assert.equal((await request('/v1/automerge')).status, 404)
  assert.equal((await request('/v1/comments', '')).status, 401)
  assert.equal((await request('/v1/comments', 'other')).status, 403)
  assert.equal((await request(undefined, undefined, Buffer.alloc(65537))).status, 400)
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
      return Response.json({ ok: true, status: 'created' })
    }, () => {}, async () => {}, review)
    if (busy && status === 429) {
      assert.equal(await invoke(), 'Vurdering og validering publisert.')
      assert.equal(calls, 2)
    } else {
      await assert.rejects(invoke())
      assert.equal(calls, 1)
    }
  }
})

test('Råfilen sendes uendret og avvises ved ugyldig størrelse', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const opts = { ...env, RUNNER_TEMP: dir }
  const file = join(dir, 'dependenator-review/dependenator-review.json')
  mkdirSync(join(dir, 'dependenator-review'))
  const data = Buffer.from(JSON.stringify({ number: '12', initial: sha, head: sha, analysis: '100', body: 'Rensket tekst med æøå' }))
  writeFileSync(file, data)
  const client = async (url, options) => {
    if (url instanceof URL) return Response.json({ value: 'a.b.c' })
    assert.deepEqual(data, options.body)
    assert.equal(options.headers['content-type'], 'application/octet-stream')
    return Response.json({ ok: true, status: 'created' })
  }
  let published = 0
  await send(opts, client, () => {}, undefined, undefined, () => { published++ })
  await send(opts, async (url, options) => url instanceof URL ? client(url, options)
    : Response.json({ ok: true, status: 'outdated' }), () => {}, undefined, undefined, () => { published++ })
  assert.equal(published, 1)
  writeFileSync(file, JSON.stringify({ ...JSON.parse(data), unexpected: 'tekst' }))
  await assert.rejects(send(opts, client, () => {}), /Uventet format/)
  writeFileSync(file, Buffer.alloc(65537))
  await assert.rejects(send(opts, client, () => {}), /Ugyldig rapportfil/)
})
