import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const origin = 'https://dependenator-automerge.nav.no'

export async function send(env, fetchImpl = fetch, mask = value => console.log('::add-mask::' + value), sleep = pause) {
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
    const response = await fetchImpl(origin + '/v1/automerge', {
      method: 'POST', headers: { authorization: 'Bearer ' + value },
      redirect: 'error', signal,
    })
    if (response.status === 429 && attempt < 5 && (await response.json()).busy === true) {
      await sleep((2 ** attempt) * 2000 + Math.floor(Math.random() * 3000), undefined, { signal })
      continue
    }
    if (!response.ok) throw Error('Tjenesten avviste forespørselen.')
    result = await response.json()
    break
  }
  if (result.ok !== true || !Number.isSafeInteger(result.candidates) || result.candidates < 0 ||
      !Number.isSafeInteger(result.enqueued) || result.enqueued < 0 || result.enqueued > result.candidates) {
    throw Error('Ufullstendig svar.')
  }
  return 'Kandidater ' + result.candidates + ' · lagt i kø ' + result.enqueued
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await send(process.env))
  } catch {
    console.error('::error::Dependenator fikk ikke bekreftet resultatet. Kontroller appens tilgang og tjenesteloggen for denne kjøringen.')
    process.exitCode = 1
  }
}
