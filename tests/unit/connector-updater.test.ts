import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ConnectorSupervisor } from '../../src/connector-supervisor.js'
import {
  canonicalManifestPayload, checkExternalDepsCompatible, ConnectorUpdater, defaultInstalledDeps, isAllowedBundleUrl,
  isNewerConnector, LOCAL_ADMIN_PROTOCOL_VERSION, parseConnectorManifest, resolveInstalledPackageVersion,
  satisfiesDepRange, verifyManifestSignature, type ConnectorUpdateManifest,
} from '../../src/connector-updater.js'
import { formatConnectorUpdateFeedback, formatConnectorVersion } from '../../src/panel/connector-update-view.js'

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

test('manifest validation, SemVer / dep-range gates, and Ed25519 signature verification', () => {
  assert.equal(satisfiesDepRange('0.5.0', '^0.5.0'), true)
  assert.equal(satisfiesDepRange('0.5.3', '^0.5.0'), true)
  assert.equal(satisfiesDepRange('0.6.0', '^0.5.0'), false)
  assert.equal(satisfiesDepRange('4.1.5', '^4.1.0'), true)
  assert.equal(satisfiesDepRange('4.2.0', '~4.1.0'), false)
  assert.equal(satisfiesDepRange('0.3.336', '0.3.336'), true)
  assert.equal(satisfiesDepRange('0.3.337', '0.3.336'), false)
  assert.equal(satisfiesDepRange('2.0.0', '>=1.5.0'), true)

  assert.deepEqual(
    checkExternalDepsCompatible({ meshcall: '^0.5.0', zod: '^4.1.0' }, { meshcall: '0.5.0', zod: '4.1.2' }),
    { ok: true },
  )
  assert.equal(
    checkExternalDepsCompatible({ meshcall: '^0.6.0' }, { meshcall: '0.5.0' }).ok,
    false,
  )

  assert.equal(isNewerConnector({ version: '3.0.0-beta.2', commit: 'b' }, { version: '3.0.0-beta.1', commit: 'a' }), true)
  assert.equal(isNewerConnector({ version: '3.0.0-beta.1', commit: 'b' }, { version: '3.0.0-beta.1', commit: 'a' }), true)
  assert.equal(isNewerConnector({ version: '3.0.0-beta.1', commit: 'a' }, { version: '3.0.0-beta.1', commit: 'a' }), false)
  assert.equal(isNewerConnector({ version: '3.0.0-alpha.1', commit: 'b' }, { version: '3.0.0-beta.1', commit: 'a' }), false)

  const valid = parseConnectorManifest({
    schema: 1,
    version: '3.0.0-beta.2',
    commit: 'deadbeef',
    publishedAt: '2026-12-08T00:00:00Z',
    localAdminProtocol: 1,
    externalDeps: { meshcall: '0.5.0' },
    file: 'connector-deadbeef1234.mjs',
    sha256: 'a'.repeat(64),
    size: 1024,
  })
  assert.ok(valid)
  assert.equal(parseConnectorManifest({ ...valid, file: '../evil.mjs' }), undefined)
  assert.equal(parseConnectorManifest({ ...valid, sha256: 'bad' }), undefined)
  assert.equal(parseConnectorManifest({ ...valid, size: 100 * 1024 * 1024 }), undefined)

  assert.equal(isAllowedBundleUrl('https://raw.githubusercontent.com/anywhere-labs/dsh-agent-bridge/connector-dist/x.mjs'), true)
  assert.equal(isAllowedBundleUrl('http://evil.example.com/x.mjs'), false)
  assert.equal(isAllowedBundleUrl('http://127.0.0.1:1234/x.mjs', 'http://127.0.0.1:1234'), true)

  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const sig = sign(null, Buffer.from(canonicalManifestPayload(valid!), 'utf8'), privateKey).toString('base64')
  const signed: ConnectorUpdateManifest = { ...valid!, signature: sig }
  assert.equal(verifyManifestSignature(signed, publicKey), true)
  assert.equal(verifyManifestSignature(valid!, publicKey), false, 'missing signature fails when publicKey is set')
  assert.equal(verifyManifestSignature({ ...signed, sha256: 'b'.repeat(64) }, publicKey), false, 'tampered sha fails')
})

test('ConnectorUpdater downloads, verifies, invalidates on plugin upgrade, and rejects tampered bundles', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })

  const bundleBytes = Buffer.from('export const ok = true;\n', 'utf8')
  const bundleSha = sha256Hex(bundleBytes)
  let servedBytes = bundleBytes
  let servedManifest: ConnectorUpdateManifest = {
    schema: 1,
    version: '3.0.0-beta.2',
    commit: '111122223333',
    publishedAt: '2026-12-08T00:00:00Z',
    localAdminProtocol: LOCAL_ADMIN_PROTOCOL_VERSION,
    externalDeps: { meshcall: '0.5.0' },
    file: 'connector-111122223333.mjs',
    sha256: bundleSha,
    size: bundleBytes.length,
  }
  const signManifest = (m: ConnectorUpdateManifest): ConnectorUpdateManifest => ({
    ...m,
    signature: sign(null, Buffer.from(canonicalManifestPayload(m), 'utf8'), privateKey).toString('base64'),
  })
  servedManifest = signManifest(servedManifest)

  const server = createServer((req, res) => {
    if (req.url === '/connector-manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(servedManifest))
      return
    }
    if (req.url === `/${servedManifest.file}`) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' })
      res.end(servedBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port
  const feedUrl = `http://127.0.0.1:${port}/connector-manifest.json`

  const updater = new ConnectorUpdater({
    bridgeHome: dir,
    bundledEntryPath: '/plugin/lib/connector.js',
    bundledMeta: { version: '3.0.0-beta.1', commit: '000011112222', localAdminProtocol: 1 },
    feedUrls: [feedUrl],
    publicKeyPem: publicKey,
    installedDeps: { meshcall: '0.5.0' },
  })

  // 1. Tampered payload is rejected cleanly without polluting active state.
  servedBytes = Buffer.from('export const ok = "evil";\n', 'utf8')
  const tampered = await updater.checkAndDownload()
  assert.equal(tampered.status, 'error')
  assert.equal((await updater.resolveLaunch()).source, 'bundled')

  // 2. Incompatible protocol version is skipped cleanly.
  servedBytes = bundleBytes
  servedManifest = signManifest({ ...servedManifest, localAdminProtocol: 99 })
  const incompat = await updater.checkAndDownload()
  assert.equal(incompat.status, 'incompatible')

  // 3. Valid compatible bundle downloads, verifies, and becomes active launch.
  servedManifest = signManifest({ ...servedManifest, localAdminProtocol: LOCAL_ADMIN_PROTOCOL_VERSION })
  const updated = await updater.checkAndDownload()
  assert.equal(updated.status, 'updated')
  const launch = await updater.resolveLaunch()
  assert.equal(launch.source, 'cached')
  assert.equal(launch.version, '3.0.0-beta.2')

  // 4. Subsequent check sees same version & commit -> up-to-date.
  assert.equal((await updater.checkAndDownload()).status, 'up-to-date')

  // 5. Same-version plugin catch-up with matching commit or newer bundled version invalidates cache.
  const upgradedUpdater = new ConnectorUpdater({
    bridgeHome: dir,
    bundledEntryPath: '/plugin/lib/connector.js',
    bundledMeta: { version: '3.0.0-beta.2', commit: '111122223333', localAdminProtocol: 1 },
    feedUrls: [feedUrl],
    publicKeyPem: publicKey,
    installedDeps: { meshcall: '0.5.0' },
  })
  assert.equal((await upgradedUpdater.resolveLaunch()).source, 'bundled')
})

test('ConnectorSupervisor boots valid cached override via registerHooks and rolls back broken cached bundle', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-conn-override-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bridgeHome = join(root, 'bridge')
  const dataDir = join(root, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const bundledEntry = fileURLToPath(new URL('../../lib/connector.js', import.meta.url))
  const realBundle = await readFile(bundledEntry)
  const realSha = sha256Hex(realBundle)
  const brokenBundle = Buffer.from('throw new Error("simulated cached connector crash");\n', 'utf8')
  const brokenSha = sha256Hex(brokenBundle)

  let mode: 'valid' | 'broken' = 'valid'
  let version = '9.9.1'
  let commit = 'aaaa1111bbbb'
  const server = createServer((req, res) => {
    const bytes = mode === 'valid' ? realBundle : brokenBundle
    const sha = mode === 'valid' ? realSha : brokenSha
    const file = `connector-${sha.slice(0, 12)}.mjs`
    if (req.url === '/connector-manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        schema: 1,
        version,
        commit,
        publishedAt: '2026-12-08T00:00:00Z',
        localAdminProtocol: LOCAL_ADMIN_PROTOCOL_VERSION,
        externalDeps: { meshcall: '^0.5.0' },
        file,
        sha256: sha,
        size: bytes.length,
      }))
      return
    }
    if (req.url === `/${file}`) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' })
      res.end(bytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port
  const feedUrl = `http://127.0.0.1:${port}/connector-manifest.json`

  const updater = new ConnectorUpdater({
    bridgeHome,
    bundledEntryPath: bundledEntry,
    feedUrls: [feedUrl],
  })
  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: bundledEntry,
    enableDesktopHandoff: false,
    enableAutoUpdate: false,
    updater,
  })
  t.after(() => supervisor.close().catch(() => undefined))

  // 1. Start bundled -> checkForUpdate downloads valid override -> restarts onto cached bundle (resolves meshcall via registerHooks).
  const initial = await supervisor.start()
  assert.equal(initial.ownership, 'managed')
  assert.equal(initial.update?.source, 'bundled')
  const bundledPid = initial.status!.pid

  const hotUpdated = await supervisor.checkForUpdate()
  assert.equal(hotUpdated.ownership, 'managed')
  assert.equal(hotUpdated.update?.source, 'cached')
  assert.equal(hotUpdated.update?.version, '9.9.1')
  assert.notEqual(hotUpdated.status!.pid, bundledPid)

  // 2. Now serve a broken cached bundle at 9.9.2 -> checkForUpdate restarts, detects crash, rolls back automatically to bundled!
  mode = 'broken'
  version = '9.9.2'
  commit = 'cccc2222dddd'
  const rolledBack = await supervisor.checkForUpdate()
  assert.equal(rolledBack.ownership, 'managed')
  assert.equal(rolledBack.update?.source, 'bundled')
  assert.match(rolledBack.update?.lastMessage ?? '', /Rolled back/u)

  // Subsequent resolveLaunch keeps failed sha blacklisted and stays on bundled.
  assert.equal((await updater.resolveLaunch()).source, 'bundled')
})

test('defaultInstalledDeps resolves all external dependencies including exports-restricted packages', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const deps = defaultInstalledDeps()
  for (const name of [
    'meshcall',
    'zod',
    'ws',
    '@xterm/headless',
    '@xterm/addon-serialize',
    '@anthropic-ai/claude-agent-sdk',
  ]) {
    assert.ok(deps[name], `expected installed version for ${name}`)
    assert.equal(
      satisfiesDepRange(deps[name]!, pkg.dependencies[name]!),
      true,
      `expected ${name}@${deps[name]} to satisfy ${pkg.dependencies[name]}`,
    )
  }
  assert.equal(resolveInstalledPackageVersion('@anthropic-ai/claude-agent-sdk'), deps['@anthropic-ai/claude-agent-sdk'])
})

test('formatConnectorUpdateFeedback renders clear inline state and details across update check outcomes', () => {
  assert.equal(formatConnectorVersion('3.0.0-beta.1'), '3.0.0-beta.1')
  assert.equal(
    formatConnectorVersion('3.0.0-beta.1', '8942f82e08d1b6615e01d1b10fce9b7e4a6323e9'),
    '3.0.0-beta.1 (8942f82e)',
  )

  const base = {
    autoUpdate: true,
    source: 'bundled' as const,
    version: '3.0.0-beta.1',
    commit: '8942f82e08d1b6615e01d1b10fce9b7e4a6323e9',
    bundledVersion: '3.0.0-beta.1',
    bundledCommit: '8942f82e08d1b6615e01d1b10fce9b7e4a6323e9',
    checking: false,
  }

  assert.equal(
    formatConnectorUpdateFeedback(base, { checking: false, language: 'zh-CN' }),
    undefined,
  )

  assert.deepEqual(
    formatConnectorUpdateFeedback(base, { checking: true, language: 'zh-CN' }),
    {
      dotState: 'ongoing',
      label: '检查中…',
      title: '正在检查内置 Connector 更新…',
    },
  )
  assert.deepEqual(
    formatConnectorUpdateFeedback(base, { checking: true, language: 'en-US' }),
    {
      dotState: 'ongoing',
      label: 'Checking…',
      title: 'Checking for Connector updates…',
    },
  )

  assert.deepEqual(
    formatConnectorUpdateFeedback(base, { checking: false, checkError: 'HTTP 503', language: 'zh-CN' }),
    {
      dotState: 'error',
      label: '检查失败',
      title: 'HTTP 503',
      detail: 'HTTP 503',
      detailTone: 'error',
    },
  )

  const upToDateZh = formatConnectorUpdateFeedback(
    { ...base, lastResult: 'up-to-date', lastCheckedAt: '2026-12-09T03:05:34.000Z' },
    { checking: false, language: 'zh-CN' },
  )
  assert.equal(upToDateZh?.dotState, 'done')
  assert.equal(upToDateZh?.label, '已是最新')
  assert.equal(upToDateZh?.detail, undefined)
  assert.match(upToDateZh?.title ?? '', /^已是最新版本（\d{2}:\d{2}:\d{2} 检查）$/u)

  const upToDateEn = formatConnectorUpdateFeedback(
    { ...base, lastResult: 'up-to-date', lastCheckedAt: '2026-12-09T03:05:34.000Z' },
    { checking: false, language: 'en-US' },
  )
  assert.equal(upToDateEn?.dotState, 'done')
  assert.equal(upToDateEn?.label, 'Up to date')
  assert.match(upToDateEn?.title ?? '', /^Up to date \(checked \d{2}:\d{2}:\d{2}\)$/u)

  const skipped = formatConnectorUpdateFeedback(
    { ...base, lastResult: 'up-to-date', lastMessage: 'Skipping previously failed connector build abcdef123456' },
    { checking: false, language: 'zh-CN' },
  )
  assert.equal(skipped?.dotState, 'warning')
  assert.equal(skipped?.label, '已跳过新版')
  assert.equal(skipped?.detail, 'Skipping previously failed connector build abcdef123456')
  assert.equal(skipped?.detailTone, 'warning')

  const updated = formatConnectorUpdateFeedback(
    {
      ...base,
      source: 'cached',
      version: '3.0.0-beta.2',
      commit: '4ca932ed34fa',
      lastResult: 'updated',
      lastCheckedAt: '2026-12-09T03:05:34.000Z',
    },
    { checking: false, language: 'zh-CN' },
  )
  assert.equal(updated?.dotState, 'done')
  assert.equal(updated?.label, '已更新')
  assert.equal(updated?.detail, undefined)
  assert.match(updated?.title ?? '', /3\.0\.0-beta\.2 \(4ca932ed\)/u)

  const incompatible = formatConnectorUpdateFeedback(
    { ...base, lastResult: 'incompatible', lastMessage: 'Connector update requires protocol v2' },
    { checking: false, language: 'zh-CN' },
  )
  assert.equal(incompatible?.dotState, 'warning')
  assert.equal(incompatible?.label, '发现新版')
  assert.equal(incompatible?.detail, '需升级插件：Connector update requires protocol v2')
  assert.equal(incompatible?.detailTone, 'warning')

  const failed = formatConnectorUpdateFeedback(
    { ...base, lastResult: 'error', lastMessage: 'HTTP 504 from feed' },
    { checking: false, language: 'zh-CN' },
  )
  assert.equal(failed?.dotState, 'error')
  assert.equal(failed?.label, '检查失败')
  assert.equal(failed?.detail, 'HTTP 504 from feed')
  assert.equal(failed?.detailTone, 'error')
})
