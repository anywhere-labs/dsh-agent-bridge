import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../lib/workbench', import.meta.url))
const archive = fileURLToPath(new URL('../vendor/workbench/aa-web.tgz', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('../vendor/workbench/manifest.json', import.meta.url), 'utf8'))
if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== manifest.sha256) {
  throw new Error('Unexpected AA workbench archive')
}
mkdirSync(dist, { recursive: true })
execFileSync('tar', ['-xzf', archive, '-C', dist])
