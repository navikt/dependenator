'use strict'

const { execFileSync } = require('node:child_process')
const REPO = 'navikt/teamesyfo-github-actions-workflows'
const SHA = /^[a-f0-9]{40}$/
const FILES = ['gradle-dependency-submission.yaml', 'next-app-v2.yaml']
const STEP = /^( +(?:- )?uses: )(actions\/checkout|actions\/setup-java|gradle\/actions\/dependency-submission|mikefarah\/yq|nais\/deploy\/actions\/deploy|gacts\/github-slug)@([a-f0-9]{40})(?: +# v?\d+(?:\.\d+){0,2})?$/

// Verify the changed lines are active step calls, never script text.
const inspect = String.raw`
require 'json'
require 'psych'
def walk(n, path, lines)
  exit 1 if path.size > 24 || n.alias? || n.anchor || n.tag
  if n.mapping?
    seen = {}
    n.children.each_slice(2) do |k, v|
      exit 1 unless k.scalar? && !k.anchor && !k.tag && !seen[k.value.downcase]
      seen[k.value.downcase] = true
      if path.size == 4 && path[0] == "jobs" && path[2] == "steps" && path[3].nil? && k.value == "uses"
        lines.delete(k.start_line.to_s) if v.scalar? && v.value == lines[k.start_line.to_s]
      end
      walk(v, path + [k.value], lines)
    end
  elsif n.sequence?
    n.children.each { |item| walk(item, path + [nil], lines) }
  end
end
JSON.parse(STDIN.read).each do |text, lines|
  stream = Psych.parse_stream(text)
  exit 1 unless stream.children.size == 1
  walk(stream.children.first.root, [], lines)
  exit 1 unless lines.empty?
end
`

function diff(before, after) {
  const a = before.split('\n'), b = after.split('\n')
  if (a.length !== b.length) return
  const changes = [], left = {}, right = {}
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue
    const old = STEP.exec(a[i]), next = STEP.exec(b[i])
    if (!old || !next || old[1] !== next[1] || old[2] !== next[2] || old[3] === next[3] || changes.length >= 8) return
    changes.push({ action: old[2], from: old[3], to: next[3] })
    left[i] = old[2] + '@' + old[3]
    right[i] = next[2] + '@' + next[3]
  }
  if (changes.length) execFileSync('ruby', ['--disable-gems', '-e', inspect], {
    input: JSON.stringify([[before, left], [after, right]]), timeout: 2000, stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  })
  return changes
}

async function evidence(pin, read, request = fetch) {
  try {
    const { workflow, from, to } = pin
    if (!FILES.some(name => workflow === REPO + '/.github/workflows/' + name) || !SHA.test(from) ||
        !SHA.test(to) || from === to) return {}
    const signal = AbortSignal.timeout(6500)
    let remaining = 4 * 1024 * 1024
    async function get(suffix) {
      const res = await request('https://api.github.com/repos/' + REPO + '/git/' + suffix,
        { redirect: 'error', credentials: 'omit', signal, headers: { Accept: 'application/vnd.github+json' } })
      if (res.status !== 200 || res.redirected || res.headers.has('link')) throw Error()
      const chunks = []
      for await (const chunk of res.body) {
        remaining -= chunk.length
        if (remaining < 0) throw Error()
        chunks.push(chunk)
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    }
    const texts = await Promise.all([from, to].map(async sha => {
      const commit = await get('commits/' + sha)
      if (commit.sha !== sha || !SHA.test(commit.tree.sha)) throw Error()
      const tree = await get('trees/' + commit.tree.sha + '?recursive=1')
      if (tree.sha !== commit.tree.sha) throw Error()
      const files = tree.tree.filter(entry => entry.path === workflow.slice(REPO.length + 1))
      if (tree.truncated !== false || files.length !== 1 || !SHA.test(files[0].sha)) throw Error()
      const blob = await get('blobs/' + files[0].sha)
      return read(() => blob, files[0])
    }))
    const changes = diff(...texts)
    if (changes) return { workflow, from, to, changes }
  } catch { /* Optional context. Do not expose response data or errors. */ }
  return {}
}

if (require.main === module) {
  const { callerPin, read } = require('./workflow-pin.cjs')
  Promise.resolve().then(() => evidence(callerPin(process.env), read))
    .catch(() => ({})).then(result => console.log(JSON.stringify(result)))
}

module.exports = { evidence }
