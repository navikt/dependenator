'use strict'

const LABEL = '**Endret av Dependenator** · '
const NONE = { state: 'none', line: LABEL + 'Ingen endringer i denne vurderingen.' }
const UNKNOWN = { state: 'unknown', line: LABEL + 'Endringene kunne ikke bekreftes. Kontroller commitene i PR-en.' }
const MOVED = { state: 'unknown', line: LABEL + 'PR-en har fått en ny commit. Endringene kunne ikke bekreftes. Kontroller diffen i PR-en.' }
const SHA = /^[0-9a-f]{40}$/
const isSha = value => typeof value === 'string' && SHA.test(value)
const LOCKFILES = new Set(['pnpm-lock.yaml', 'package-lock.json'])
const PAGE_SIZE = 3
const STATUSES = new Set(['added', 'modified', 'removed', 'renamed'])

// GitHub can return rel="first" even for one commit. Accept only a link
// back to page one of this comparison. Never follow a pagination URL.
function singlePage(link, basehead) {
  if (link === undefined) return true
  if (typeof link !== 'string') return false
  const first = /^<https:\/\/api\.github\.com\/repositories\/[1-9]\d*\/compare\/([0-9a-f.]+)\?([a-z_0-9=&]+)>; rel="first"$/.exec(link)
  return first?.[1] === basehead && first[2].split('&').sort().join('&') === 'page=1&per_page=' + PAGE_SIZE
}

// The handoff binds the two endpoints. Check that the GitHub comparison
// actually contains only the pushed fix and at most one follow-up lock commit.
function confirmed(data, initial, head) {
  if (data?.status !== 'ahead' || data.base_commit?.sha !== initial || data.merge_base_commit?.sha !== initial ||
      data.behind_by !== 0 || ![1, 2].includes(data.ahead_by) || data.ahead_by !== data.total_commits ||
      !Array.isArray(data.commits) || data.commits.length !== data.total_commits || data.truncated ||
      !Array.isArray(data.files) || !data.files.length || data.files.length >= 300) return false
  let parent = initial
  for (const commit of data.commits) {
    if (!isSha(commit?.sha) || commit.sha === parent || commit.sha === initial ||
        !Array.isArray(commit.parents) || commit.parents.length !== 1 || commit.parents[0]?.sha !== parent ||
        commit.author?.id !== 41898282 || commit.author.login !== 'github-actions[bot]') return false
    parent = commit.sha
  }
  if (parent !== head) return false
  const names = new Set()
  for (const file of data.files) {
    const name = file?.filename
    if (typeof name !== 'string' || !name || name.length > 4096 || names.has(name) ||
        !STATUSES.has(file.status) || !isSha(file.sha)) return false
    names.add(name)
  }
  const locks = data.files.filter(file => LOCKFILES.has(file.filename))
  if (data.commits.length === 1) return !locks.length
  if (locks.length !== 1 || locks[0].status !== 'modified') return false
  if (names.has('pnpm-workspace.yaml')) return names.size === 2 && locks[0].filename === 'pnpm-lock.yaml'
  return names.has('package.json')
}

// Never echo a patch, URL, commit message or arbitrary path in Markdown.
// Keep the generated lockfile in the preview even for a multi-file fix.
function safeName(name) {
  if (name.length > 96) return false
  if (/secret|password|passord|private[-_]?key|token|credential|api[-_]?key|github_pat_|gh[pousr]_|[0-9]{11}|[a-f0-9]{32}/i.test(name)) return false
  return name.split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) && !part.includes('..'))
}

// Only reconstruct a literal package/version pair from the single changed
// override. Missing context, extra lines or ambiguous syntax leave filenames.
function override(files) {
  const workspace = files.find(f => f.filename === 'pnpm-workspace.yaml')
  if (files.length !== 2 || !files.some(f => f.filename === 'pnpm-lock.yaml') ||
      workspace?.status !== 'modified' || workspace.additions !== 1 || workspace.deletions !== 1 ||
      typeof workspace.patch !== 'string' || workspace.patch.length > 4096) return
  const [hunk, ...lines] = workspace.patch.split('\n')
  const i = lines.findIndex(line => line.startsWith('-'))
  if (!/^@@ -\d+,\d+ \+\d+,\d+ @@/.test(hunk) || lines[i - 1] !== ' overrides:' ||
      !lines[i + 1]?.startsWith('+') || lines.some((s, n) => n !== i && n !== i + 1 && !s.startsWith(' '))) return
  const literal = /^ {1,16}(['"]?)((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\1: {1,16}(['"]?)([0-9.]{5,26})\3$/
  const previous = lines[i].slice(1), next = lines[i + 1].slice(1)
  const [, , name, quote, from] = literal.exec(previous) ?? []
  const to = literal.exec(next)?.[4]
  const version = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/
  if (!version.test(from) || !version.test(to) || from === to || !safeName(name.replace(/^@/, '')) ||
      previous.slice(0, -(from.length + quote.length)) + to + quote !== next) return
  return '`' + name + '` ' + from + ' → ' + to + ' · '
}

// Only describe a specific Gradle removal if the complete deletion on both
// sides of the version catalog reference matches. Never quote source text.
function removed(file) {
  if (file?.status !== 'modified' || file.additions !== 0 || !Number.isSafeInteger(file.deletions) ||
      file.changes !== file.deletions || typeof file.patch !== 'string' || file.patch.length > 16_384) return []
  const lines = file.patch.split('\n')
  if (!lines[0].startsWith('@@ ') || lines.some(line => !/^(?:@@ | |-)/.test(line))) return []
  const deleted = lines.filter(line => line.startsWith('-')).map(line => line.slice(1).trim())
  if (deleted.length !== file.deletions) return []
  return deleted.filter(line => line && !line.startsWith('//'))
}

// Recognize the removed catalog entry, its use as a platform, and the
// version guard in the same helper. Source identifiers never enter Markdown.
function gradleRemoval(files) {
  if (files.length !== 2) return
  const catalog = removed(files.find(f => /^(?:.*\/)?gradle\/libs\.versions\.toml$/.test(f.filename)))
  const entries = catalog.filter(line => line.includes('version.ref'))
  if (entries.length !== 1) return
  const entry = /^([\w-]+) *= *\{ *module *= *"([\w.-]+:[\w.-]+-bom)", *version\.ref *= *"([\w-]+)" *\}$/.exec(entries[0])
  if (!entry || !catalog.some(line => /^([\w-]+) *= *"[0-9][\w.-]*"$/.exec(line)?.[1] === entry[3])) return
  const code = removed(files.find(f => /^(?:.*\/)?build\.gradle\.kts$/.test(f.filename)))
  const alias = 'libs.' + entry[1].replace(/[-_]/g, '.')
  const index = code.findIndex(line => line === 'bom = ' + alias + ',')
  const call = /^(\w+)\($/.exec(code[index - 1])
  if (!call) return
  const declaration = code.indexOf('fun DependencyHandler.' + call[1] + '(')
  if (declaration < 0) return
  const body = code.slice(declaration + 1)
  if (body.some(line => line.startsWith('fun '))) return
  const expected = /^(\w+) = "[0-9][\w.-]*",?$/.exec(code[index + 1])
  const current = body.map(line => /^val (\w+) = libs\.versions\.([\w.]+)\.get\(\)$/.exec(line)).find(Boolean)
  if (!expected || !current || !body.some(line => /^add\("[\w-]+", platform\(bom\)\)$/.test(line)) ||
      !body.some(line => ['check', 'require'].some(fn => line === fn + '(' + current[1] + ' == ' + expected[1] + ') {'))) return
  const platform = entry[2] === 'io.netty:netty-bom' ? 'Netty-BOM-en' : 'BOM-en'
  const guard = current[2] === 'ktor' ? 'versjonskontrollen for Ktor' : 'versjonskontrollen'
  return 'Fjernet den eksplisitte ' + platform + ' og ' + guard + ' · '
}

function lineCounts(files) {
  let added = 0, removed = 0
  for (const { additions, deletions, changes } of files) {
    if (![additions, deletions].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000) ||
        changes !== additions + deletions) return ''
    added += additions
    removed += deletions
  }
  const lines = n => n + (n === 1 ? ' linje' : ' linjer')
  if (!added && !removed) return ''
  if (!added) return 'Fjernet ' + lines(removed) + ' · '
  return 'La til ' + lines(added) + (removed ? ' og fjernet ' + lines(removed) : '') + ' · '
}

function preview(files) {
  const description = override(files) ?? gradleRemoval(files) ?? lineCounts(files)
  const names = files.map(file => file.filename).filter(name => safeName(name) &&
    /\.(?:[cm]?[jt]sx?|css|scss|astro|graphql|json|snap|kt|java|kts|toml|ya?ml)$/.test(name))
  const lock = names.find(name => LOCKFILES.has(name))
  const list = names.filter(name => name !== lock).slice(0, lock ? 2 : 3)
  if (lock) list.push(lock)
  const count = files.length + (files.length === 1 ? ' fil' : ' filer')
  if (!list.length) return description + count + ' (filnavn skjult)'
  const shown = list.map(name => '`' + name + '`').join(', ')
  return description + (list.length === files.length ? shown : count + ', blant annet ' + shown)
}

async function changeSummary({ github, repo, initial, head }) {
  if (!isSha(initial) || !isSha(head)) return UNKNOWN
  if (initial === head) return NONE
  const { owner, repo: name } = repo ?? {}
  if (typeof owner !== 'string' || typeof name !== 'string' ||
      !/^[a-zA-Z0-9-]{1,39}$/.test(owner) || !/^[\w-][\w.-]{0,99}$/.test(name)) return MOVED
  const basehead = initial + '...' + head
  try {
    const { data, headers } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
      owner, repo: name, basehead, per_page: PAGE_SIZE, request: { signal: AbortSignal.timeout(10_000), redirect: 'error' },
    })
    // GitHub's first page includes at most 300 files. Reject ambiguous or
    // incomplete lists instead of counting the files on a partial page.
    if (!singlePage(headers?.link, basehead) || Number(headers?.['content-length']) > 4 * 1024 * 1024 ||
        !confirmed(data, initial, head)) return MOVED
    const url = 'https://github.com/' + owner + '/' + name + '/compare/' + basehead
    return { state: 'changed', line: LABEL + preview(data.files) + ' · [Se rettelsen](' + url + ')' }
  } catch {
    return MOVED
  }
}

module.exports = { changeSummary, NONE, UNKNOWN }
