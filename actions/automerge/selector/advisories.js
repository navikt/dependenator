'use strict'

const { checkPackageJsonChange } = require('./package-json.js')

// Only these known public package names may enter a global advisory query.
// An unscoped name alone is no guarantee that a package is public.
const PUBLIC = new Set([
  'vite', 'vitest', 'next', 'astro', 'react', 'react-dom', 'react-router', 'react-router-dom',
  'storybook', '@storybook/react', '@storybook/react-vite', '@vitejs/plugin-react',
  'typescript', 'esbuild', 'rollup', 'webpack', 'postcss', 'lodash', 'lodash-es', 'axios',
  'express', 'undici', 'jsdom', 'glob', 'minimatch', 'playwright', '@playwright/test',
])
const SEVERITY = ['critical', 'high', 'medium', 'low']
const SHA = /^[0-9a-f]{40}$/
const PIN = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/
const MANIFEST = /^(?:[a-zA-Z0-9_@-][a-zA-Z0-9._@-]*\/)*package\.json$/

function compare(a, b) {
  const left = a.split('.'), right = b.split('.')
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return Number(left[i]) - Number(right[i])
  }
  return 0
}

function manifest(blob, file, expected) {
  if (blob.type !== 'file' || blob.path !== file || blob.encoding !== 'base64' || !SHA.test(blob.sha) ||
      (expected && blob.sha !== expected) || typeof blob.content !== 'string' || blob.size > 256 * 1024) {
    throw Error('Unexpected manifest')
  }
  const data = Buffer.from(blob.content, 'base64')
  if (data.length !== blob.size) throw Error('Incomplete manifest')
  return new TextDecoder('utf-8', { fatal: true }).decode(data)
}

async function upgrade(read, repo, head, count) {
  const commit = await read(`${repo}/commits/${head}`)
  if (commit.sha !== head || commit.author?.login !== 'dependabot[bot]' || commit.committer?.login !== 'web-flow' ||
      commit.commit?.verification?.verified !== true || commit.parents?.length !== 1 || !SHA.test(commit.parents[0].sha) ||
      commit.files?.length !== count || !commit.files.every(f => f.status === 'modified' && !f.previous_filename)) return
  const files = commit.files.filter(f => typeof f.filename === 'string' && f.filename.length <= 240 && MANIFEST.test(f.filename))
  if (files.length !== 1) return
  const file = files[0]
  if (file.additions !== 1 || file.deletions !== 1 || !SHA.test(file.sha)) return
  if (commit.files.some(f => f !== file && !['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].includes(f.filename))) return

  // Read immutable blobs, never the PR description or a possibly truncated patch.
  const path = `${repo}/contents/${file.filename}?ref=`
  const [before, after] = await Promise.all([
    read(path + commit.parents[0].sha).then(blob => manifest(blob, file.filename)),
    read(path + head).then(blob => manifest(blob, file.filename, file.sha)),
  ])
  const { updated, removed, problems } = checkPackageJsonChange(before, after)
  if (problems.length || removed.length || updated.length !== 1) return
  const [, section, name] = /^(dependencies|devDependencies)\.(.+)$/.exec(updated[0]) ?? []
  if (!PUBLIC.has(name)) return
  const previous = JSON.parse(before), next = JSON.parse(after)
  if (['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    .some(key => key !== section && Object.hasOwn(previous[key] ?? {}, name))) return
  const from = previous[section][name], to = next[section][name]
  if (typeof from === 'string' && typeof to === 'string' && PIN.test(from) && PIN.test(to) && compare(from, to) < 0) {
    return { package: name, from, to }
  }
}

// Cross-check the API's exact version filter. Unknown range syntax or any
// overlapping range that still includes the new version is insufficient proof.
function matches(range, version) {
  if (typeof range !== 'string' || !range.length || range.length > 128) throw Error('Unknown range')
  return range.split(',').map(term => {
    const [, op, pin] = /^(<=|>=|=|<|>)? *([0-9.]+)$/.exec(term.trim()) ?? []
    if (!PIN.test(pin)) throw Error('Unknown comparator')
    const d = compare(version, pin)
    return ({ '<': d < 0, '<=': d <= 0, '>': d > 0, '>=': d >= 0, '=': d === 0 })[op ?? '=']
  }).every(Boolean)
}

function reviewed(items, name) {
  if (!Array.isArray(items) || items.length >= 100) throw Error('Incomplete list')
  for (const item of items) {
    if (item.type !== 'reviewed' || item.withdrawn_at !== null || !SEVERITY.includes(item.severity) ||
        typeof item.ghsa_id !== 'string' || !/^GHSA-[a-z0-9]{4}(?:-[a-z0-9]{4}){2}$/.test(item.ghsa_id) ||
        item.html_url !== 'https://github.com/advisories/' + item.ghsa_id ||
        !item.vulnerabilities.some(v => v.package.ecosystem === 'npm' && v.package.name === name)) {
      throw Error('Unexpected advisory')
    }
  }
  return items
}

async function advisories({ REPO, HEAD_SHA, PR_NUMBER, GH_TOKEN }, request = fetch) {
  if (!GH_TOKEN || typeof REPO !== 'string' || !/^[a-zA-Z0-9-]{1,39}\/(?!\.{1,2}$)[\w.-]{1,100}$/.test(REPO) ||
      typeof HEAD_SHA !== 'string' || !SHA.test(HEAD_SHA) || typeof PR_NUMBER !== 'string' || !/^[1-9]\d{0,9}$/.test(PR_NUMBER)) return []
  const signal = AbortSignal.timeout(12_000)
  async function read(path) {
    const res = await request('https://api.github.com/' + path, {
      signal, redirect: 'error', headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json' },
    })
    if (res.status !== 200 || res.headers.has('link')) throw Error('Incomplete response')
    const chunks = []
    let size = 0
    for await (const chunk of res.body) {
      size += chunk.length
      if (size > 2 * 1024 * 1024) throw Error('Oversized response')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  try {
    const repo = 'repos/' + REPO
    const pull = await read(`${repo}/pulls/${PR_NUMBER}`)
    if (pull.state !== 'open' || pull.number !== Number(PR_NUMBER) || pull.user?.login !== 'dependabot[bot]' ||
        pull.head?.sha !== HEAD_SHA || pull.head.repo?.full_name !== REPO || pull.base?.repo?.full_name !== REPO ||
        pull.base.ref !== pull.base.repo.default_branch || !pull.head.ref.startsWith('dependabot/npm_and_yarn/') ||
        pull.commits !== 1 || ![1, 2].includes(pull.changed_files)) return []
    const change = await upgrade(read, repo, HEAD_SHA, pull.changed_files)
    if (!change) return []
    const list = async version => reviewed(await read('advisories?type=reviewed&ecosystem=npm&per_page=100&affects=' +
      encodeURIComponent(change.package + '@' + version)), change.package)
    const [before, after] = await Promise.all([list(change.from), list(change.to)])
    return before.filter(item => {
      if (after.some(other => other.ghsa_id === item.ghsa_id)) return false
      const ranges = item.vulnerabilities.filter(v => v.package.ecosystem === 'npm' && v.package.name === change.package)
      return ranges.some(v => matches(v.vulnerable_version_range, change.from)) &&
        !ranges.some(v => matches(v.vulnerable_version_range, change.to))
    }).sort((a, b) => SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity)).slice(0, 3)
      .map(item => ({ ghsa_id: item.ghsa_id, severity: item.severity, url: item.html_url, ...change }))
  } catch {
    return []
  }
}

if (require.main === module) advisories(process.env).then(result => console.log(JSON.stringify(result)))

module.exports = { advisories }
