'use strict'

const { execFileSync } = require('node:child_process')

const SHA = /^[a-f0-9]{40}$/
const PIN = /^( +uses: [a-zA-Z0-9-]+\/[\w-][\w.-]*\/\.github\/workflows\/[\w-][\w.-]*\.ya?ml@)([a-f0-9]{40})(?: +# v?\d+\.\d+\.\d+)?$/
const LIMIT = 96 * 1024

// Read syntax only. A matching line inside a script, a comment or a job
// step is not a reusable workflow call. Never pass GH_TOKEN to the parser.
const parse = String.raw`
require "json"
require "psych"
def visit(node, path, line)
  exit 1 if path.size > 24 || node.alias? || node.anchor || node.tag
  if node.mapping?
    seen = {}
    node.children.each_slice(2) do |key, value|
      exit 1 unless key.scalar? && !key.tag && !key.anchor && key.value.match?(/\A[\w-]+\z/)
      exit 1 if seen[key.value.downcase]
      seen[key.value.downcase] = true
      if key.start_line == line && key.value == "uses" && path.size == 2 && path.first == "jobs"
        exit 1 unless value.scalar? && value.start_line == line && value.end_line == line && value.value == @pin
        @job = path.last
      end
      visit(value, path + [key.value], line)
    end
  elsif node.sequence?
    node.children.each { |child| visit(child, path + [nil], line) }
  elsif !node.scalar?
    exit 1
  end
end
line, *documents = JSON.parse(STDIN.read)
jobs = documents.map do |text|
  @job = nil
  @pin = text.lines.fetch(line).split.fetch(1)
  stream = Psych.parse_stream(text)
  exit 1 unless stream.children.size == 1
  visit(stream.children.first.root, [], line)
  exit 1 unless @job
  @job
end
exit 1 unless jobs.uniq.length == 1
`

function get(endpoint) {
  const raw = execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', '--include', endpoint], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  })
  const [headers, body, extra] = raw.split(/\r?\n\r?\n/)
  if (extra !== undefined || !/^HTTP\/[\d.]+ 200\b/.test(headers) || /^link:/im.test(headers)) throw Error()
  return JSON.parse(body)
}

function tree(api, sha) {
  if (!SHA.test(sha)) throw Error()
  const data = api('git/trees/' + sha + '?recursive=1')
  if (data.sha !== sha || data.truncated !== false || !Array.isArray(data.tree)) throw Error()
  const entries = new Map(data.tree.map(entry => {
    if (typeof entry.path !== 'string' || !entry.path || !SHA.test(entry.sha) ||
        !['blob', 'tree', 'commit'].includes(entry.type) || !/^[0-7]{6}$/.test(entry.mode)) throw Error()
    return [entry.path, entry]
  }))
  if (entries.size !== data.tree.length) throw Error()
  return entries
}

function read(api, entry) {
  if (entry.type !== 'blob' || entry.mode !== '100644' || !SHA.test(entry.sha) ||
      !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > LIMIT) throw Error()
  const blob = api('git/blobs/' + entry.sha)
  if (blob.sha !== entry.sha || blob.encoding !== 'base64' || blob.size !== entry.size || typeof blob.content !== 'string') throw Error()
  const bytes = Buffer.from(blob.content, 'base64')
  if (bytes.length !== blob.size || bytes.includes(0) || blob.content.replaceAll('\n', '') !== bytes.toString('base64')) throw Error()
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

// This narrows the local CodeQL language matrix only. It says nothing about
// the safety of the referenced workflow or eligibility for automatic merge.
function verify({ GITHUB_REPOSITORY: repo, HEAD_SHA: head, BASE_SHA: base }, request = get) {
  if (!/^[a-zA-Z0-9-]{1,39}\/[\w-][\w.-]{0,99}$/.test(repo) || !SHA.test(head) || !SHA.test(base) || base === head) return false
  const api = path => request('repos/' + repo + '/' + path)
  const data = api('commits/' + head)
  const file = data.files?.[0]
  if (data.sha !== head || !Array.isArray(data.parents) || data.parents.length !== 1 || data.parents[0].sha !== base ||
      data.author?.login !== 'dependabot[bot]' || data.author.id !== 49699333 ||
      data.committer?.login !== 'web-flow' || data.committer.id !== 19864447 ||
      data.commit?.verification?.verified !== true || data.commit.verification.reason !== 'valid' ||
      data.truncated || !Array.isArray(data.files) || data.files.length !== 1 ||
      file.status !== 'modified' || Object.hasOwn(file, 'previous_filename') || file.additions !== 1 || file.deletions !== 1 ||
      !/^\.github\/workflows\/[\w-][\w.-]*\.ya?ml$/.test(file.filename) || /\.lock\.ya?ml$/i.test(file.filename)) return false
  const parent = api('git/commits/' + base)
  if (parent.sha !== base) return false
  const before = tree(api, parent.tree.sha), after = tree(api, data.commit.tree.sha)
  if (!before.has('.github') || !before.has('.github/workflows') || !SHA.test(file.sha) ||
      before.get(file.filename)?.sha === file.sha || before.size !== after.size || after.get(file.filename)?.sha !== file.sha) return false
  for (const [path, a] of before) {
    const b = after.get(path)
    if (!b || b.type !== a.type || b.mode !== a.mode) return false
    if (path === '.github' || path === '.github/workflows') {
      if (a.type !== 'tree') return false
    } else if (path !== file.filename && b.sha !== a.sha) return false
  }
  const documents = [before, after].map(entries => read(api, entries.get(file.filename)))
  const [a, b] = documents.map(text => text.split('\n'))
  const i = a.findIndex((line, index) => line !== b[index])
  if (i < 0 || a.length !== b.length || a.some((line, index) => index !== i && line !== b[index])) return false
  const from = PIN.exec(a[i]), to = PIN.exec(b[i])
  if (!from || !to || from[1].includes('..') || from[1] !== to[1] || from[2] === to[2] || /\.lock\.ya?ml@$/i.test(from[1])) return false
  execFileSync('ruby', ['--disable-gems', '-e', parse], {
    input: JSON.stringify([i, ...documents]), timeout: 3000, stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  })
  return { workflow: from[1].trim().slice(6, -1), from: from[2], to: to[2] }
}

// The trusted preflight supplies the exact signed head. Its only parent
// provides the old caller for evidence, never for the validation matrix.
function callerPin({ GITHUB_REPOSITORY: repo, HEAD_SHA: head, PR_NUMBER: number }) {
  if (!/^[a-zA-Z0-9-]{1,39}\/[\w-][\w.-]{0,99}$/.test(repo) || !SHA.test(head) || !/^[1-9]\d*$/.test(number)) return
  const pull = get('repos/' + repo + '/pulls/' + number)
  if (pull.state !== 'open' || pull.commits !== 1 || pull.changed_files !== 1 || pull.head.sha !== head ||
      pull.head.repo.full_name !== repo || pull.base.repo.full_name !== repo || pull.user.login !== 'dependabot[bot]' ||
      !pull.head.ref.startsWith('dependabot/github_actions/')) return
  const endpoint = 'repos/' + repo + '/commits/' + head
  const commit = get(endpoint)
  return verify({ GITHUB_REPOSITORY: repo, HEAD_SHA: head, BASE_SHA: commit.parents[0].sha },
    path => path === endpoint ? commit : get(path))
}

function workflowPin(env, request) {
  try {
    return Boolean(verify(env, request))
  } catch {
    // API, decoding or parser errors retain all configured languages.
    return false
  }
}

if (require.main === module && !workflowPin(process.env)) process.exitCode = 1

module.exports = { workflowPin, callerPin, read }
