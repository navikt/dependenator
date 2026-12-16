'use strict'

// Checks the change that the agent in dependenator makes to the root
// package.json. The agent may only remove dependencies, or give an existing
// dependency a new version from the registry, in the sections below. The
// workflow checks the proposed manifests and prepares the matching lockfile
// before the push. See docs/agent.md.

const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies']
const LOCKFILES = { 'pnpm-lock.yaml': 'pnpm', 'package-lock.json': 'npm' }
const UNSUPPORTED_LOCKFILES = ['npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'deno.lock']

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
// A subset of the ranges that npm accepts. A range outside the subset is
// rejected, which only stops the push.
// Keep numeric components below Number.MAX_SAFE_INTEGER, including the next
// upper bound that npm computes for partial, tilde and caret ranges.
const NUMBER = String.raw`(?:0|[1-9]\d{0,14})`
const WILDCARD = '[xX*]'
const IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`
const PRERELEASE = String.raw`-${IDENTIFIER}(?:\.${IDENTIFIER})*`
const BUILD = String.raw`\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*`
// A prerelease or build needs a full version, as in semver.
const FULL_VERSION = String.raw`${NUMBER}\.${NUMBER}\.${NUMBER}(?:${PRERELEASE})?(?:${BUILD})?`
// Wildcards can replace only trailing numeric components: npm can treat 1.x.2
// as a dist-tag, while 1.2.x is a range.
const PARTIAL_VERSION = String.raw`(?:${NUMBER}(?:\.${NUMBER})?(?:\.${WILDCARD})?|${NUMBER}\.${WILDCARD}\.${WILDCARD}|${WILDCARD}(?:\.${WILDCARD}){0,2})`
const VERSION = String.raw`v?(?:${FULL_VERSION}|${PARTIAL_VERSION})`
const COMPARATOR = new RegExp(String.raw`^(?:[<>]=?|=|\^|~)?${VERSION}$`)
const HYPHEN_RANGE = new RegExp(String.raw`^${VERSION} - ${VERSION}$`)
const ALIAS = /^npm:((?:@[^@/\s]+\/)?[^@/\s]+)@(.+)$/

// The names come from the agent and end up in a PR comment and in GITHUB_OUTPUT.
function safeName(name) {
  return String(name).replace(/[^A-Za-z0-9@/._~-]/g, '?').slice(0, 100)
}

function isRange(spec) {
  if (typeof spec !== 'string' || spec.length === 0 || spec.length > 100) return false
  return spec.split('||').every((set) => {
    const trimmed = set.trim()
    if (HYPHEN_RANGE.test(trimmed)) return true
    // npm accepts a space between the operator and the version.
    const comparators = trimmed.replace(/([<>]=?|=|\^|~)\s+/g, '$1').split(/\s+/)
    return trimmed !== '' && comparators.every((comparator) => COMPARATOR.test(comparator))
  })
}

// A version from the registry: a semver range, or an npm alias with a range.
// Returns the package it resolves to, or null for anything else.
function registryPackage(name, spec) {
  if (isRange(spec)) return name
  const alias = typeof spec === 'string' ? spec.match(ALIAS) : null
  if (alias && PACKAGE_NAME.test(alias[1]) && isRange(alias[2])) return alias[1]
  return null
}

// JSON.parse keeps the last of two equal keys, but another tool may read the
// first. A duplicate key could therefore hide a script from the check.
function findDuplicateKey(text) {
  const stack = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const top = stack.at(-1)
    if (char === '"') {
      let end = i + 1
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1
      if (top?.expectKey) {
        const key = JSON.parse(text.slice(i, end + 1))
        if (top.keys.has(key)) return key
        top.keys.add(key)
        top.expectKey = false
      }
      i = end
    } else if (char === '{') stack.push({ keys: new Set(), expectKey: true })
    else if (char === '[') stack.push(null)
    else if (char === '}' || char === ']') stack.pop()
    else if (char === ',' && top) top.expectKey = true
  }
  return null
}

function parse(text, label, problems) {
  if (typeof text !== 'string') {
    problems.push(`${label} package.json mangler`)
    return null
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    problems.push(`${label} package.json er ikke gyldig JSON`)
    return null
  }
  if (!isPlainObject(value)) {
    problems.push(`${label} package.json er ikke et objekt`)
    return null
  }
  const duplicate = findDuplicateKey(text)
  if (duplicate !== null) {
    problems.push(`${label} package.json har nøkkelen \`${safeName(duplicate)}\` flere ganger`)
    return null
  }
  return value
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function withoutSections(manifest) {
  return Object.fromEntries(Object.entries(manifest).filter(([key]) => !SECTIONS.includes(key)))
}

// Compares the package.json before and after the agent's change. Returns
// whether the file changed at all, the removed and updated dependencies as
// section.name, and the problems that make the change unacceptable.
function checkPackageJsonChange(baseText, nextText) {
  const problems = []
  const base = parse(baseText, 'Den opprinnelige', problems)
  const next = parse(nextText, 'Den nye', problems)
  const result = { changed: baseText !== nextText, removed: [], updated: [], problems }
  if (!base || !next) return result

  const otherKeys = new Set([...Object.keys(withoutSections(base)), ...Object.keys(withoutSections(next))])
  for (const key of otherKeys) {
    if (!isDeepStrictEqual(base[key], next[key])) problems.push(`\`${safeName(key)}\` er endret`)
  }

  for (const section of SECTIONS) {
    // Only a missing section counts as empty. null is not an object.
    const before = Object.hasOwn(base, section) ? base[section] : {}
    const after = Object.hasOwn(next, section) ? next[section] : {}
    if (!Object.hasOwn(base, section) && Object.hasOwn(next, section)) {
      problems.push(`\`${section}\` er ny`)
      continue
    }
    if (!isPlainObject(before)) {
      problems.push(`\`${section}\` var ikke et objekt fra før`)
      continue
    }
    if (!isPlainObject(after)) {
      problems.push(`\`${section}\` er ikke et objekt`)
      continue
    }
    for (const name of Object.keys(before)) {
      if (!Object.hasOwn(after, name)) result.removed.push(`${section}.${safeName(name)}`)
    }
    for (const [name, spec] of Object.entries(after)) {
      const label = `\`${section}.${safeName(name)}\``
      if (!Object.hasOwn(before, name)) {
        problems.push(`${label} er ny`)
      } else if (spec !== before[name]) {
        const from = registryPackage(name, before[name])
        const to = registryPackage(name, spec)
        if (!from) problems.push(`${label} har ikke en versjon fra registryet fra før`)
        else if (!to) problems.push(`${label} har fått en versjon som ikke er en semver-range fra registryet`)
        else if (from !== to) problems.push(`${label} peker på en annen pakke`)
        else result.updated.push(`${section}.${safeName(name)}`)
      }
    }
  }
  return result
}

// The workflow updates the lockfile with the tool that the repository uses.
function lockfileFor(fileNames) {
  const files = new Set(fileNames)
  const unsupported = UNSUPPORTED_LOCKFILES.filter((file) => files.has(file))
  const supported = Object.keys(LOCKFILES).filter((file) => files.has(file))
  if (unsupported.length > 0) {
    return { tool: null, lockfile: null, problem: `workflowen kan ikke oppdatere ${unsupported.join(', ')}` }
  }
  if (supported.length > 1) return { tool: null, lockfile: null, problem: `repoet har flere lockfiler: ${supported.join(', ')}` }
  const [lockfile] = supported
  if (!lockfile) return { tool: null, lockfile: null, problem: 'repoet har ingen pnpm-lock.yaml eller package-lock.json som workflowen kan oppdatere' }
  return { tool: LOCKFILES[lockfile], lockfile, problem: null }
}

// node package-json.js <base package.json> <new package.json> <repository root>
// A missing new file counts as a deleted package.json. Writes the outputs
// changed, tool, lockfile and reason, and fails when the change is rejected.
function main([basePath, nextPath, root]) {
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
  const result = checkPackageJsonChange(read(basePath), read(nextPath))
  const { tool, lockfile, problem } = lockfileFor(fs.readdirSync(root))
  const problems = result.changed && problem ? [...result.problems, problem] : result.problems
  const reason = problems.join('; ').slice(0, 1000)
  const outputs = { changed: String(result.changed), tool: tool ?? '', lockfile: lockfile ?? '', reason }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''))
  }
  console.log(`Fjernet: ${result.removed.join(', ') || 'ingen'}`)
  console.log(`Ny versjon: ${result.updated.join(', ') || 'ingen'}`)
  if (problems.length > 0) {
    console.log(`::error::Endringen i package.json avvises: ${reason}`)
    return 1
  }
  console.log(result.changed ? `Endringen i package.json er tillatt. Lockfil: ${lockfile ?? 'ingen'}.` : 'package.json er ikke endret.')
  return 0
}

if (require.main === module) process.exitCode = main(process.argv.slice(2).map((arg) => path.resolve(arg)))

module.exports = { checkPackageJsonChange, lockfileFor }
