#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import { realpathSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { alerts } from './alerts.mjs'
import { install } from './install.mjs'
import { entry, isolatedEnv } from './files.mjs'

const usage = `Dependenator – kjør fra rotmappen i repoet du vil sette opp

  plan     Vis profil og filer uten å skrive
  init     Opprett oppsett og kompiler
  sync     Oppdater fra .github/dependenator.json
  check    Kontroller genererte filer lokalt
  alerts navikt/repo [navikt/repo ...]
           Les åpne Dependabot-varsler uten åpen sikkerhets-PR med lokal gh-konto

  --repo MAPPE            Velg en annen arbeidskopi
  --profile PROFIL        pnpm, gradle, gradle-unittest, next, next-demo, manual eller off
  --command KOMMANDO      Bygg og test for pnpm
  --automerge MODUS       off, preview, enabled (egen app) eller central (sentral app)
  --[no-]nightly          Aktiver behandling av køen på hverdager
  --[no-]allow-nais       Tillat rettelser i Nais-manifester
  --ref SHA               Bruk en eksplisitt versjon av navikt/dependenator
  --approve               Godkjenn endret manifest etter gjennomgang`

try {
  const options = {}
  for (const key of ['profile', 'ref', 'command', 'automerge', 'repo']) options[key] = { type: 'string' }
  for (const key of ['help', 'approve', 'nightly', 'allow-nais']) options[key] = { type: 'boolean' }
  const { values, positionals } = parseArgs({ allowPositionals: true, allowNegative: true, options })
  if (values.help || !positionals.length) {
    console.log(usage)
  } else if (positionals[0] === 'alerts') {
    if (process.env.CI || process.env.GITHUB_ACTIONS) throw Error('Kjør alerts lokalt utenfor CI.')
    if (Object.keys(values).length) throw Error('alerts tar bare reponavn.')
    const { reports, errors } = alerts(positionals.slice(1))
    for (const report of reports) console.log(report)
    for (const error of errors) console.error(error)
    if (errors.length) process.exitCode = 1
  } else {
    if (positionals.length !== 1) throw Error('Forventet én kommando. Se --help.')
    const [mode] = positionals
    const { repo, approve, 'allow-nais': nais, ...settings } = values
    if (nais !== undefined) settings.allowNais = nais
    const root = realpathSync(repo ?? '.')
    const product = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
    if (root === product) throw Error('Velg konsumentrepoet med --repo.')
    if (approve !== undefined && !['sync', 'init'].includes(mode)) throw Error('Bruk --approve med init eller sync.')
    if (mode === 'check' && Object.keys(settings).length) throw Error('check leser bare lagret oppsett.')
    if ((mode === 'init' || (mode === 'plan' && !entry(root, '.github/dependenator.json'))) && !settings.ref) {
      try {
        if (!existsSync(product + '/.git')) throw Error('Mangler Git-historikk.')
        settings.ref = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
          cwd: product, env: isolatedEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
        }).trim()
      } catch {
        if (mode !== 'plan') throw Error('Produktet har ingen commit ennå. Kjør plan eller oppgi en publisert --ref.')
        settings.ref = '0'.repeat(40)
      }
    }
    const result = install({ root, mode, settings, approve })
    const { config, files } = result
    const agent = config.profile === 'off' ? 'av' : 'Sonnet 5.6' + (config.nightly ? ' med nattkjøring' : ' på forespørsel')
    console.log('Profil ' + config.profile + ' · Automerge ' + config.automerge + ' · Agent ' + agent)
    console.log(/^0+$/.test(config.ref) ? 'Velg en publisert versjon før installasjon.' : 'navikt/dependenator@' + config.ref)
    if (result.notice) console.warn(result.notice)
    for (const message of result.conflicts ?? []) console.warn('Må løses før installasjon. ' + message)
    if (config.nightly && config.profile !== 'off') {
      console.log('Velg et fast tidspunkt kl. 00.30–01.47 i Europe/Oslo for versjonsoppdateringer i .github/dependabot.yml. Da får CI tid før nattvurderingene kl. 03.23 og 05.23. Se docs/tidsplan.md.')
    }
    if (mode === 'check') console.log('Oppsettet stemmer med de genererte filene.')
    else {
      for (const name of result.remove ?? []) console.log('  Fjernes ved sync · .github/' + name)
      if (config.command) console.log('Bygg og test med ' + config.command)
      if (config.allowNais && config.profile !== 'off') console.log('Endringer i Nais-manifester er tillatt.')
      for (const file of files) console.log('  .github/' + file)
      if (config.profile === 'manual') console.log('Manuell profil. Sjekk at PR-CI lytter på ready_for_review.')
      if (config.profile !== 'off') console.log('Opprett etiketten dependenator før første kjøring.')
      console.log('Unnta genererte workflow-filer fra Dependabot. Se README.md.')
      if (config.automerge === 'enabled') console.log('Kontroller miljø, egen app og merge-kø før merge. Se docs/automerge.md.')
      if (config.automerge === 'central') console.log('Kontroller sentral tilgang, miljø uten appnøkkel og merge-kø før merge. Se docs/automerge.md.')
    }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
