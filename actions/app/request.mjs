import { appendFileSync, closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const origins = {
  comments: 'https://dependenator.nav.no',
  automerge: 'https://dependenator-automerge.nav.no',
}

function loadReview(dir) {
  const file = join(dir, 'dependenator-review', 'dependenator-review.json')
  // Åpne én gang, følg aldri en symlenke og avgrens både fil og tillatte felt.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 65536) throw Error('Ugyldig rapportfil.')
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== bytes.length) throw Error('Ufullstendig vurdering.')
    const { number, initial, head, analysis, body } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (![number, analysis].every(n => typeof n === 'string' && /^[1-9][0-9]*$/.test(n) && Number.isSafeInteger(Number(n))) ||
        ![initial, head].every(s => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)) ||
        typeof body !== 'string' || !body.trim() || body.includes('<!--') || Buffer.byteLength(body) > 40000) {
      throw Error('Ugyldig vurdering.')
    }
    const allowed = Buffer.from(JSON.stringify({ number, initial, head, analysis, body }))
    if (!allowed.equals(bytes)) throw Error('Uventet format på vurderingen.')
    return allowed
  } finally {
    closeSync(fd)
  }
}

export async function send(env, fetchImpl = fetch, mask = value => console.log('::add-mask::' + value),
  sleep = pause, read = loadReview, published = () => {}) {
  const role = env.CAPABILITY
  if (!Object.hasOwn(origins, role)) throw Error('Ukjent tjeneste.')
  const origin = origins[role]
  const review = role === 'comments' ? read(env.RUNNER_TEMP) : undefined
  const jwtUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL)
  if (jwtUrl.protocol !== 'https:' || !jwtUrl.hostname.endsWith('.actions.githubusercontent.com') ||
      !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw Error('Mangler GitHub-identitet.')
  jwtUrl.searchParams.set('audience', origin)
  const oidc = await fetchImpl(jwtUrl, {
    headers: { authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  if (!oidc.ok) throw Error('GitHub avviste jobben.')
  const { value } = await oidc.json()
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) {
    throw Error('Ugyldig svar fra GitHub.')
  }
  mask(value)
  // Samtidige PR-er kan vente på en annen jobb i samme repo. Prøv bare på nytt
  // når tjenesten eksplisitt bekrefter at den ikke har startet behandlingen.
  const signal = AbortSignal.timeout(220_000)
  let result
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(origin + '/v1/' + role, {
      method: 'POST', headers: { authorization: 'Bearer ' + value, 'content-type': 'application/octet-stream' },
      body: review, redirect: 'error', signal,
    })
    if (response.status === 429 && attempt < 5 && (await response.json()).busy === true) {
      await sleep((2 ** attempt) * 2000 + Math.floor(Math.random() * 3000), undefined, { signal })
      continue
    }
    if (!response.ok) throw Error('Tjenesten avviste forespørselen.')
    result = await response.json()
    break
  }
  if (result.ok !== true) throw Error('Ufullstendig svar.')
  if (role === 'automerge' && Number.isSafeInteger(result.candidates) && Number.isSafeInteger(result.enqueued)) {
    return 'Kandidater ' + result.candidates + ' · lagt i kø ' + result.enqueued
  }
  const messages = new Map([['created', 'Vurdering og validering publisert.'], ['updated', 'Vurdering og validering oppdatert.'],
    ['outdated', 'En nyere vurdering eller commit har overtatt.'], ['unchanged', 'Status var allerede oppdatert.']])
  if (role !== 'comments' || !messages.has(result.status)) throw Error('Ukjent resultat.')
  if (result.status !== 'outdated') published()
  return messages.get(result.status)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const message = await send(process.env, fetch, undefined, pause, loadReview, () => {
      appendFileSync(process.env.GITHUB_OUTPUT, 'published=true\n')
    })
    console.log(message)
  } catch {
    console.error('::error::Dependenator fikk ikke bekreftet resultatet. Kontroller appens tilgang og tjenesteloggen for denne kjøringen.')
    process.exitCode = 1
  }
}
