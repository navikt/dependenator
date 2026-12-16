import { createPublicKey, verify } from 'node:crypto'

const ISSUER = 'https://token.actions.githubusercontent.com'
const JWKS = ISSUER + '/.well-known/jwks'
const CACHE_MS = 5 * 60_000
const RETRY_MS = 30_000
const ids = ['repository_owner_id', 'repository_id', 'run_id', 'run_attempt', 'check_run_id']
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
const keyId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

function requireIdentity(condition) {
  if (!condition) throw Error('Ugyldig jobbidentitet.')
}

function decode(segment) {
  requireIdentity(/^[a-zA-Z0-9_-]+$/.test(segment))
  const bytes = Buffer.from(segment, 'base64url')
  requireIdentity(bytes.toString('base64url') === segment)
  return bytes
}

function parse(segment) {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(segment)))
  requireIdentity(value && typeof value === 'object' && !Array.isArray(value))
  return value
}

async function loadKeys(fetchImpl) {
  const response = await fetchImpl(JWKS, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  requireIdentity(response.ok)
  const { keys } = await response.json()
  requireIdentity(Array.isArray(keys) && keys.length > 0 && keys.length <= 64)
  const result = new Map()
  for (const { kty, alg, use, kid, n, e } of keys) {
    if (kty !== 'RSA' || alg !== 'RS256' || use !== 'sig') continue
    requireIdentity(keyId(kid) && !result.has(kid))
    const key = createPublicKey({ key: { kty, n, e }, format: 'jwk' })
    requireIdentity(key.asymmetricKeyDetails.modulusLength >= 2048)
    result.set(kid, key)
  }
  requireIdentity(result.size > 0)
  return result
}

export function createVerifier({ audience, fetchImpl = fetch, now = Date.now }) {
  requireIdentity(typeof audience === 'string' && audience.trim().length > 0)
  let keys = new Map()
  let expires = 0
  let retryAfter = 0
  let pending

  // Hent bare fra GitHub. Del oppslag og begrens også forsøk ved ukjent kid og nettfeil.
  async function publicKey(kid) {
    const time = now()
    if (time < expires && keys.has(kid)) return keys.get(kid)
    if (!pending && time >= retryAfter) {
      retryAfter = time + RETRY_MS
      pending = loadKeys(fetchImpl).then(next => {
        keys = next
        expires = now() + CACHE_MS
      }).finally(() => { pending = undefined })
    }
    await pending
    requireIdentity(now() < expires && keys.has(kid))
    return keys.get(kid)
  }

  return async function verifyIdentity(token) {
    try {
      requireIdentity(typeof token === 'string' && token.length <= 16_384)
      const parts = token.split('.')
      requireIdentity(parts.length === 3)
      const [header, payload, signature] = parts
      const info = parse(header)
      requireIdentity(info.alg === 'RS256' && keyId(info.kid) && info.crit === undefined &&
        info.jku === undefined && info.jwk === undefined && info.x5u === undefined && info.b64 === undefined)
      const proof = decode(signature)
      const key = await publicKey(info.kid)
      requireIdentity(verify('RSA-SHA256', Buffer.from(header + '.' + payload), key, proof))

      const claims = parse(payload)
      const { iss, aud, sub, jti, iat, nbf, exp } = claims
      const time = Math.floor(now() / 1000)
      requireIdentity(iss === ISSUER && aud === audience && typeof sub === 'string' && sub.length > 0 &&
        typeof jti === 'string' && jti.length > 0)
      // GitHub kan sette nbf lenge før iat. Begrens levetiden fra utstedelse.
      requireIdentity([iat, nbf, exp].every(Number.isSafeInteger) &&
        iat <= time + 30 && nbf <= time && exp > time && exp > iat && exp - iat <= 600)
      for (const name of ids) {
        if (Number.isSafeInteger(claims[name])) claims[name] = String(claims[name])
        requireIdentity(typeof claims[name] === 'string' && /^[1-9][0-9]*$/.test(claims[name]) &&
          Number.isSafeInteger(Number(claims[name])))
      }
      return claims
    } catch {
      // Parsingsfeil kan inneholde deler av tokenet.
      throw Error('Kunne ikke bekrefte GitHub-identiteten.')
    }
  }
}

// Den signerte identiteten må binde både kalleren og den delte workflowen.
// sub kan ha ulike formater, også for repoer i samme organisasjon.
export function authorize(claims, policy, capability) {
  const merge = capability === 'automerge'
  requireIdentity(merge || capability === 'comments')
  const repo = policy.repositories.find(entry => entry.id === claims.repository_id)
  requireIdentity(repo?.[capability] === true && claims.repository === repo.name &&
    claims.repository_owner === 'navikt' && repo.name.startsWith('navikt/') &&
    claims.repository_owner_id === policy.ownerId)
  const caller = merge ? 'dependenator-automerge.yaml' : 'dependency-validation.yaml'
  const job = merge ? 'automerge-app.yaml' : 'publish.yaml'
  const ref = 'refs/heads/' + repo.branch
  requireIdentity(claims.runner_environment === 'github-hosted' && claims.ref_type === 'branch' &&
    claims.ref === ref && sha(claims.sha) && claims.workflow_sha === claims.sha &&
    claims.workflow_ref === repo.name + '/.github/workflows/' + caller + '@' + ref)
  requireIdentity(sha(claims.job_workflow_sha) && policy.releases.includes(claims.job_workflow_sha) &&
    claims.job_workflow_ref === 'navikt/dependenator/.github/workflows/' + job + '@' + claims.job_workflow_sha)
  requireIdentity(claims.event_name === 'workflow_dispatch' || (merge && claims.event_name === 'schedule'))
  if (merge) {
    requireIdentity(claims.environment === 'dependenator-automerge' && claims.run_attempt === '1')
  }
  return repo
}
