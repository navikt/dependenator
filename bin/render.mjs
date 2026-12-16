import { readFileSync, readdirSync } from 'node:fs'
import { entry, object, read } from './files.mjs'

const defaults = {
  nightly: true,
  automerge: 'off',
  allowNais: false,
  java: '25',
  gradleDirectory: '',
  command: '',
  network: [],
  instructions: '',
}

const profiles = ['pnpm', 'gradle', 'gradle-unittest', 'next', 'next-demo', 'manual', 'off']
const pin = '<full commit SHA>'
const text = file => readFileSync(new URL('../templates/' + file, import.meta.url), 'utf8')
const allowed = new Set(['ref', 'profile', ...Object.keys(defaults)])

export function detect(root) {
  const has = file => entry(root, file) !== null
  if (has('pnpm-lock.yaml') && has('package.json')) {
    const pkg = object(read(root, 'package.json'), 'package.json')
    const tasks = ['lint', 'typecheck', 'test', 'build'].filter(task => pkg.scripts?.[task])
    if (tasks.includes('test') && tasks.includes('build') && typeof pkg.packageManager === 'string' &&
        /^pnpm@\d+\.\d+\.\d+(?:\+sha(?:224|256|384|512)\.[a-f0-9]+)?$/.test(pkg.packageManager)) {
      const builds = tasks.map(task => 'pnpm run ' + task)
      // Only include simple, literal paths. Never run project scripts during detection.
      const services = has('gradlew') ? ['.'] : ['apps', 'services'].flatMap(parent => {
        const folder = entry(root, parent, true)
        if (!folder) return []
        return readdirSync(folder, { withFileTypes: true })
          .filter(dir => dir.isDirectory() && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(dir.name))
          .map(dir => parent + '/' + dir.name).filter(dir => has(dir + '/gradlew'))
      }).sort()
      for (const dir of services) builds.push(dir === '.' ? './gradlew test' : '(cd ' + dir + ' && ./gradlew test)')
      return { profile: 'pnpm', command: builds.join(' && '), ...(services.length ? { gradleDirectory: services[0] } : {}) }
    }
  }
  if (has('gradlew') && !has('pnpm-lock.yaml')) return { profile: 'gradle' }
  return { profile: 'manual' }
}

export function validate(config) {
  const unexpected = Object.keys(config).filter(name => !allowed.has(name))
  if (unexpected.length) throw Error('Ukjent innstilling ' + unexpected.join(', '))
  const c = { ...defaults, ...config }
  if (c.profile === 'off' && config.nightly === undefined) c.nightly = false
  if (typeof c.ref !== 'string' || !/^[0-9a-f]{40}$/.test(c.ref)) throw Error('Bruk full commit-SHA for Dependenator.')
  if (!profiles.includes(c.profile)) throw Error('Velg profil fra ' + profiles.join(', '))
  if (!['off', 'preview', 'enabled'].includes(c.automerge)) throw Error('automerge må være off, preview eller enabled.')
  if (typeof c.nightly !== 'boolean' || typeof c.allowNais !== 'boolean') throw Error('nightly og allowNais må være true eller false.')
  if (c.profile === 'off' && (c.automerge === 'off' || c.nightly)) throw Error('Profilen off krever automerge og tillater ikke nattlig vurdering.')
  if (typeof c.java !== 'string' || !/^[1-9][0-9]$/.test(c.java)) throw Error('Oppgi Java-versjonen med to siffer som tekst.')
  if (typeof c.gradleDirectory !== 'string' || (c.gradleDirectory && ((c.gradleDirectory !== '.' && !/^[a-zA-Z0-9_-][a-zA-Z0-9._/-]*$/.test(c.gradleDirectory)) ||
      c.gradleDirectory.split('/').includes('..') || !['pnpm', 'gradle', 'gradle-unittest'].includes(c.profile)))) {
    throw Error('Bruk en relativ gradleDirectory i prosjektet med gradle eller pnpm.')
  }
  if (typeof c.command !== 'string' || (c.profile === 'pnpm') !== Boolean(c.command.trim()) || /[\r\n]/.test(c.command)) {
    throw Error('Bare pnpm-profilen krever command. Oppgi én linje med test- og byggekommandoer.')
  }
  if (typeof c.instructions !== 'string' || [c.command, c.instructions].some(v => v.includes('{{') || v.includes('---') ||
      v.includes(pin) || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(v))) {
    throw Error('Ugyldige tegn eller Actions-uttrykk i kommando eller instruks.')
  }
  if (!Array.isArray(c.network) || !c.network.every(host => typeof host === 'string' && host.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host))) {
    throw Error('network må inneholde eksplisitte domenenavn.')
  }
  return c
}

function buildInstructions(c) {
  const gradle = c.profile === 'gradle-unittest' ? 'SPRING_PROFILES_ACTIVE=unittest ./gradlew build' : './gradlew build'
  const dir = c.gradleDirectory ? 'cd ' + c.gradleDirectory + ' && ' : ''
  const command = {
    gradle: dir + gradle, 'gradle-unittest': dir + gradle, pnpm: c.command,
    next: 'pnpm exec next typegen && pnpm exec tsc --noEmit && pnpm run lint && pnpm exec vitest run && pnpm run build',
    'next-demo': 'pnpm exec next typegen && pnpm exec tsc --noEmit && pnpm run lint && pnpm run build',
  }[c.profile]
  return [command ? 'Kjør `' + command + '` før og etter rettelsen.' :
    'Følg repoets byggeveiledning. Oppgi hva som må verifiseres manuelt.', c.instructions].filter(Boolean).join('\n\n')
}

export function render(config) {
  const c = validate(config)
  const files = {}
  function emit(name, source) {
    if (/__[A-Z_]+__/.test(source)) throw Error('Ufullstendig mal for ' + name)
    files[name] = source.replaceAll(pin, c.ref)
  }
  if (c.automerge !== 'off') {
    const live = c.automerge === 'enabled'
    emit('dependenator-automerge.yaml', text('dependenator-automerge.yaml')
      .replace('    # __LOCAL__\n', live ? "    if: vars.DEPENDENATOR_AUTOMERGE == ''\n" : '')
      .replace('  # __SCHEDULE__\n', live ? '  schedule:\n    - cron: "17,47 7-15 * * 1-5"\n      timezone: Europe/Oslo\n' : '')
      .replace('__PREVIEW__', String(!live)).replace('__ACCESS__', live ? 'write' : 'read')
      .replace('    # __SECRET__\n', live ? '    secrets:\n      DEPENDENATOR_APP_PRIVATE_KEY: ${{ secrets.DEPENDENATOR_APP_PRIVATE_KEY }}\n' : '') +
      (live ? text('automerge-app-job.yaml') : ''))
  }
  if (c.profile === 'off') return files

  const java = c.profile.startsWith('gradle') || Boolean(c.gradleDirectory)
  const packages = c.profile.startsWith('next') || c.profile === 'pnpm'
  const runtimes = [packages ? '  node:\n    version: "24"\n' : '', java ? '  java:\n    version: "' + c.java + '"\n' : ''].join('')
  const network = [...new Set([...(packages ? ['node'] : []), ...(java ? ['java'] : []), ...c.network])]
  emit('dependenator.md', text('dependenator.md')
    .replace('  # __SCHEDULE__\n', c.nightly ? '  schedule:\n    - cron: "23 3,5 * * 1-5"\n      timezone: Europe/Oslo\n' : '')
    .replace('__STAGED__', c.profile === 'manual' ? 'false' : "${{ vars.DEPENDENATOR_COMMENTS != '' }}")
    .replace('__QUEUE__', String(c.nightly))
    .replace('  # __PACKAGES__\n', packages ? '  packages: read\n' : '')
    .replace('# __RUNTIMES__\n', runtimes ? 'runtimes:\n' + runtimes : '')
    .replace('    # __NETWORK__\n', network.map(h => '    - ' + h + '\n').join(''))
    .replace('__CI__', c.profile === 'manual' ? 'ready-for-review' : 'automatic')
    .replace('__NAIS__', c.allowNais ? 'enabled' : 'disabled')
    .replace('__INSTRUCTIONS__', () => buildInstructions(c)))
  if (c.profile !== 'manual') {
    const inputs = { command: c.command, 'gradle-directory': c.gradleDirectory, 'java-version': java ? c.java : '' }
    const lines = Object.entries(inputs).filter(([,v]) => v).map(([k,v]) => '      ' + k + ': ' + JSON.stringify(v) + '\n')
    emit('dependency-validation.yaml', text('dependency-validation.yaml')
      .replaceAll('__PROFILE__', c.profile).replace('      # __INPUTS__\n', () => lines.join('')))
  }
  return files
}
