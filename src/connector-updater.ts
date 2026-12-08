/**
 * Runtime updater and compatibility/integrity gate for the embedded `connector-v3` bundle.
 * Fetches `connector-manifest.json` from the static `connector-dist` channel, verifies SemVer,
 * `localAdminProtocol`, external dependency ranges, SHA-256 (and optional Ed25519 signature),
 * caches validated `.mjs` bundles under `<bridgeHome>/connector-cache/`, and records failures so
 * broken bundles automatically fall back to the plugin's bundled `lib/connector.js`.
 */
import { createHash, randomUUID, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUNDLED_CONNECTOR_META } from './connector-bundled-meta.js'
import { silentLog, type Log } from './host/log.js'
import type { ConnectorUpdateState } from './management-contract.js'
import { writePrivateJson } from './startup-settings.js'

export const LOCAL_ADMIN_PROTOCOL_VERSION = 1
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024
export const DEFAULT_CONNECTOR_PUBLIC_KEY = ''

export const DEFAULT_CONNECTOR_FEED_URLS = [
  'https://raw.githubusercontent.com/anywhere-labs/dsh-agent-bridge/connector-dist/connector-manifest.json',
  'https://cdn.jsdelivr.net/gh/anywhere-labs/dsh-agent-bridge@connector-dist/connector-manifest.json',
] as const

export const ALLOWED_DOWNLOAD_PREFIXES = [
  'https://raw.githubusercontent.com/anywhere-labs/dsh-agent-bridge/',
  'https://cdn.jsdelivr.net/gh/anywhere-labs/dsh-agent-bridge@',
  'https://www.agents-anywhere.com/',
] as const

const FETCH_TIMEOUT_MS = 10_000
const MAX_FAILED_SHAS = 20

export interface ConnectorBundledMeta {
  readonly version: string
  readonly commit: string
  readonly localAdminProtocol: number
}

export interface ConnectorUpdateManifest {
  readonly schema: 1
  readonly version: string
  readonly commit: string
  readonly bridgeCommit?: string
  readonly publishedAt: string
  readonly localAdminProtocol: number
  readonly externalDeps: Readonly<Record<string, string>>
  readonly file: string
  readonly sha256: string
  readonly size: number
  readonly signature?: string
}

interface CachedBundleRecord {
  readonly version: string
  readonly commit: string
  readonly sha256: string
  readonly size: number
  readonly localAdminProtocol: number
  readonly filePath: string
  readonly baseBundledCommit: string
}

interface CacheStateFile {
  readonly active?: CachedBundleRecord
  readonly failedShas: readonly string[]
}

export type ResolvedConnectorLaunch =
  | {
    readonly source: 'cached'
    readonly overridePath: string
    readonly version: string
    readonly commit: string
    readonly sha256: string
  }
  | {
    readonly source: 'bundled'
    readonly version: string
    readonly commit: string
  }

export interface ConnectorUpdateCheckResult {
  readonly status: 'updated' | 'up-to-date' | 'incompatible' | 'error'
  readonly version?: string
  readonly commit?: string
  readonly message?: string
}

export interface ConnectorUpdaterOptions {
  readonly bridgeHome: string
  readonly bundledEntryPath: string
  readonly bundledMeta?: ConnectorBundledMeta
  readonly feedUrls?: readonly string[]
  readonly publicKeyPem?: string
  readonly installedDeps?: Readonly<Record<string, string>>
  readonly fetchImpl?: typeof fetch
  readonly log?: Log
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(raw.trim())
  if (!match) return undefined
  const prerelease = match[4]
    ? match[4].split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part))
    : []
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
}

function compareParsedSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.min(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const left = a.prerelease[i]!
    const right = b.prerelease[i]!
    if (left === right) continue
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'number') return -1
    if (typeof right === 'number') return 1
    return left < right ? -1 : 1
  }
  return a.prerelease.length - b.prerelease.length
}

/** Compare two SemVer strings (`> 0` when `a` is newer). Unparseable values sort lower than valid SemVer. */
export function compareConnectorSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return a === b ? 0 : (a < b ? -1 : 1)
  if (!pa) return -1
  if (!pb) return 1
  return compareParsedSemver(pa, pb)
}

/** Whether `installed` satisfies a single npm comparator (`x.y.z`, `^x.y.z`, `~x.y.z`, or `>=x.y.z`). */
export function satisfiesDepRange(installed: string, range: string): boolean {
  const actual = parseSemver(installed)
  if (!actual) return false
  const trimmed = range.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('>=')) {
    const min = parseSemver(trimmed.slice(2))
    return min ? compareParsedSemver(actual, min) >= 0 : false
  }
  if (trimmed.startsWith('^')) {
    const min = parseSemver(trimmed.slice(1))
    if (!min || compareParsedSemver(actual, min) < 0) return false
    if (min.major > 0) return actual.major === min.major
    if (min.minor > 0) return actual.major === 0 && actual.minor === min.minor
    return actual.major === 0 && actual.minor === 0 && actual.patch === min.patch
  }
  if (trimmed.startsWith('~')) {
    const min = parseSemver(trimmed.slice(1))
    if (!min || compareParsedSemver(actual, min) < 0) return false
    return actual.major === min.major && actual.minor === min.minor
  }
  const exact = parseSemver(trimmed)
  return exact ? compareParsedSemver(actual, exact) === 0 : false
}

export function checkExternalDepsCompatible(
  required: Readonly<Record<string, string>>,
  installed: Readonly<Record<string, string>>,
): { ok: boolean; reason?: string } {
  for (const [pkg, range] of Object.entries(required)) {
    const current = installed[pkg]
    if (!current) return { ok: false, reason: `Missing required dependency ${pkg} (${range})` }
    if (!satisfiesDepRange(current, range)) {
      return { ok: false, reason: `Incompatible dependency ${pkg}: installed ${current}, requires ${range}` }
    }
  }
  return { ok: true }
}

export function isNewerConnector(
  candidate: { readonly version: string; readonly commit: string },
  current: { readonly version: string; readonly commit: string },
): boolean {
  const cmp = compareConnectorSemver(candidate.version, current.version)
  if (cmp > 0) return true
  if (cmp < 0) return false
  return Boolean(candidate.commit && candidate.commit !== current.commit)
}

export function parseConnectorManifest(value: unknown): ConnectorUpdateManifest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.schema !== 1) return undefined
  if (typeof raw.version !== 'string' || !parseSemver(raw.version)) return undefined
  if (typeof raw.commit !== 'string') return undefined
  if (typeof raw.publishedAt !== 'string' || !raw.publishedAt) return undefined
  if (typeof raw.localAdminProtocol !== 'number' || !Number.isInteger(raw.localAdminProtocol) || raw.localAdminProtocol < 1) {
    return undefined
  }
  if (!raw.externalDeps || typeof raw.externalDeps !== 'object' || Array.isArray(raw.externalDeps)) return undefined
  const deps: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw.externalDeps)) {
    if (typeof v !== 'string' || !v.trim()) return undefined
    deps[k] = v
  }
  if (typeof raw.file !== 'string' || !/^[A-Za-z0-9._-]+\.(?:mjs|js)$/u.test(raw.file)) return undefined
  if (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(raw.sha256)) return undefined
  if (typeof raw.size !== 'number' || !Number.isInteger(raw.size) || raw.size <= 0 || raw.size > MAX_BUNDLE_BYTES) {
    return undefined
  }
  if (raw.bridgeCommit !== undefined && typeof raw.bridgeCommit !== 'string') return undefined
  if (raw.signature !== undefined && typeof raw.signature !== 'string') return undefined
  return {
    schema: 1,
    version: raw.version,
    commit: raw.commit,
    ...(typeof raw.bridgeCommit === 'string' ? { bridgeCommit: raw.bridgeCommit } : {}),
    publishedAt: raw.publishedAt,
    localAdminProtocol: raw.localAdminProtocol,
    externalDeps: deps,
    file: raw.file,
    sha256: raw.sha256.toLowerCase(),
    size: raw.size,
    ...(typeof raw.signature === 'string' ? { signature: raw.signature } : {}),
  }
}

export function canonicalManifestPayload(manifest: Pick<
  ConnectorUpdateManifest,
  'schema' | 'version' | 'commit' | 'localAdminProtocol' | 'sha256' | 'size'
>): string {
  return `${manifest.schema}\n${manifest.version}\n${manifest.commit}\n${manifest.localAdminProtocol}\n${manifest.sha256}\n${manifest.size}`
}

export function verifyManifestSignature(manifest: ConnectorUpdateManifest, publicKeyPem?: string): boolean {
  const key = publicKeyPem?.trim()
  if (!key) return true
  if (!manifest.signature) return false
  try {
    return verify(
      null,
      Buffer.from(canonicalManifestPayload(manifest), 'utf8'),
      key,
      Buffer.from(manifest.signature, 'base64'),
    )
  } catch {
    return false
  }
}

export function isAllowedBundleUrl(url: string, allowedOrigin?: string): boolean {
  if (allowedOrigin && url.startsWith(`${allowedOrigin}/`)) return true
  if (!url.startsWith('https://')) return false
  return ALLOWED_DOWNLOAD_PREFIXES.some(prefix => url.startsWith(prefix))
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

const DEFAULT_EXTERNAL_DEPS = [
  'meshcall',
  'zod',
  'ws',
  '@xterm/headless',
  '@xterm/addon-serialize',
  '@anthropic-ai/claude-agent-sdk',
] as const

export function resolveInstalledPackageVersion(name: string, fromUrl = import.meta.url): string | undefined {
  const req = createRequire(fromUrl)
  try {
    const manifest = req(`${name}/package.json`) as { version?: unknown }
    if (typeof manifest.version === 'string') return manifest.version
  } catch { /* Fall back when exports omits ./package.json (e.g. @anthropic-ai/claude-agent-sdk). */ }

  let entryPath: string | undefined
  try {
    entryPath = req.resolve(name)
  } catch {
    if (fromUrl === import.meta.url) {
      try {
        entryPath = fileURLToPath(import.meta.resolve(name))
      } catch { /* Package not installed. */ }
    }
  }
  if (!entryPath) return undefined

  let dir = dirname(entryPath)
  for (;;) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (parsed.name === name && typeof parsed.version === 'string') {
        return parsed.version
      }
    } catch { /* Keep walking up until the package root. */ }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export function defaultInstalledDeps(names: readonly string[] = []): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const name of new Set([...DEFAULT_EXTERNAL_DEPS, ...names])) {
    const version = resolveInstalledPackageVersion(name)
    if (version) resolved[name] = version
  }
  return resolved
}

function resolveFeedUrls(explicit?: readonly string[]): readonly string[] {
  if (explicit && explicit.length > 0) return explicit
  const envUrl = process.env.DSH_BRIDGE_CONNECTOR_FEED_URL?.trim()
  if (envUrl) return [envUrl]
  return DEFAULT_CONNECTOR_FEED_URLS
}

export class ConnectorUpdater {
  readonly cacheDir: string
  readonly bundledEntryPath: string
  readonly bundledMeta: ConnectorBundledMeta
  readonly feedUrls: readonly string[]
  readonly publicKeyPem: string
  readonly fetchImpl: typeof fetch
  readonly log: Log

  private installedDepsCache: Record<string, string> | undefined
  private readonly explicitInstalledDeps: Readonly<Record<string, string>> | undefined
  private checking = false
  private lastCheckedAt: string | undefined
  private lastResult: ConnectorUpdateCheckResult['status'] | undefined
  private lastMessage: string | undefined
  private currentLaunch: ResolvedConnectorLaunch

  constructor(options: ConnectorUpdaterOptions) {
    this.cacheDir = join(options.bridgeHome, 'connector-cache')
    this.bundledEntryPath = options.bundledEntryPath
    this.bundledMeta = options.bundledMeta ?? BUNDLED_CONNECTOR_META
    this.feedUrls = resolveFeedUrls(options.feedUrls)
    this.publicKeyPem = options.publicKeyPem ?? DEFAULT_CONNECTOR_PUBLIC_KEY
    this.explicitInstalledDeps = options.installedDeps
    this.fetchImpl = options.fetchImpl ?? fetch
    this.log = options.log ?? silentLog
    this.currentLaunch = {
      source: 'bundled',
      version: this.bundledMeta.version,
      commit: this.bundledMeta.commit,
    }
  }

  private installedDeps(requiredNames: readonly string[] = []): Readonly<Record<string, string>> {
    if (this.explicitInstalledDeps) return this.explicitInstalledDeps
    this.installedDepsCache ??= defaultInstalledDeps(requiredNames)
    for (const name of requiredNames) {
      if (!(name in this.installedDepsCache)) {
        const version = resolveInstalledPackageVersion(name)
        if (version) this.installedDepsCache[name] = version
      }
    }
    return this.installedDepsCache
  }

  private statePath(): string {
    return join(this.cacheDir, 'state.json')
  }

  private async readState(): Promise<CacheStateFile> {
    try {
      const raw = JSON.parse(await readFile(this.statePath(), 'utf8')) as Partial<CacheStateFile>
      const failedShas = Array.isArray(raw.failedShas)
        ? raw.failedShas.filter((item): item is string => typeof item === 'string').slice(0, MAX_FAILED_SHAS)
        : []
      const a = raw.active
      const active = a
        && typeof a === 'object'
        && typeof a.version === 'string'
        && typeof a.commit === 'string'
        && typeof a.sha256 === 'string'
        && typeof a.size === 'number'
        && typeof a.localAdminProtocol === 'number'
        && typeof a.filePath === 'string'
        && typeof a.baseBundledCommit === 'string'
        ? a
        : undefined
      return { ...(active ? { active } : {}), failedShas }
    } catch {
      return { failedShas: [] }
    }
  }

  private async writeState(state: CacheStateFile): Promise<void> {
    await writePrivateJson(this.cacheDir, 'state.json', {
      ...(state.active ? { active: state.active } : {}),
      failedShas: state.failedShas.slice(0, MAX_FAILED_SHAS),
    })
  }

  private async pruneOldDirs(keepDir?: string): Promise<void> {
    for (const entry of await readdir(this.cacheDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue
      const full = join(this.cacheDir, entry.name)
      if (keepDir && full === keepDir) continue
      await rm(full, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async resolveLaunch(forceBundled = false): Promise<ResolvedConnectorLaunch> {
    const bundled: ResolvedConnectorLaunch = {
      source: 'bundled',
      version: this.bundledMeta.version,
      commit: this.bundledMeta.commit,
    }
    if (forceBundled) {
      this.currentLaunch = bundled
      return bundled
    }
    const state = await this.readState()
    const active = state.active
    if (!active) {
      this.currentLaunch = bundled
      return bundled
    }
    if (
      active.localAdminProtocol !== LOCAL_ADMIN_PROTOCOL_VERSION
      || state.failedShas.includes(active.sha256)
    ) {
      this.currentLaunch = bundled
      return bundled
    }

    // Invalidate cached bundle once the bundled plugin catches up or surpasses it,
    // or when the plugin itself was upgraded (bundledCommit changed) and the versions tie.
    const semverCmp = compareConnectorSemver(active.version, this.bundledMeta.version)
    const stillNewer = semverCmp > 0 || (
      semverCmp === 0
      && active.commit !== this.bundledMeta.commit
      && active.baseBundledCommit === this.bundledMeta.commit
    )
    if (!stillNewer) {
      await this.writeState({ failedShas: state.failedShas })
      await this.pruneOldDirs()
      this.currentLaunch = bundled
      return bundled
    }

    try {
      const bytes = await readFile(active.filePath)
      if (bytes.length === active.size && sha256Hex(bytes) === active.sha256) {
        const cached: ResolvedConnectorLaunch = {
          source: 'cached',
          overridePath: active.filePath,
          version: active.version,
          commit: active.commit,
          sha256: active.sha256,
        }
        this.currentLaunch = cached
        return cached
      }
    } catch { /* Corrupted or missing cached bundle falls back to bundled. */ }

    await this.writeState({ failedShas: state.failedShas })
    await this.pruneOldDirs()
    this.currentLaunch = bundled
    return bundled
  }

  async markFailed(sha256: string, reason: string): Promise<void> {
    this.log.warn(`agent-bridge: rolling back cached connector ${sha256.slice(0, 12)}: ${reason}`)
    const state = await this.readState()
    const failedShas = [sha256, ...state.failedShas.filter(item => item !== sha256)].slice(0, MAX_FAILED_SHAS)
    const active = state.active?.sha256 === sha256 ? undefined : state.active
    await this.writeState({ ...(active ? { active } : {}), failedShas })
    await rm(join(this.cacheDir, sha256.slice(0, 16)), { recursive: true, force: true }).catch(() => undefined)
    this.lastResult = 'error'
    this.lastMessage = `Rolled back cached connector: ${reason}`
    this.currentLaunch = {
      source: 'bundled',
      version: this.bundledMeta.version,
      commit: this.bundledMeta.commit,
    }
  }

  private async fetchManifest(): Promise<{ manifest: ConnectorUpdateManifest; feedUrl: string }> {
    let lastError: unknown
    for (const url of this.feedUrls) {
      try {
        const response = await this.fetchImpl(url, {
          cache: 'no-store',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} from ${url}`)
        }
        const parsed = parseConnectorManifest(await response.json())
        if (!parsed) throw new Error(`Invalid connector manifest from ${url}`)
        return { manifest: parsed, feedUrl: url }
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'No connector feed URL configured'))
  }

  private async downloadVerifiedBundle(manifest: ConnectorUpdateManifest, primaryFeedUrl: string): Promise<Buffer> {
    const customFeed = Boolean(process.env.DSH_BRIDGE_CONNECTOR_FEED_URL?.trim())
      || this.feedUrls[0] !== DEFAULT_CONNECTOR_FEED_URLS[0]
    const candidates = [primaryFeedUrl, ...this.feedUrls.filter(url => url !== primaryFeedUrl)]
    let lastError: unknown
    for (const manifestUrl of candidates) {
      try {
        const resolvedUrl = new URL(manifest.file, manifestUrl).href
        const allowedOrigin = customFeed ? new URL(manifestUrl).origin : undefined
        if (!isAllowedBundleUrl(resolvedUrl, allowedOrigin)) {
          throw new Error(`Blocked untrusted connector download URL: ${resolvedUrl}`)
        }
        const response = await this.fetchImpl(resolvedUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} from ${resolvedUrl}`)
        }
        const lengthHeader = Number(response.headers.get('content-length') || 0)
        if (lengthHeader > MAX_BUNDLE_BYTES) {
          throw new Error(`Connector bundle exceeds ${MAX_BUNDLE_BYTES} bytes`)
        }
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.length > MAX_BUNDLE_BYTES) {
          throw new Error(`Connector bundle exceeds ${MAX_BUNDLE_BYTES} bytes`)
        }
        if (bytes.length !== manifest.size) {
          throw new Error(`Connector bundle size mismatch (expected ${manifest.size}, got ${bytes.length})`)
        }
        const actualSha = sha256Hex(bytes)
        if (actualSha !== manifest.sha256) {
          throw new Error(`Connector bundle SHA-256 mismatch (expected ${manifest.sha256}, got ${actualSha})`)
        }
        return bytes
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Failed to download connector bundle'))
  }

  async checkAndDownload(): Promise<ConnectorUpdateCheckResult> {
    if (this.checking) {
      return { status: this.lastResult ?? 'up-to-date', ...(this.lastMessage ? { message: this.lastMessage } : {}) }
    }
    this.checking = true
    this.lastCheckedAt = new Date().toISOString()
    try {
      const { manifest, feedUrl } = await this.fetchManifest()
      if (!verifyManifestSignature(manifest, this.publicKeyPem)) {
        const msg = 'Connector manifest signature verification failed'
        this.lastResult = 'error'
        this.lastMessage = msg
        return { status: 'error', message: msg }
      }
      if (manifest.localAdminProtocol !== LOCAL_ADMIN_PROTOCOL_VERSION) {
        const msg = `Connector update requires protocol v${manifest.localAdminProtocol} (plugin supports v${LOCAL_ADMIN_PROTOCOL_VERSION})`
        this.lastResult = 'incompatible'
        this.lastMessage = msg
        return { status: 'incompatible', version: manifest.version, commit: manifest.commit, message: msg }
      }
      const depCheck = checkExternalDepsCompatible(manifest.externalDeps, this.installedDeps(Object.keys(manifest.externalDeps)))
      if (!depCheck.ok) {
        this.lastResult = 'incompatible'
        this.lastMessage = depCheck.reason
        return {
          status: 'incompatible',
          version: manifest.version,
          commit: manifest.commit,
          ...(depCheck.reason ? { message: depCheck.reason } : {}),
        }
      }

      const current = await this.resolveLaunch()
      const state = await this.readState()
      if (state.failedShas.includes(manifest.sha256)) {
        const msg = `Skipping previously failed connector build ${manifest.sha256.slice(0, 12)}`
        this.lastResult = 'up-to-date'
        this.lastMessage = msg
        return { status: 'up-to-date', version: current.version, commit: current.commit, message: msg }
      }

      if (!isNewerConnector(manifest, current)) {
        this.lastResult = 'up-to-date'
        this.lastMessage = undefined
        return { status: 'up-to-date', version: current.version, commit: current.commit }
      }

      const bytes = await this.downloadVerifiedBundle(manifest, feedUrl)
      const targetDir = join(this.cacheDir, manifest.sha256.slice(0, 16))
      await mkdir(targetDir, { recursive: true, mode: 0o700 })
      const targetFile = join(targetDir, 'connector.mjs')
      const tempFile = join(targetDir, `.connector.${randomUUID()}.tmp`)
      try {
        await writeFile(tempFile, bytes, { flag: 'wx', mode: 0o600 })
        await rename(tempFile, targetFile)
      } finally {
        await rm(tempFile, { force: true }).catch(() => undefined)
      }

      await this.writeState({
        active: {
          version: manifest.version,
          commit: manifest.commit,
          sha256: manifest.sha256,
          size: manifest.size,
          localAdminProtocol: manifest.localAdminProtocol,
          filePath: targetFile,
          baseBundledCommit: this.bundledMeta.commit,
        },
        failedShas: state.failedShas,
      })
      await this.pruneOldDirs(dirname(targetFile))

      this.currentLaunch = {
        source: 'cached',
        overridePath: targetFile,
        version: manifest.version,
        commit: manifest.commit,
        sha256: manifest.sha256,
      }
      this.lastResult = 'updated'
      this.lastMessage = `Updated to ${manifest.version} (${manifest.commit.slice(0, 8)})`
      return { status: 'updated', version: manifest.version, commit: manifest.commit, message: this.lastMessage }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastResult = 'error'
      this.lastMessage = message
      this.log.debug('agent-bridge: connector update check failed', error)
      return { status: 'error', message }
    } finally {
      this.checking = false
    }
  }

  snapshot(autoUpdate: boolean): ConnectorUpdateState {
    return {
      autoUpdate,
      source: this.currentLaunch.source,
      version: this.currentLaunch.version,
      commit: this.currentLaunch.commit,
      bundledVersion: this.bundledMeta.version,
      bundledCommit: this.bundledMeta.commit,
      checking: this.checking,
      ...(this.lastCheckedAt ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.lastResult ? { lastResult: this.lastResult } : {}),
      ...(this.lastMessage ? { lastMessage: this.lastMessage } : {}),
    }
  }
}
