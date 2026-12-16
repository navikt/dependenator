import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'

const origins = {
  comments: 'https://dependenator.nav.no',
  automerge: 'https://dependenator-automerge.nav.no',
}

function requireConfig(ok) {
  if (!ok) throw Error('Ugyldig konfigurasjon for Dependenator.')
}

const id = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))
const pin = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value)

export function checkPolicy(policy) {
  requireConfig(policy.ownerId === '11848947' && Array.isArray(policy.releases) && policy.releases.every(pin) &&
    Array.isArray(policy.repositories) && Object.keys(policy).length === 3)
  const ids = new Set(), names = new Set()
  for (const entry of policy.repositories) {
    const { id: repoId, name, branch, comments, automerge } = entry
    requireConfig(id(repoId) && !ids.has(repoId) && typeof name === 'string' &&
      /^navikt\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name) && !names.has(name.toLowerCase()) &&
      typeof branch === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_./-]*$/.test(branch) &&
      !branch.includes('..') && !branch.includes('//') && !branch.endsWith('/') &&
      typeof comments === 'boolean' && typeof automerge === 'boolean' && (comments || automerge) &&
      Object.keys(entry).length === 5 && name.toLowerCase() !== 'navikt/dependenator')
    ids.add(repoId)
    names.add(name.toLowerCase())
  }
  return policy
}

export function config(env = process.env, policy = JSON.parse(
  env.DEPENDENATOR_POLICY ?? readFileSync(new URL('./policy.json', import.meta.url), 'utf8'))) {
  const { DEPENDENATOR_CAPABILITY: capability, DEPENDENATOR_ORIGIN: origin, DEPENDENATOR_RELEASE_SHA: release,
    DEPENDENATOR_APP_ID: appId, DEPENDENATOR_APP_SLUG: slug, DEPENDENATOR_BOT_ID: botId,
    DEPENDENATOR_APP_PRIVATE_KEY: pem } = env
  requireConfig(Object.hasOwn(origins, capability) && origin === origins[capability] && pin(release) &&
    id(appId) && id(botId) && typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(slug))
  const key = createPrivateKey(pem)
  requireConfig(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048)
  checkPolicy(policy)
  return { capability, origin, appId, slug, botId, key,
    policy: { ...policy, releases: [...new Set([...policy.releases, release])] } }
}
