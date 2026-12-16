'use strict'

// pnpm 12 can re-check explicit tarball URLs against the registry even when
// the tarballs and publication dates are cached. Serve GitHub's own package
// documents, fetched earlier with the package token, to the tokenless install.
// Never read paths from HTTP requests or forward an HTTP request anywhere.
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { once } = require('node:events')

function metadata(directory) {
  const documents = new Map()
  const locked = JSON.parse(fs.readFileSync(path.join(process.env.RUNNER_TEMP, 'validation-resolutions.json'), 'utf8'))
  for (const [spec, resolution] of Object.entries(locked)) {
    const name = spec.slice(0, spec.lastIndexOf('@'))
    const version = spec.slice(spec.lastIndexOf('@') + 1)
    if (!/^@(navikt|nais)\/[a-z0-9][a-z0-9._-]*$/.test(name)) throw Error('Ugyldig pakkenavn.')
    const body = documents.get(name) ?? fs.readFileSync(path.join(directory, 'registry', name + '.json'))
    const data = JSON.parse(body)
    const dist = data.versions?.[version]?.dist
    if (data.name !== name || !data.time?.[version] || !dist?.integrity ||
        !dist.tarball?.startsWith('https://npm.pkg.github.com/download/' + name + '/' + version + '/') ||
        dist.integrity !== resolution.integrity || (resolution.tarball != null && dist.tarball !== resolution.tarball)) {
      throw Error('Lockfila stemmer ikke med GitHub Packages for ' + spec)
    }
    documents.set(name, body)
  }
  return documents
}

async function install() {
  const dir = path.join(process.env.RUNNER_TEMP, 'validation-packages')
  const args = ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile']
  const env = { ...process.env }
  for (const key of ['NPM_AUTH_TOKEN', 'NODE_AUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) delete env[key]
  let server, config, child
  const stop = () => {
    server?.close()
    server?.closeAllConnections()
    child?.kill('SIGTERM')
  }
  try {
    const documents = metadata(dir)
    if (documents.size && fs.existsSync(path.join(dir, 'registry/serve'))) {
      const prefix = '/' + randomUUID() + '/'
      // Match only the exact request paths for known packages. pnpm may
      // encode the scope separator using either case.
      const routes = new Map()
      for (const [name, body] of documents) {
        const [scope, pkg] = name.split('/')
        for (const separator of ['/', '%2F', '%2f']) {
          routes.set(prefix + scope + separator + pkg, body)
        }
      }
      server = http.createServer((req, res) => {
        const body = routes.get(req.url)
        if (!['GET', 'HEAD'].includes(req.method) || !body) {
          res.writeHead(404).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(body)
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const url = 'http://127.0.0.1:' + server.address().port + prefix
      const scopes = [...new Set([...documents.keys()].map(name => name.split('/')[0]))]
      // Override both the built-in gh registry prefix (explicit tarballs)
      // and the scopes from .npmrc. Keep the project's policy unmodified.
      config = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'pnpm-config-'))
      fs.mkdirSync(path.join(config, 'pnpm'))
      fs.writeFileSync(path.join(config, 'pnpm/config.yaml'), JSON.stringify({ registries: { [url]: { prefix: 'gh', scopes } } }))
      env.XDG_CONFIG_HOME = config
      env.NO_PROXY = env.no_proxy = [env.NO_PROXY, env.no_proxy, '127.0.0.1'].filter(Boolean).join(',')
      args.unshift(...scopes.map(scope => '--config.' + scope + ':registry=' + url))
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    child = spawn('pnpm', args, { stdio: 'inherit', env })
    const [code] = await once(child, 'exit')
    process.exitCode = code ?? 1
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    stop()
    if (config) fs.rmSync(config, { recursive: true, force: true })
  }
}

install().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
