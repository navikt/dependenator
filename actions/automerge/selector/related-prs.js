'use strict'

const { execFileSync } = require('node:child_process')

const SHA = /^[a-f0-9]{40}$/
const VERSION = /^[~^]?\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:[.+-][\w.-]{1,24})?$/
const MANIFEST = /^(?:package\.json|libs\.versions\.toml|build\.gradle(?:\.kts)?|gradle-wrapper\.properties|Dockerfile)$/

function read(path) {
  return JSON.parse(execFileSync('gh', ['api', path], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  }))
}

// Only export short version assignments, never PR prose, commit messages or raw patches.
// A catalog key is a hint. The reviewer still needs to verify what it resolves to.
function manifest({ filename, patch }) {
  if (typeof filename !== 'string' || filename.length > 160) return []
  const parts = filename.split('/')
  if (parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '..' || part === '.')) return []
  const file = parts.at(-1)
  if (!MANIFEST.test(file) && !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(filename)) return []
  const hints = []
  if (typeof patch === 'string' && (file === 'package.json' || file === 'libs.versions.toml')) {
    for (const line of patch.slice(0, 32768).split('\n')) {
      const entry = file === 'package.json'
        ? /^\+\s*"((?:@[\w.-]+\/)?[\w.-]+)"\s*:\s*"([^"]{1,48})",?\s*$/.exec(line)
        : /^\+\s*([\w.-]+)\s*=\s*"([^"]{1,48})"\s*$/.exec(line)
      if (entry && entry[1].length <= 96 && VERSION.test(entry[2])) hints.push({ key: entry[1], version: entry[2] })
      if (hints.length === 6) break
    }
  }
  return [{ filename, hints }]
}

function relatedPullRequests({ REPO, PR_NUMBER, HEAD_SHA }, request = read) {
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(REPO) || !/^[1-9]\d*$/.test(PR_NUMBER) || !SHA.test(HEAD_SHA)) return []
  const prefix = `repos/${REPO}`
  let open
  try {
    open = request(`${prefix}/pulls?state=open&per_page=100`).filter(p =>
      Number.isSafeInteger(p?.number) && p.number > 0 && p.state === 'open' && p.user?.login === 'dependabot[bot]' &&
      p.head?.repo?.full_name === REPO && p.base?.repo?.full_name === REPO &&
      typeof p.head.ref === 'string' && typeof p.base.ref === 'string' && typeof p.draft === 'boolean' &&
      SHA.test(p.head.sha) && SHA.test(p.base.sha) && /^dependabot\/[\w-]+\//.test(p.head.ref))
  } catch {
    return []
  }
  const current = open.find(p => String(p.number) === PR_NUMBER && p.head.sha === HEAD_SHA)
  if (!current) return []
  const ecosystem = current.head.ref.split('/')[1]
  const nearby = open.filter(p => p.number !== current.number && p.base.ref === current.base.ref &&
    p.head.ref.split('/')[1] === ecosystem)
    .sort((a, b) => Math.abs(a.number - current.number) - Math.abs(b.number - current.number))
    .slice(0, 3)
  return nearby.flatMap(({ number, draft, head, base }) => {
    try {
      // Compare immutable SHAs. The checkout is shallow and a PR may include follow-up commits.
      const diff = request(`${prefix}/compare/${base.sha}...${head.sha}?per_page=1`)
      const files = diff.files.flatMap(manifest).slice(0, 4)
      return [{ number, draft, head: head.sha, url: `https://github.com/${REPO}/pull/${number}`, files }]
    } catch {
      return []
    }
  })
}

if (require.main === module) console.log(JSON.stringify(relatedPullRequests(process.env)))

module.exports = { relatedPullRequests }
