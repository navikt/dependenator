'use strict'

const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const { NONE } = require('../../dependency-validation-report/changes.js')

const SHA = /^[a-f0-9]{40}$/
const CALL = /^( +uses: )([\w-]+\/[\w-][\w.-]*\/\.github\/workflows\/[\w-][\w.-]*\.ya?ml)@([a-f0-9]{40})(?: +# v?(\d+\.\d+\.\d+))?$/
const MARKER = /^<!-- dependenator-unchanged-workflow ([a-f0-9]{40}) -->\n/
const LIMIT = 96 * 1024

function verifyShape(input) {
  // Only parse data on stdin. No workspace, shell or tokens in the parser.
  execFileSync('ruby', ['--disable-gems', join(__dirname, 'workflow-shape.rb')], {
    input: JSON.stringify(input), env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    timeout: 3000, stdio: ['pipe', 'ignore', 'ignore'],
  })
}

function decode(blob, expected) {
  if (blob.encoding !== 'base64' || blob.sha !== expected || !SHA.test(expected) ||
      !Number.isSafeInteger(blob.size) || blob.size > LIMIT || typeof blob.content !== 'string') throw Error('Unexpected blob')
  const bytes = Buffer.from(blob.content, 'base64')
  if (bytes.length !== blob.size || bytes.includes(0)) throw Error('Incomplete workflow')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

// Compare both complete caller files on the verified Dependabot commit. A
// patch excerpt cannot prove that a uses line is in a job or the only change.
async function changedPin({ github, owner, repo }, head, workflow) {
  const request = { redirect: 'error', signal: AbortSignal.timeout(10_000) }
  const { data } = await github.rest.repos.getCommit({ owner, repo, ref: head, request })
  const file = data.files?.[0]
  if (data.sha !== head || data.parents?.length !== 1 || !SHA.test(data.parents[0].sha) ||
      data.files?.length !== 1 || file.status !== 'modified' || file.previous_filename ||
      file.additions !== 1 || file.deletions !== 1 || !SHA.test(file.sha) ||
      !/^\.github\/workflows\/[\w-][\w.-]*\.ya?ml$/.test(file.filename) || /\.lock\.ya?ml$/.test(file.filename)) return
  const read = async ref => {
    const { data: blob } = await github.rest.repos.getContent({ owner, repo, ref, path: file.filename, request })
    if (blob.type !== 'file' || blob.path !== file.filename) throw Error('Unexpected caller')
    return decode(blob, ref === head ? file.sha : blob.sha)
  }
  const [before, after] = await Promise.all([read(data.parents[0].sha), read(head)])
  const old = before.split('\n'), next = after.split('\n')
  const i = old.findIndex((line, index) => line !== next[index])
  if (i < 0 || old.length !== next.length || old.some((line, index) => index !== i && line !== next[index])) return
  const from = CALL.exec(old[i]), to = CALL.exec(next[i])
  if (!from || !to || from[1] !== to[1] || from[2] !== workflow.name || to[2] !== workflow.name || from[3] === to[3] ||
      (to[4] ?? to[3]) !== workflow.version) return
  verifyShape({ before, after, before_uses: from[2] + '@' + from[3], after_uses: to[2] + '@' + to[3] })
  return { from: from[3], to: to[3] }
}

// Use the public API without credentials. Read regular Git blobs only. The
// Contents API alone may resolve symlinks. Never follow a URL from a response.
async function identical(name, { from, to }, request) {
  const [org, repo] = name.split('/')
  const path = name.slice(org.length + repo.length + 2)
  // Both trees and the one common blob share the same deadline and byte budget.
  const signal = AbortSignal.timeout(10_000)
  let remaining = 4 * 1024 * 1024
  const read = async suffix => {
    const res = await request('https://api.github.com/repos/' + org + '/' + repo + '/git/' + suffix,
      { redirect: 'error', credentials: 'omit', signal, headers: { Accept: 'application/vnd.github+json' } })
    if (res.status !== 200 || res.redirected || res.headers.has('link')) throw Error('Incomplete response')
    let size = 0
    const chunks = []
    for await (const chunk of res.body) {
      size += chunk.length
      remaining -= chunk.length
      if (size > 2 * 1024 * 1024 || remaining < 0) throw Error('Oversized response')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  const find = async pin => {
    const tree = await read('trees/' + pin + '?recursive=1')
    const entries = tree.tree.filter(entry => entry.path === path)
    const file = entries[0]
    if (tree.truncated !== false || entries.length !== 1 || file.type !== 'blob' || file.mode !== '100644' ||
        !SHA.test(file.sha) || file.size > LIMIT) throw Error('Ambiguous tree')
    return file
  }
  const [a, b] = await Promise.all([find(from), find(to)])
  if (a.sha !== b.sha) return false
  const blob = await read('blobs/' + b.sha)
  if (blob.size !== a.size || blob.size !== b.size) throw Error('Unexpected blob size')
  verifyShape({ called: decode(blob, b.sha) })
  return true
}

const hint = '**Vil du følge opp?** Skriv `/dependenator <din melding>` i en ny kommentar, for eksempel `/dependenator Sjekk om testen også feiler på main`. Det starter en ny vurdering.'

function report(name, head, { from, to }, legacy = false) {
  const [org, repo, , , file] = name.split('/')
  const link = pin => '[`' + pin.slice(0, 12) + '`](https://github.com/' + org + '/' + repo + '/blob/' + pin + '/.github/workflows/' + file + ')'
  return '<!-- dependenator-unchanged-workflow ' + head + ' -->\n' +
    '**Dependenator · Gjennomgå oppdateringen** · PR-commit `' + head.slice(0, 12) + '`\n\n' +
    (legacy ? '' : NONE.line + '\n\n') +
    'Filen `' + file + '` er identisk i ' + link(from) + ' og ' + link(to) + '. ' +
    'Andre jobber kan fortsatt påvirkes. Dette er en filsammenligning uten egne tester. ' +
    'Kontroller diffen og PR-sjekkene før du godkjenner.'
}

async function reportUnchangedWorkflow({ api, pull, workflow, core }, request = fetch) {
  const { github, owner, repo, pull_number } = api
  const head = pull.head.sha
  if (pull.number !== pull_number || pull.commits !== 1 || pull.changed_files !== 1 || pull.draft !== false || pull.mergeable !== true ||
      !SHA.test(head) || !workflow.name.includes('/.github/workflows/') || /\.lock\.ya?ml$/.test(workflow.name)) return false
  try {
    const pins = await changedPin(api, head, workflow)
    if (!pins) return false
    if (!await identical(workflow.name, pins, request)) {
      core.info('PR #' + pull_number + ' endrer innholdet i ' + workflow.name + ' (' +
        pins.from.slice(0, 12) + ' → ' + pins.to.slice(0, 12) + '). Fortsetter med vanlig vurdering.')
      return false
    }
    // The marker is not evidence. Recompute the complete message from the
    // verified pair of pins, accepting a different PR SHA only for a rebase.
    const body = report(workflow.name, head, pins) + '\n\n' + hint
    const issue = { owner, repo, issue_number: pull_number }
    const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 })
    const marked = comments.filter(c => c.user?.login === 'github-actions[bot]' &&
      c.body?.startsWith('<!-- dependenator-unchanged-workflow '))
    if (marked.length > 1) return false
    const [prior] = marked
    const oldHead = prior?.body.match(MARKER)?.[1]
    // Only upgrade the exact previous format. Both reads must see the same text.
    const known = oldHead && [report(workflow.name, oldHead, pins) + '\n\n' + hint, report(workflow.name, oldHead, pins), report(workflow.name, oldHead, pins, true)].includes(prior.body)
    const original = c => known && Number.isSafeInteger(prior.id) && prior.id > 0 && c.id === prior.id &&
      c.user?.login === 'github-actions[bot]' && c.user.id === 41898282 && c.performed_via_github_app?.id === 15368 &&
      pull.issue_url === 'https://api.github.com/repos/' + owner + '/' + repo + '/issues/' + pull_number &&
      c.issue_url === pull.issue_url && c.body === prior.body
    if (prior && !original(prior)) return false
    const [{ data: current }, latest] = await Promise.all([
      github.rest.pulls.get({ owner, repo, pull_number }),
      prior && github.rest.issues.getComment({ owner, repo, comment_id: prior.id }),
    ])
    if (prior && !original(latest.data)) return false
    if (current.state !== 'open' || current.head.sha !== head || current.head.ref !== pull.head.ref ||
        current.head.repo?.full_name !== owner + '/' + repo || current.user?.login !== 'dependabot[bot]' ||
        current.base.ref !== pull.base.ref || current.base.sha !== pull.base.sha || current.draft !== false) {
      core.info('PR #' + pull_number + ' er endret siden valget. Hopper over.')
      return true
    }
    if (current.mergeable !== true || current.commits !== 1 || current.changed_files !== 1) return false
    if (prior?.body === body) return true
    if (prior) await github.rest.issues.updateComment({ owner, repo, comment_id: prior.id, body })
    else await github.rest.issues.createComment({ ...issue, body })
    core.info('PR #' + pull_number + ' endrer bare referansen til en identisk workflow. Krever gjennomgang.')
    return true
  } catch {
    core.info('PR #' + pull_number + ' kunne ikke bekreftes med filsammenligning. Fortsetter med vanlig vurdering.')
    return false
  }
}

module.exports = { reportUnchangedWorkflow }
