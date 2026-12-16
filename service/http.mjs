import { createServer } from 'node:http'
import { createVerifier, authorize } from './identity.mjs'
import { withInstallation, activeJob } from './github.mjs'
import { publish } from './comments.mjs'
import { automerge } from './merge.mjs'

// Én replika per rolle. GitHub bekrefter at jobben fortsatt kjører, også etter omstart.
export function server(config, { verify = createVerifier({ audience: config.origin }),
  install = withInstallation, log = console.log } = {}) {
  const { capability, policy } = config
  const busy = new Set()
  const used = new Map()
  let verifying = 0
  const app = createServer({ maxHeaderSize: 20_480, requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json')
    function reply(status, data) {
      if (!res.headersSent) res.statusCode = status
      res.end(JSON.stringify(data ?? { ok: false }))
    }
    if (req.method === 'GET' && ['/internal/live', '/internal/ready'].includes(req.url)) {
      return reply(200, { ok: true })
    }
    if (req.method !== 'POST' || req.url !== '/v1/' + capability) return reply(404)
    const size = Number(req.headers['content-length'] ?? 0)
    if (req.headers['transfer-encoding'] || !Number.isSafeInteger(size) || size > 65536 ||
        (capability === 'comments' ? size < 1 || req.headers['content-type'] !== 'application/octet-stream' : size !== 0)) {
      return reply(400)
    }
    const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization)?.[1]
    if (!token) return reply(401)
    if (verifying >= 32) return reply(429, { ok: false, busy: true })
    let repository, claims
    try {
      verifying++
      claims = await verify(token)
      repository = authorize(claims, policy, capability)
    } catch {
      return reply(403)
    } finally {
      verifying--
    }
    // Bare den avgrensede filen fra GitHub. Kontroller digest før tekst tolkes.
    const chunks = []
    try {
      for await (const chunk of req) chunks.push(chunk)
    } catch {
      return reply(400)
    }
    const review = Buffer.concat(chunks)
    if (review.length !== size) return reply(400)
    const now = Date.now()
    for (const [id, expiry] of used) if (expiry <= now) used.delete(id)
    const key = [repository.id, claims.run_id, claims.run_attempt].join('/')
    if (used.has(key) || used.has('jti:' + claims.jti)) return reply(409)
    if (busy.has(repository.id) || busy.size >= 10 || used.size >= 5000) return reply(429, { ok: false, busy: true })
    used.set(key, now + 60 * 60_000)
    used.set('jti:' + claims.jti, claims.exp * 1000)
    busy.add(repository.id)
    const beat = setInterval(() => { if (!res.destroyed) res.write(' \n') }, 15_000)
    const audit = { capability, repo: repository.id, run: claims.run_id, attempt: claims.run_attempt }
    let stage = 'installation'
    try {
      const result = await install(config, repository, async request => {
        stage = 'job'
        const active = await activeJob(request, repository, claims, capability)
        stage = capability
        const outcome = capability === 'comments'
          ? await publish({ request, repository, config, claims, review, ...active })
          : await automerge({ request, repository, slug: config.slug })
        stage = 'revoke'
        return outcome
      })
      log(JSON.stringify({ ...audit, ok: true, ...result }))
      reply(200, { ok: true, ...result })
    } catch {
      // Unngå å logge hoder, tokens, PR-tekst eller feilsvar fra GitHub.
      log(JSON.stringify({ ...audit, ok: false, stage }))
      reply(502, { ok: false, stage })
    } finally {
      clearInterval(beat)
      busy.delete(repository.id)
    }
  })
  app.maxConnections = 128
  app.maxRequestsPerSocket = 50
  return app
}
