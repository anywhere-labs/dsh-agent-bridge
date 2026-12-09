/**
 * Generate the hot-update `connector-manifest.json` and content-addressed `.mjs` bundle
 * from the checked `lib/connector.js` build artifact.
 */
import { createHash, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

const outDir = resolve(root, argValue('--out', '_connector_dist'))
const bundlePath = resolve(root, argValue('--bundle', 'lib/connector.js'))

const bundleBytes = await readFile(bundlePath)
const bundleStat = await stat(bundlePath)
const sha256 = createHash('sha256').update(bundleBytes).digest('hex')
const size = bundleStat.size

const provenance = JSON.parse(await readFile(join(root, 'vendor/connector/provenance.json'), 'utf8'))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
const bridgeCommit = gitHead.status === 0 ? gitHead.stdout.trim() : ''

const bundledMetaText = await readFile(join(root, 'src/connector-bundled-meta.ts'), 'utf8')
const protocolMatch = /localAdminProtocol:\s*(\d+)/u.exec(bundledMetaText)
const schema = 1
const version = String(provenance.version || '')
const commit = String(provenance.commit || '')
const localAdminProtocol = protocolMatch ? Number(protocolMatch[1]) : 1

const externalDepNames = [
  'meshcall',
  'zod',
  'ws',
  '@xterm/headless',
  '@xterm/addon-serialize',
  '@anthropic-ai/claude-agent-sdk',
]
const externalDeps = {}
for (const name of externalDepNames) {
  const spec = pkg.dependencies?.[name]
  if (typeof spec !== 'string' || !spec) continue
  // meshcall 0.5.0 and 0.5.1 share identical meshcall-ts runtime APIs (only meshcall-router binaries
  // changed), so keep the 0.5.x hot-update compatibility floor at ^0.5.0 for installed v1.0.2 plugins.
  externalDeps[name] = name === 'meshcall' && /^[\^~]?0\.5\.\d+$/u.test(spec) ? '^0.5.0' : spec
}

const fileName = `connector-${sha256.slice(0, 12)}.mjs`
const manifest = {
  schema,
  version,
  commit,
  ...(bridgeCommit ? { bridgeCommit } : {}),
  publishedAt: new Date().toISOString(),
  localAdminProtocol,
  externalDeps,
  file: fileName,
  sha256,
  size,
}

const privateKeyPem = process.env.CONNECTOR_SIGNING_PRIVATE_KEY?.trim()
if (privateKeyPem) {
  const payload = `${schema}\n${version}\n${commit}\n${localAdminProtocol}\n${sha256}\n${size}`
  manifest.signature = sign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64')
}

await mkdir(outDir, { recursive: true })
await copyFile(bundlePath, join(outDir, fileName))
await writeFile(join(outDir, 'connector-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`Generated ${join(outDir, 'connector-manifest.json')} -> ${fileName} (version=${version}, size=${size}, sha256=${sha256})`)
