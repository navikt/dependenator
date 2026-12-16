const fs = require('node:fs')
const path = require('node:path')

function isNodeVersionFileValue(value) {
  return /^(?:v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?|lts\/\*)$/.test(value)
}

function isEngineRange(value) {
  return /^(?=.*\d)[0-9A-Za-z*.+^~<>=| -]+$/.test(value)
}

function resolveNodeVersion(root) {
  const versionFile = path.join(root, '.nvmrc')
  if (fs.existsSync(versionFile)) {
    const version = fs.readFileSync(versionFile, 'utf8').trim()
    if (!isNodeVersionFileValue(version)) {
      throw new Error('.nvmrc must contain one supported Node.js version.')
    }
    return version
  }

  const manifestPath = path.join(root, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`Could not read package.json: ${error.message}`)
  }

  const version = manifest?.engines?.node
  if (version === undefined) return '24'
  if (typeof version !== 'string' || !isEngineRange(version.trim())) {
    throw new Error('package.json engines.node must be a supported Node.js version range.')
  }
  return version.trim()
}

if (require.main === module) {
  const root = process.argv[2] || process.cwd()
  try {
    process.stdout.write(`version=${resolveNodeVersion(root)}\n`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { resolveNodeVersion }
