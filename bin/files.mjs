import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// All names come from the installer or verified directory entries. Do not
// follow symlinks or open special files while inspecting a consumer.
export function entry(root, name, directory = false) {
  const destination = join(root, name)
  let path = root
  for (const part of name.split('/')) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return null
    if (stat.isSymbolicLink()) throw Error('Avviser symlenke ' + name)
    if (!stat.isDirectory() && !stat.isFile()) throw Error('Avviser spesialfil ' + name)
    if (path === destination && directory !== stat.isDirectory()) throw Error('Feil filtype for ' + name)
  }
  return path
}

export function read(base, name) {
  const path = entry(base, name)
  return path ? readFileSync(path, 'utf8') : null
}

export function object(text, file) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw Error('Ugyldig JSON i ' + file)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Forventet et JSON-objekt i ' + file)
  return value
}

// Hooks can inherit the consumer's git directory or index. Keep the product
// checkout and the disposable compilation directory independent of both.
export const isolatedEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.startsWith('GIT_') && key !== 'GH_AW_WORKFLOWS_DIR'))
