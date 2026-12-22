import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { detect, render, validate } from './render.mjs'
import { entry, isolatedEnv, object, read } from './files.mjs'

const configName = 'dependenator.json'
const stateName = 'aw/dependenator.lock.json'
const actionsLock = 'aw/actions-lock.json'
const workflow = 'workflows/'
const compiled = 'workflows/dependenator.lock.yml'
const managed = [compiled, 'workflows/dependenator.md', 'workflows/dependency-validation.yaml', 'workflows/dependenator-automerge.yaml']
const digest = body => createHash('sha256').update(body).digest('hex')
const json = data => JSON.stringify(data, null, 2) + '\n'

const pinned = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value)

function actionPins(text) {
  const lock = object(text, actionsLock)
  if (!lock.entries || typeof lock.entries !== 'object' || Array.isArray(lock.entries) ||
      Object.entries(lock.entries).some(([name, e]) => !pinned(e?.sha) || typeof e.repo !== 'string' ||
        typeof e.version !== 'string' || name !== e.repo + '@' + e.version)) {
    throw Error('Ugyldig actions-lock.json. Kontroller filen før oppdatering.')
  }
  return lock
}

function preservePins(previous, next) {
  const after = actionPins(next)
  if (previous === null) return next
  const before = actionPins(previous)
  // The action lock belongs to all agent workflows in the consumer.
  for (const key of Object.keys(before.entries)) {
    if (!isDeepStrictEqual(after.entries[key], before.entries[key])) throw Error('Kompilatoren endret en eksisterende pinne ' + key)
  }
  for (const key of Object.keys(before)) {
    if (key !== 'entries' && !isDeepStrictEqual(after[key], before[key])) throw Error('Kompilatoren endret feltet ' + key + ' i ' + actionsLock)
  }
  return isDeepStrictEqual(before, after) ? previous : next
}

// gh-aw can warn about unapproved changes and still return success. Inspect
// its machine-readable manifest before installing anything in the consumer.
function manifest(lock) {
  const header = /^# gh-aw-manifest: (.+)$/m.exec(lock)?.[1]
  if (!header) throw Error('Mangler gh-aw-manifest i kompilert workflow.')
  return object(header, compiled)
}

function verifyLock(lock, resolutions, ref) {
  const metadata = object(/^# gh-aw-metadata: (.+)$/m.exec(lock)?.[1], compiled)
  const m = manifest(lock)
  const selector = 'navikt/dependenator/actions/automerge/selector'
  if (metadata.strict !== true || metadata.agent_id !== 'copilot' || metadata.agent_model !== 'claude-sonnet-5.6' ||
      m.threat_detection?.mode !== 'enabled' || !m.actions?.some(a => a.repo === selector && a.sha === ref)) {
    throw Error('Kontroller modell, sikkerhetsinnstillinger og velger i kompilert workflow.')
  }
  const { entries } = actionPins(resolutions)
  for (const action of m.actions) {
    const key = action.repo + '@' + action.version
    if (!pinned(action.sha) || (action.repo === selector && action.sha !== ref) ||
        (action.repo === 'github/gh-aw-actions/setup' && !Object.hasOwn(entries, key)) ||
        (Object.hasOwn(entries, key) && entries[key].sha !== action.sha)) {
      throw Error('Avvik i action-pinne for ' + action.repo)
    }
  }
  if (m.plugins?.some(name => !pinned(name.split('@').at(-1))) ||
      m.containers?.some(c => !/^sha256:[a-f0-9]{64}$/.test(c.digest))) {
    throw Error('Plugin eller container mangler en fast versjon.')
  }
  return m
}

function review(previous, next) {
  const before = previous ? manifest(previous) : {}
  if (isDeepStrictEqual(before, next)) return
  const fields = new Set([...Object.keys(before), ...Object.keys(next)])
  const lines = ['Kontroller endringene i gh-aw-manifestet. Kjør på nytt med --approve for å godkjenne.']
  for (const field of fields) {
    if (isDeepStrictEqual(before[field], next[field])) continue
    const values = value => value === undefined ? [] : [value].flat().map(item => JSON.stringify(item))
    const from = values(before[field]), to = values(next[field])
    lines.push(field)
    for (const line of from) if (!to.includes(line)) lines.push('  - ' + line)
    for (const line of to) if (!from.includes(line)) lines.push('  + ' + line)
  }
  throw Error(lines.join('\n'))
}

export function compile(root, approve) {
  const options = { cwd: root, env: isolatedEnv, stdio: 'inherit' }
  execFileSync('git', ['init', '--template=', '-q', '-b', 'main'], options)
  execFileSync('gh', ['aw', 'compile', 'dependenator', '--strict', '--no-check-update', ...(approve ? ['--approve'] : [])], options)
}

// Build outside the consumer. A missing release, compiler error or rejected
// action must leave every consumer file as it was.
function generate(source, previous, ref, approve, compiler) {
  const actions = previous[actionsLock]
  const prior = previous[compiled]
  const temp = mkdtempSync(join(tmpdir(), 'dependenator-'))
  try {
    const base = join(temp, '.github')
    mkdirSync(join(base, workflow), { recursive: true })
    mkdirSync(join(base, 'aw'))
    if (actions !== null) writeFileSync(join(base, actionsLock), actions)
    if (prior !== null) writeFileSync(join(base, compiled), prior)
    writeFileSync(join(base, 'workflows/dependenator.md'), source)
    compiler(temp, approve)
    const lock = read(base, compiled)
    const resolutions = read(base, actionsLock)
    if (!lock || !resolutions) throw Error('Mangler kompilert workflow eller actions-lock.json.')
    if (prior === lock && previous['workflows/dependenator.md'] !== source) throw Error('Kompilatoren beholdt den gamle workflowen.')
    const next = verifyLock(lock, resolutions, ref)
    if (!approve) review(prior, next)
    return { [compiled]: lock, [actionsLock]: preservePins(actions, resolutions) }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function save(root, changes, previous) {
  const touched = []
  const put = (name, body) => {
    const path = join(root, '.github', name)
    if (body === null) return rmSync(path, { force: true })
    mkdirSync(dirname(path), { recursive: true })
    const tmp = path + '.' + randomUUID()
    try {
      writeFileSync(tmp, body, { flag: 'wx' })
      renameSync(tmp, path)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  for (const name of Object.keys(previous)) {
    if (read(root, '.github/' + name) !== previous[name]) throw Error('Filen endret seg underveis. Prøv igjen etter kontroll av ' + name)
  }
  try {
    for (const [name, body] of Object.entries(changes)) {
      if (body === previous[name]) continue
      put(name, body)
      touched.push(name)
    }
  } catch (error) {
    for (const name of touched.reverse()) put(name, previous[name])
    throw error
  }
  return touched
}

export function install({ root, mode, settings = {}, approve = false, compiler = compile }) {
  if (!['init', 'sync', 'check', 'plan'].includes(mode)) throw Error('Velg init, sync, check eller plan.')
  const readFile = name => read(root, '.github/' + name)
  const previous = Object.fromEntries([configName, stateName, actionsLock, ...managed].map(name => [name, readFile(name)]))
  if (mode === 'init' && previous[configName] !== null) throw Error('Oppsettet finnes. Bruk sync.')
  const current = previous[configName] === null ? null : object(previous[configName], configName)
  if (!current && ['sync', 'check'].includes(mode)) throw Error('Kjør init først.')
  const base = current ?? (settings.profile && settings.profile !== 'pnpm' ? {} : detect(root))
  const merged = { ...base, ...settings }
  if (settings.profile && settings.profile !== base.profile) {
    if (settings.profile !== 'pnpm' && settings.command === undefined) merged.command = ''
    if (settings.profile !== 'pnpm' && !settings.profile.startsWith('gradle')) merged.gradleDirectory = ''
    if (settings.profile === 'off' && settings.nightly === undefined) merged.nightly = false
  }
  const config = validate(merged)
  const files = Object.fromEntries(Object.entries(render(config)).map(([name, source]) => [workflow + name, source]))
  const state = object(previous[stateName] ?? '{}', stateName)
  if (Object.entries(state).some(([name, hash]) => !managed.includes(name) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) {
    throw Error('Ugyldig oversikt over installerte filer i ' + stateName)
  }
  if (!current && previous[stateName] !== null) throw Error('Fant en eksisterende låsefil. Kontroller dependenator.json.')
  if (current && previous[stateName] === null) throw Error('Låsefil mangler. Gjenopprett ' + stateName + '.')
  if (mode !== 'plan' && !pinned(config.ref)) throw Error('Mangler publisert commit-SHA for Dependenator.')
  if (config.profile !== 'off') {
    files[compiled] = previous[compiled]
    if (previous[actionsLock] !== null) actionPins(previous[actionsLock])
  }
  const descriptions = { config, files: Object.keys(files), conflicts: [], remove: Object.keys(state).filter(name => !(name in files)) }
  const collision = message => {
    if (mode !== 'plan') throw Error(message)
    descriptions.conflicts.push(message)
  }
  const hasWorkflow = name => ['yaml', 'yml'].some(ext => readFile('workflows/' + name + '.' + ext) !== null)
  if (config.profile !== 'off' && (hasWorkflow('dependabot-copilot-fix.lock') || readFile('workflows/dependabot-copilot-fix.md') !== null)) {
    collision('Ta vare på gammel byggeprofil og lokale tilpasninger. Fjern den gamle vurderingen og valideringen i samme PR. Se docs/migrering.md.')
  }
  const live = config.automerge === 'enabled' || config.automerge === 'central'
  // Older callers chose the app at runtime. Never infer the previous choice from the saved mode.
  if (live && settings.automerge === undefined && previous['workflows/dependenator-automerge.yaml']?.includes('vars.DEPENDENATOR_AUTOMERGE')) {
    collision('Det gamle oppsettet valgte app ved kjøring. Kjør sync med --automerge enabled for egen app, central for sentral app eller preview for lesemodus.')
  }
  if ((mode === 'plan' || live) && existingAutomerge(root)) {
    if (live) {
      collision('Fant en eksisterende automerge-workflow. Behold preview til den er erstattet.')
    } else if (mode === 'plan') {
      descriptions.notice = 'Fant en eksisterende automerge-workflow. Ved direkte overgang må du stanse den og fjerne kalleren i samme PR. Se docs/migrering.md.'
    }
  }
  for (const name of Object.keys(files).filter(file => file.endsWith('.yaml') || file.endsWith('.yml'))) {
    const alternate = name.endsWith('.yaml') ? name.slice(0, -5) + '.yml' : name.slice(0, -4) + '.yaml'
    if (readFile(alternate) !== null) collision('Fant en eksisterende workflow med samme navn i ' + alternate)
  }
  for (const name of managed) {
    const old = previous[name]
    if (!(name in files) && !Object.hasOwn(state, name)) continue
    if (old !== null && state[name] !== digest(old)) collision('Vil ikke overskrive lokale endringer i ' + name)
    if (mode === 'check' && old !== files[name]) throw Error('Kjør sync for ' + name)
  }
  if (mode === 'plan') {
    descriptions.files.push(configName, stateName)
    if (config.profile !== 'off') descriptions.files.push(actionsLock)
    return descriptions
  }
  if (mode === 'check') {
    if (config.profile !== 'off') {
      if (!files[compiled] || !previous[actionsLock]) throw Error('Kompilert workflow mangler.')
      verifyLock(files[compiled], previous[actionsLock], config.ref)
    }
    return descriptions
  }
  const changes = {}
  if (config.profile !== 'off') {
    const result = generate(files['workflows/dependenator.md'], previous, config.ref, approve, compiler)
    files[compiled] = result[compiled]
    changes[actionsLock] = result[actionsLock]
  }
  for (const name of managed) {
    if (name in files) changes[name] = files[name]
    else if (Object.hasOwn(state, name)) changes[name] = null
  }
  changes[configName] = json(config)
  changes[stateName] = json(Object.fromEntries(Object.entries(files).map(([name, body]) => [name, digest(body)])))
  return { config, files: save(root, changes, previous) }
}

function existingAutomerge(root) {
  const workflows = entry(root, '.github/workflows', true)
  if (!workflows) return false
  // Catch known callers even when the team has given its workflow a local name.
  return readdirSync(workflows).some(name => {
    if (!/\.ya?ml$/i.test(name) || name === 'dependenator-automerge.yaml') return false
    if (/^(?:dependabot-automerge(?:-caller)?|automerge-dependabot)\.ya?ml$/i.test(name)) return true
    return /^\s*(?:-\s*)?uses:\s*['"]?navikt\/(?:automerge-dependabot@|(?:teamesyfo-github-actions-workflows|dependenator)\/\.github\/workflows\/(?:dependabot-)?automerge(?:-v\d+|-app)?\.ya?ml@)/im
      .test(read(workflows, name))
  })
}
