import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { authorize, createVerifier } from './identity.mjs'

const audience = 'https://dependenator.example.org'
const issuer = 'https://token.actions.githubusercontent.com'
const now = 1_800_000_000
const release = 'a'.repeat(40)
const commit = 'b'.repeat(40)
const repo = { id: '456', name: 'navikt/test', branch: 'main', comments: true, automerge: true }
const policy = { ownerId: '123', repositories: [repo], releases: [release] }
const claims = {
  iss: issuer, aud: audience, sub: 'repo:navikt/test:ref:refs/heads/main', jti: 'test-run',
  iat: now, nbf: now - 600, exp: now + 300,
  repository: repo.name, repository_id: repo.id, repository_owner: 'navikt', repository_owner_id: policy.ownerId,
  event_name: 'workflow_dispatch', run_attempt: '1', run_id: '23', check_run_id: '42',
  ref: 'refs/heads/main', ref_type: 'branch', runner_environment: 'github-hosted',
  sha: commit, workflow_sha: commit, job_workflow_sha: release,
  workflow_ref: 'navikt/test/.github/workflows/dependency-validation.yaml@refs/heads/main',
  job_workflow_ref: 'navikt/dependenator/.github/workflows/publish.yaml@' + release,
}
const merge = {
  ...claims, event_name: 'schedule', environment: 'dependenator-automerge',
  workflow_ref: 'navikt/test/.github/workflows/dependenator-automerge.yaml@refs/heads/main',
  job_workflow_ref: 'navikt/dependenator/.github/workflows/automerge-app.yaml@' + release,
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'first', alg: 'RS256', use: 'sig' }
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')

function signed(payload = {}, fields = {}) {
  const header = { alg: 'RS256', kid: jwk.kid, typ: 'JWT', ...fields }
  const data = encode(header) + '.' + encode({ ...claims, ...payload })
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')
}

function fixture(load = () => [jwk]) {
  let seconds = now
  let count = 0
  const verify = createVerifier({
    audience,
    now: () => seconds * 1000,
    fetchImpl: async (url, options) => {
      assert.equal(url, issuer + '/.well-known/jwks')
      assert.equal(options.redirect, 'error')
      assert.ok(options.signal instanceof AbortSignal)
      count++
      return Response.json({ keys: load() })
    },
  })
  return { verify, count: () => count, advance: delta => { seconds += delta } }
}

test('verifiserer signert jobb, støtter nye sub-formater og bevarer numeriske ID-er som tekst', async () => {
  const { verify } = fixture()
  assert.deepEqual(await verify(signed()), claims)
  const second = await verify(signed({ sub: 'repo:navikt@123/test@456:ref:refs/heads/main', run_attempt: 2, check_run_id: 42 }))
  assert.equal(second.check_run_id, '42')
  assert.equal(authorize(second, policy, 'comments'), repo)
  assert.equal(authorize(await verify(signed(merge)), policy, 'automerge'), repo)
  assert.equal(authorize({ ...merge, event_name: 'workflow_dispatch' }, policy, 'automerge'), repo)
})

test('avviser endret signatur, ugyldig format og alternative nøkkelkilder', async () => {
  const { verify } = fixture()
  const token = signed()
  const [header, , signature] = token.split('.')
  const changed = header + '.' + encode(merge) + '.' + signature
  for (const input of [changed, null, 'a'.repeat(17000), token + '.', token + '=', 'bad.bad.bad',
    signed({}, { alg: 'PS256' }), signed({}, { crit: ['custom'] }), signed({}, { jwk }),
    signed({}, { jku: 'https://example.org' }), signed({}, { kid: 'other' })]) {
    await assert.rejects(verify(input), { message: 'Kunne ikke bekrefte GitHub-identiteten.' })
  }
})

test('krever riktig utsteder, mottaker, gyldighetsperiode og trygge ID-er', async () => {
  const { verify } = fixture()
  for (const invalid of [
    { iss: issuer + '/other' }, { aud: undefined }, { aud: audience + '/' }, { aud: [audience] },
    { sub: '' }, { jti: undefined }, { exp: now }, { exp: now + 601 }, { iat: now + 31 },
    { iat: now + 10, exp: now + 8 }, { nbf: now + 1 }, { nbf: null }, { iat: String(now) },
    { repository_owner_id: '' }, { repository_id: ['456'] }, { run_id: '005' }, { run_id: '9007199254740992' },
    { run_attempt: 0 }, { check_run_id: undefined }, { check_run_id: '23x' },
  ]) await assert.rejects(verify(signed(invalid)))
})

test('deler samtidige oppslag og begrenser oppslag ved ukjente nøkler', async () => {
  let key = jwk
  const { verify, count, advance } = fixture(() => [key])
  const token = signed()
  await Promise.all(Array.from({ length: 5 }, () => verify(token)))
  assert.equal(count(), 1)
  key = { ...jwk, kid: 'rotated' }
  const next = signed({}, { kid: 'rotated' })
  await assert.rejects(verify(next))
  assert.equal(count(), 1)
  advance(30)
  await verify(next)
  await assert.rejects(verify(token))
  assert.equal(count(), 2)
})

test('avviser tvetydige nøkler, nettfeil og utløpt nøkkelcache', async () => {
  const token = signed({ exp: now + 600 })
  for (const keys of [[jwk, jwk], [{ ...jwk, use: 'enc' }], [{ ...jwk, alg: 'RS512' }], []]) {
    await assert.rejects(fixture(() => keys).verify(token))
  }
  let available = true
  const { verify, count, advance } = fixture(() => {
    if (!available) throw Error('Utilgjengelig')
    return [jwk]
  })
  await verify(token)
  available = false
  advance(300)
  await assert.rejects(verify(token))
  await assert.rejects(verify(token))
  assert.equal(count(), 2)
  available = true
  advance(30)
  await verify(token)
})

test('krever innmeldt repo, riktig kilde og godkjent workflow på samme SHA', () => {
  for (const change of [
    { repository: 'navikt/other' }, { repository_id: '999' }, { repository_owner: 'other' },
    { repository_owner_id: '999' }, { event_name: 'schedule' }, { event_name: 'pull_request' },
    { ref: 'refs/heads/dev' }, { ref_type: 'tag' }, { runner_environment: 'self-hosted' },
    { workflow_sha: release }, { sha: 'bad', workflow_sha: 'bad' }, { workflow_ref: merge.workflow_ref },
    { job_workflow_ref: merge.job_workflow_ref }, { job_workflow_sha: commit },
    { job_workflow_ref: claims.job_workflow_ref.replace(release, 'refs/heads/main') },
    { job_workflow_ref: claims.job_workflow_ref.replace(release, commit), job_workflow_sha: commit },
  ]) assert.throws(() => authorize({ ...claims, ...change }, policy, 'comments'))
  assert.throws(() => authorize(claims, { ...policy, repositories: [] }, 'comments'))
  assert.throws(() => authorize(claims, policy, 'automerge'))
  assert.throws(() => authorize(merge, policy, 'comments'))
  assert.throws(() => authorize(claims, policy, 'other'))
})

test('automerge må være aktivert i eget miljø og kan ikke kjøres om igjen', () => {
  const restricted = { ...policy, repositories: [{ ...repo, automerge: false }] }
  assert.throws(() => authorize(merge, restricted, 'automerge'))
  for (const change of [{ environment: undefined }, { run_attempt: '2' }, { event_name: 'issue_comment' },
    { job_workflow_ref: merge.job_workflow_ref.replace('automerge-app.yaml', 'automerge.yaml') }]) {
    assert.throws(() => authorize({ ...merge, ...change }, policy, 'automerge'))
  }
})
