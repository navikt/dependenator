'use strict'

// Checks that a Dependabot pull request, with any earlier fix from
// dependenator, changes nothing that decides how npm or pnpm installs
// the project, except the package.json files that package-json.js accepts and
// the root lockfile. Installation also permits one matching pnpm override
// after verification of the complete change. The check covers every
// package.json in the repository. Run it in a trusted
// checkout that has both commits. With --paths it checks that the agent's own
// commit stays within the same file types before the push. See
// docs/agent.md.

const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { checkPackageJsonChange, lockfileFor } = require('./package-json.js')

// Source, test and Gradle files that the agent may change. They do not affect
// the dependency install. Keep in step with allowed-files in the shared
// workflow.
const SOURCE = /\.(?:[cm]?[jt]sx?|css|scss|astro|graphql|json|snap|kt|java)$/
const GRADLE = /(?:^|\/)(?:build\.gradle\.kts|libs\.versions\.toml)$/
const LOCKFILES = new Set(['pnpm-lock.yaml', 'package-lock.json'])
const WORKSPACE = 'pnpm-workspace.yaml'
// Files that a package manager reads besides package.json and the root
// lockfile, in any directory. Several match SOURCE.
const MANAGER = /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.?pnpmfile\.[cm]?js|\.pnp\.c?js|\.pnp\.loader\.mjs|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|bunfig\.toml|deno\.(?:json|jsonc|lock)|package\.(?:json5|yaml)|pnpm-workspace\.yaml)$/
const REGULAR = /^100(?:644|755)$/

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

// Returns the reason a changed path is not accepted, or null. Manifests are
// checked separately.
function pathProblem(file, { workflows }) {
  const parts = file.split('/')
  const name = parts.at(-1)
  if (/[\0-\x1f\x7f]/.test(file)) return 'har et ugyldig filnavn'
  if (parts.includes('node_modules')) return 'ligger i node_modules'
  if (parts.length === 1 && LOCKFILES.has(file)) return null
  if (MANAGER.test(name)) return 'styrer pakkeinstallasjonen'
  if (workflows && parts.length === 3 && parts[0] === '.github' && parts[1] === 'workflows') return null
  // Mixed Gradle/pnpm projects can update their wrapper alongside a catalog.
  // Only the incoming PR's pnpm check ignores this file. Never accept it
  // as part of the agent's own change.
  if (workflows && /(?:^|\/)gradle\/wrapper\/gradle-wrapper\.properties$/.test(file)) return null
  // Nais manifests and their environment files, such as nais/envs/.env.dev.
  if ((parts[0] === '.nais' && parts.length > 1) || parts.slice(0, -1).includes('nais')) return null
  if (name === 'package.json' || SOURCE.test(name) || GRADLE.test(file)) return null
  return 'er ikke kildekode, et Nais-manifest eller en støttet pakkefil'
}

function describe(file, problem) {
  return `\`${file.replace(/[^A-Za-z0-9@/._~-]/g, '?').slice(0, 200)}\` ${problem}`
}

// Returns a problem for each path that the agent may not change.
function checkPaths(paths, { override = false } = {}) {
  // This only selects the separate guard. It must prove the exact pin from
  // the trusted base, Dependabot commit and agent tree before any push.
  if (override) return paths.length === 1 && paths[0] === WORKSPACE ? [] : ['bare rotens pnpm-workspace.yaml kan endres ved en overstyring']
  return paths.flatMap((file) => {
    const parts = file.toLowerCase().split('/')
    const name = parts.at(-1)
    const forbidden = parts.some(part => ['.git', '.github', '.gitlab', '.husky', '.vscode', '.idea', '.devcontainer', 'node_modules', 'gradle-wrapper'].includes(part))
    const nais = parts.slice(0, -1).some(part => part === 'nais' || part === '.nais')
    let problem = pathProblem(file, { workflows: false })
    if (forbidden || parts.some(part => !part || part === '.' || part === '..') || /[\\\uFFFD]/.test(file)) {
      problem = 'ligger utenfor tillatte mapper'
    } else if (LOCKFILES.has(file) || (name === 'package.json' && file !== 'package.json')) {
      problem = 'er en beskyttet pakkefil'
    } else if (nais && !/\.(?:ya?ml|json)$/.test(name) && !/^\.env\.[a-z0-9_-]+$/.test(name)) {
      problem = 'er ikke en tillatt Nais-fil'
    }
    return problem ? [describe(file, problem)] : []
  })
}

function mode(root, commit, file) {
  return git(root, ['--literal-pathspecs', 'ls-tree', commit, '--', file]).split(' ')[0]
}

// Returns { manifests, lockfile, tool, problems } for the change from base to
// head in the checkout root. The tokenless install overlays only the listed
// manifests and the PR lockfile on the trusted base.
function checkChange(base, head, { root = '.', workflows = false } = {}) {
  const problems = []
  const manifests = []
  const { tool, lockfile, problem: lockProblem } = lockfileFor(fs.readdirSync(root))
  let override
  const entries = git(root, ['diff', '--no-renames', '--name-status', '-z', base, head]).split('\0')
  entries.pop()
  for (let i = 0; i < entries.length; i += 2) {
    const status = entries[i]
    const file = entries[i + 1]
    if (workflows && tool === 'pnpm' && file === WORKSPACE) {
      try {
        override = require('./pnpm-override.js').checkOverride(base, head, { root })
        manifests.push(file)
      } catch {
        problems.push(describe(file, 'må følge én eksakt versjonsøkning i rotens package.json'))
      }
      continue
    }
    const problem = pathProblem(file, { workflows })
    if (problem) {
      problems.push(describe(file, problem))
      continue
    }
    if (file.split('/').at(-1) !== 'package.json' && !LOCKFILES.has(file)) continue
    const before = mode(root, base, file)
    if (status !== 'M' || !REGULAR.test(before) || mode(root, head, file) !== before) {
      problems.push(`\`${file}\` må være en eksisterende vanlig fil med uendret modus`)
      continue
    }
    if (LOCKFILES.has(file)) continue
    const result = checkPackageJsonChange(git(root, ['cat-file', 'blob', `${base}:${file}`]), git(root, ['cat-file', 'blob', `${head}:${file}`]))
    if (result.problems.length > 0) problems.push(`\`${file}\`: ${result.problems.join('; ')}`)
    else manifests.push(file)
  }
  if (lockProblem) problems.push(lockProblem)
  return { manifests, lockfile, tool, problems, override }
}

function report(problems) {
  const reason = problems.join('; ').replace(/[\0-\x1f\x7f]/g, '?').slice(0, 1000)
  if (problems.length > 0) console.log(`::error::Pakkeoppsettet støttes ikke: ${reason}`)
  return reason
}

// node manifests.js --paths <file> [--override]
// Checks the NUL-separated paths in <file>, the files that the agent's commit
// changes, and writes reason to GITHUB_OUTPUT.
function mainPaths(file, override) {
  const paths = fs.readFileSync(file, 'utf8').split('\0')
  if (paths.at(-1) === '') paths.pop()
  const problems = checkPaths(paths, { override })
  if (process.env.ALLOW_NAIS !== 'enabled' && paths.some(p => p.toLowerCase().split('/').slice(0, -1).some(part => part === 'nais' || part === '.nais'))) {
    problems.push('repoet tillater ikke endringer i Nais-manifester')
  }
  const reason = report(problems)
  if (process.env.GITHUB_OUTPUT && reason) fs.appendFileSync(process.env.GITHUB_OUTPUT, `reason=${reason}\n`)
  return reason ? 1 : 0
}

// node manifests.js <base> <head> <list> [--workflows]
// Writes the changed manifests to <list>, one per line, and tool, lockfile
// and reason to GITHUB_OUTPUT. --workflows is the installation mode.
function main(args) {
  if (args[0] === '--paths' && (args.length === 2 || (args.length === 3 && args[2] === '--override'))) {
    return mainPaths(args[1], args[2] === '--override')
  }
  const [base, head, list, flag] = args
  const workflows = flag === '--workflows'
  if (args.length !== (workflows ? 4 : 3) || ![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? '')) || !list) {
    console.log('::error::Bruk: manifests.js <base> <head> <liste> [--workflows]')
    return 1
  }
  const { manifests, lockfile, tool, problems, override } = checkChange(base, head, { workflows })
  const reason = report(problems)
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `tool=${tool ?? ''}\nlockfile=${lockfile ?? ''}\nreason=${reason}\n`)
    if (!reason && override) fs.appendFileSync(process.env.GITHUB_OUTPUT, `override=${JSON.stringify(override)}\n`)
  }
  fs.writeFileSync(list, manifests.map((file) => `${file}\n`).join(''))
  if (reason) return 1
  console.log(`Endrede manifester: ${manifests.join(', ') || 'ingen'}. Lockfil: ${lockfile}.`)
  return 0
}

if (require.main === module) process.exitCode = main(process.argv.slice(2))

module.exports = { checkChange, checkPaths }
