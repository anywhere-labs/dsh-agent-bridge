/** Verify upstream DSH standalone bundle manifest, engines.dsh compatibility, artwork and metadata conventions. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface PackageManifest {
  name: string
  version: string
  type: string
  main: string
  icon: string
  publishConfig?: { access?: string }
  engines: Record<string, string>
  scripts: Record<string, string>
  files: string[]
  exports: Record<string, unknown>
  dsh: {
    bundle?: { patch?: string }
    client?: { platform?: string, inject?: string[] }
  }
  dependencies: Record<string, string>
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as PackageManifest

const dshSatisfies = (version: string, range: string): boolean =>
  semver.satisfies(version, range, { includePrerelease: true })

test('declares upstream DSH bundle and client manifest fields cleanly', () => {
  assert.equal(manifest.name, '@agents-anywhere/dsh-agent-bridge')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.publishConfig?.access, 'public')
  assert.equal(manifest.dsh.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client?.platform, 'web')
  assert.ok(manifest.scripts.prepare, 'prepare script is required for direct GitHub installs')

  const patch = readFileSync(resolve(packageRoot, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /name:\s*['"]@agents-anywhere\/dsh-agent-bridge['"]/u)

  const clientExport = manifest.exports['./client'] as Record<string, string> | undefined
  assert.equal(clientExport?.node, './lib/client.js')
  assert.equal(clientExport?.default, './lib/panel.js')
  assert.equal(manifest.exports['./cordis.patch.yml'], './cordis.patch.yml')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./package.json'], './package.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
})

test('engines.dsh covers supported 0.2.2 through 0.3.x releases including devDependencies runtime', () => {
  const range = manifest.engines.dsh
  assert.ok(range, 'engines.dsh must be declared')
  const probes = ['0.2.1', '0.2.2-rc.1', '0.2.2', '0.2.3-alpha.1', '0.2.3-alpha.4', '0.2.9', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0', '0.3.9', '0.4.0-alpha.1', '0.4.0']
  assert.deepEqual(
    probes.filter(version => dshSatisfies(version, range)),
    ['0.2.2-rc.1', '0.2.2', '0.2.3-alpha.1', '0.2.3-alpha.4', '0.2.9', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0', '0.3.9'],
  )

  const devDshVersions = [...new Set(
    Object.entries(manifest.devDependencies)
      .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
      .map(([, version]) => version),
  )]
  assert.ok(devDshVersions.length > 0)
  for (const version of devDshVersions) {
    assert.equal(dshSatisfies(version, range), true, `engines.dsh must include devDependency DSH ${version}`)
  }

  for (const [name, peerRange] of Object.entries(manifest.peerDependencies)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
      for (const version of [...devDshVersions, '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0']) {
        assert.equal(semver.satisfies(version, peerRange), true, `peer ${name} (${peerRange}) must accept ${version}`)
      }
      for (const version of ['0.4.0-alpha.1', '0.4.0']) {
        assert.equal(semver.satisfies(version, peerRange), false, `peer ${name} (${peerRange}) must reject ${version}`)
      }
    }
  }

  assert.equal(semver.satisfies('4.2.0', manifest.peerDependencies['@deepseek-ai/cordis'] ?? ''), true)
  assert.equal(semver.satisfies('3.20.0', manifest.peerDependencies['@deepseek-ai/schemastery'] ?? ''), true)
})

test('production dependencies are strictly public npm specs with @anywhere-labs/aap bundled', () => {
  assert.equal(Object.hasOwn(manifest.dependencies, '@anywhere-labs/aap'), false)
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    assert.doesNotMatch(spec, /^(?:file|link|workspace|portal):/u, `dependency ${name} must be publishable (${spec})`)
  }
})

test('icon and localized plugin display metadata satisfy upstream DSH rules', () => {
  assert.equal(manifest.icon, './icon.svg')
  const iconPath = resolve(packageRoot, manifest.icon)
  assert.equal(existsSync(iconPath), true)
  assert.ok(statSync(iconPath).size <= 256 * 1024)
  const svg = readFileSync(iconPath, 'utf8')
  assert.match(svg, /width="36"/u)
  assert.match(svg, /height="36"/u)
  assert.match(svg, /viewBox="0 0 36 36"/u)
  assert.match(svg, /<(?:path|rect|circle|ellipse|line|polyline|polygon)\b/u)
  assert.doesNotMatch(svg, /<(?:script|style|image|foreignObject|text|animate|animateTransform|animateMotion|set)\b/u)

  for (const lang of ['en', 'zh']) {
    const locale = JSON.parse(readFileSync(resolve(packageRoot, 'locale', `${lang}.json`), 'utf8')) as {
      meta?: { title?: string, description?: string, detail?: string }
    }
    assert.ok(locale.meta?.title?.trim(), `locale/${lang}.json meta.title must be non-empty`)
    assert.ok(locale.meta?.description?.trim(), `locale/${lang}.json meta.description must be non-empty`)
    const detail = locale.meta?.detail?.trim()
    assert.ok(detail, `locale/${lang}.json meta.detail must be non-empty`)
    assert.match(detail, /^[^/]+\/.+\.md$/u, `locale/${lang}.json meta.detail must live in a subdirectory`)
    assert.equal(existsSync(resolve(packageRoot, detail)), true, `missing ${detail}`)
  }
})
