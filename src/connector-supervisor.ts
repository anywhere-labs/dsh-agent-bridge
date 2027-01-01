/**
 * Supervisor for the embedded `connector-v3` runtime (`aa.v3.LocalAdmin` over local MeshCall).
 * Probes `~/.agents-anywhere/connector-v3/local-admin.json` first and yields (`delegated`) whenever
 * Agents Anywhere Desktop or an external `aa-connector` process is already running, never spawning
 * a duplicate Connector or stopping the external instance.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Mesh, Router } from 'meshcall'
import { processAlive } from './endpoint.js'
import { detectDesktop, type DesktopDetection } from './desktop/detect.js'
import { desktopLaunchUrl, launchDesktop, type DesktopLauncher } from './desktop/launch.js'
import { silentLog, type Log } from './host/log.js'
import type { ConnectorBootstrapLogs } from './logs/connector-logs.js'
import { startupFailureDiagnostic } from './logs/sanitize.js'
import {
  DEFAULT_CONNECTOR_SERVER_URL, defaultConnectorDataDir, normalizeServerUrl, readConnectorSettings, writeConnectorSettings,
} from './connector-settings.js'
import { ConnectorUpdater, type ResolvedConnectorLaunch } from './connector-updater.js'
import {
  DEFAULT_CONNECTOR_SETTINGS, type ConnectorAgentSummary, type ConnectorDelegatedKind, type ConnectorDesktopState,
  type ConnectorLiveSummary, type ConnectorManagementState, type ConnectorMobileLoginSnapshot,
  type ConnectorOwnership, type ConnectorPairingSummary, type ConnectorPendingLogin,
  type ConnectorSettings, type ConnectorStatusSummary, type MobileLoginQrStatus, type StartupFailureDiagnostic,
} from './management-contract.js'
import { mapAgentInfo } from './connector-client.js'
import { terminateProcessTree } from './windows-process.js'

async function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function valueWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onLateResolve?: (value: T) => void,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const tracked = promise.then(
    value => {
      if (timedOut) {
        onLateResolve?.(value)
        return undefined
      }
      return value
    },
    error => {
      if (timedOut) return undefined
      throw error
    },
  )
  try {
    return await Promise.race([
      tracked,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          timedOut = true
          resolve(undefined)
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Resolve the server URL passed to `aa.v3.LocalAdmin.login_start`.
 * When the caller explicitly provides an empty `serverUrl` (e.g. Cloud sign-in), it overrides
 * both previously saved settings and the active/previous status server URL so signing into Cloud
 * after a self-hosted session never silently falls back to the old self-hosted server.
 */
export function resolveLoginServerUrl(input: {
  readonly requested?: string | undefined
  readonly hasExplicitServerUrl: boolean
  readonly savedServerUrl: string
  readonly statusServerUrl?: string | null | undefined
  readonly defaultServerUrl: string
}): string {
  if (input.hasExplicitServerUrl) {
    return input.requested || input.defaultServerUrl
  }
  return input.savedServerUrl || input.statusServerUrl || input.defaultServerUrl
}

const LOCAL_ADMIN_SERVICE = 'aa.v3.LocalAdmin'
const AGENTS_SERVICE = 'aa.v3.Agents'
const PROBE_TIMEOUT_MS = 1_500
const PROBE_DETAILS_TIMEOUT_MS = 1_500
const READY_TIMEOUT_MS = 20_000
const RPC_TIMEOUT_MS = 10_000
const STOP_TIMEOUT_MS = 5_000
const KILL_TIMEOUT_MS = 2_000
const DELEGATED_POLL_MS = 5_000
const DESKTOP_POLL_MS = process.platform === 'win32' ? 5_000 : 2_500
const DESKTOP_AUTOSTART_SETTLE_MS = 8_000
const DESKTOP_OPEN_SETTLE_MS = 2_500
const DESKTOP_SETTLE_POLL_MS = 150
const AUTO_UPDATE_INITIAL_DELAY_MS = 15_000
const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1_000
const PROFILE_REFRESH_TTL_MS = 15_000
const PROFILE_SYNC_SOFT_WAIT_MS = 1_200
const MAX_STDERR_BYTES = 8_192

export interface RemoteUserProfile {
  id: string
  name?: string
  email?: string
  avatar?: string | null
}

export class MobileLoginError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'MobileLoginError'
    this.code = code
    this.status = status
  }
}

function normalizeControlBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, '')
}

function parseMobileLoginError(status: number, body: unknown, fallback: string): MobileLoginError {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>
    const detail = rec['detail']
    if (detail && typeof detail === 'object') {
      const detailRec = detail as Record<string, unknown>
      const code = typeof detailRec['code'] === 'string' ? detailRec['code'] : undefined
      const message = typeof detailRec['message'] === 'string' ? detailRec['message'] : undefined
      if (code || message) {
        return new MobileLoginError(code ?? `http_${status}`, status, message ?? fallback)
      }
    }
    const code = typeof rec['code'] === 'string' ? rec['code'] : undefined
    const message = typeof rec['message'] === 'string'
      ? rec['message']
      : (typeof detail === 'string' ? detail : undefined)
    if (code || message) {
      return new MobileLoginError(code ?? `http_${status}`, status, message ?? fallback)
    }
  }
  return new MobileLoginError(`http_${status}`, status, fallback)
}

function parseMobileLoginStatusValue(raw: unknown): MobileLoginQrStatus {
  switch (raw) {
    case 'pending_scan':
    case 'pending_web_confirm':
    case 'approved':
    case 'consumed':
    case 'rejected':
    case 'expired':
      return raw
    default:
      return 'expired'
  }
}

/** Accept only clean HTTP(S) avatar URLs with no whitespace or control characters. */
export function sanitizeAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2_048 || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? trimmed : null
  } catch {
    return null
  }
}

async function fetchRemoteProfile(serverUrl: string, accessToken: string, force: boolean): Promise<RemoteUserProfile | null> {
  const base = serverUrl.trim().replace(/\/+$/u, '')
  if (!base) return null
  const url = `${base}/auth/me${force ? '?force=1' : ''}`
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(4_000),
    })
    if (!response.ok) return null
    const data = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (!data || typeof data !== 'object' || typeof data['id'] !== 'string' || !data['id']) return null
    const name = typeof data['display_name'] === 'string' && data['display_name'].trim() ? data['display_name'].trim() : undefined
    const email = typeof data['email'] === 'string' && data['email'].trim() ? data['email'].trim() : undefined
    const hasAvatar = 'avatar' in data
    const avatar = hasAvatar ? sanitizeAvatarUrl(data['avatar']) : undefined
    return {
      id: data['id'],
      ...(name !== undefined ? { name } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(avatar !== undefined ? { avatar } : {}),
    }
  } catch {
    return null
  }
}

const ACTIVE_PAIRING_STATUSES = new Set<ConnectorPairingSummary['status']>([
  'awaiting_allow',
  'pending_reveal',
  'awaiting_approval',
])

interface LocalAdminDiscovery {
  v: 1
  pid?: number
  instance_nonce: string
  mode?: 'cli' | 'rpc'
  connector_version?: string
  router_url: string
  admin_token: string
}

interface ConnectorLock {
  v: 1
  pid: number
  instance_nonce: string
}

interface RawLocalAdminStatus {
  pid: number
  host_mode: 'cli' | 'rpc'
  connector_version: string
  data_dir: string
  started_at?: string
  logged_in: boolean
  online: boolean
  mode: 'encrypted' | 'normal' | null
  needs_enrollment_choice: boolean
  server_url: string | null
  user: { id: string; email?: string; name?: string } | null
  device_id: string | null
  device_name: string | null
  connection: 'offline' | 'connecting' | 'online' | 'error'
  last_error: string | null
}

interface RawPendingLogin {
  server_url: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string | null
  access_level: 'device' | 'full'
  expires_at: string
}

interface RawAuthStatus {
  pending_login: RawPendingLogin | null
}

interface RawLoginState {
  status: 'none' | 'pending' | 'slow_down' | 'approved' | 'denied' | 'expired'
  auth: RawAuthStatus | null
}

interface RawPairing {
  pairing_id: string
  status: ConnectorPairingSummary['status']
  client_label: string
  platform: string | null
  sas_code: string | null
  expires_at: string
}

type RawPairingEvent =
  | { type: 'snapshot'; pairings: RawPairing[] }
  | { type: 'pairing_updated'; pairing: RawPairing }
  | { type: 'lockout'; retry_after_seconds?: number; reason?: string }

interface ConnectorReadyPayload {
  v: 1
  event: 'ready'
  router_url: string
  admin_token: string
  connector_version?: string
}

export interface ConnectorSupervisorOptions {
  dataDir: string
  bridgeHome: string
  entryPath: string
  execPath?: string
  electron?: boolean
  defaultServerUrl?: string
  readyTimeoutMs?: number
  autoRecover?: boolean
  delegatedPollMs?: number
  desktopPollMs?: number
  enableDesktopHandoff?: boolean
  detectDesktop?: () => Promise<DesktopDetection>
  launchDesktop?: DesktopLauncher
  desktopAutoStartSettleMs?: number
  openDesktopSettleMs?: number
  updater?: ConnectorUpdater
  enableAutoUpdate?: boolean
  autoUpdateInitialDelayMs?: number
  autoUpdateIntervalMs?: number
  fetchProfile?: (serverUrl: string, accessToken: string, force: boolean) => Promise<RemoteUserProfile | null>
  profileRefreshTtlMs?: number
  bootstrapLogs?: ConnectorBootstrapLogs
  onStartupFailure?: (failure: StartupFailureDiagnostic | null) => void
  log?: Log
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

async function readDiscovery(dataDir: string): Promise<LocalAdminDiscovery | undefined> {
  const raw = await readJsonFile(join(dataDir, 'local-admin.json')) as Partial<LocalAdminDiscovery> | undefined
  if (
    raw
    && raw.v === 1
    && typeof raw.router_url === 'string'
    && raw.router_url.length > 0
    && typeof raw.admin_token === 'string'
    && raw.admin_token.length > 0
    && typeof raw.instance_nonce === 'string'
  ) {
    return raw as LocalAdminDiscovery
  }
  return undefined
}

async function readLock(dataDir: string): Promise<ConnectorLock | undefined> {
  const raw = await readJsonFile(join(dataDir, 'connector.lock')) as Partial<ConnectorLock> | undefined
  if (raw && raw.v === 1 && typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 && typeof raw.instance_nonce === 'string') {
    return raw as ConnectorLock
  }
  return undefined
}

function toStatusSummary(raw: RawLocalAdminStatus): ConnectorStatusSummary {
  return {
    pid: raw.pid,
    hostMode: raw.host_mode,
    connectorVersion: raw.connector_version,
    dataDir: raw.data_dir,
    ...(typeof raw.started_at === 'string' ? { startedAt: raw.started_at } : {}),
    loggedIn: raw.logged_in,
    online: raw.online,
    mode: raw.mode,
    needsEnrollmentChoice: raw.needs_enrollment_choice,
    serverUrl: raw.server_url,
    user: raw.user ? { id: raw.user.id, ...(raw.user.email ? { email: raw.user.email } : {}), ...(raw.user.name ? { name: raw.user.name } : {}) } : null,
    deviceId: raw.device_id,
    deviceName: raw.device_name,
    connection: raw.connection,
    lastError: raw.last_error,
  }
}

function toPendingLogin(raw: RawPendingLogin): ConnectorPendingLogin {
  return {
    serverUrl: raw.server_url,
    userCode: raw.user_code,
    verificationUri: raw.verification_uri,
    verificationUriComplete: raw.verification_uri_complete,
    accessLevel: raw.access_level,
    expiresAt: raw.expires_at,
  }
}

function toPairingSummary(raw: RawPairing): ConnectorPairingSummary {
  return {
    pairingId: raw.pairing_id,
    status: raw.status,
    clientLabel: raw.client_label,
    platform: raw.platform,
    sasCode: raw.sas_code,
    expiresAt: raw.expires_at,
  }
}

function parseStderrMessage(stderr: string): string | undefined {
  const lines = stderr.trim().split(/\r?\n/u).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as { ok?: boolean; error?: { message?: unknown } }
      if (parsed?.ok === false && typeof parsed.error?.message === 'string' && parsed.error.message) {
        return parsed.error.message
      }
    } catch { /* ignore non-JSON stderr line */ }
  }
  return lines.at(-1)
}

export class ConnectorSupervisor {
  readonly dataDir: string
  readonly bridgeHome: string
  readonly entryPath: string
  readonly execPath: string
  readonly electron: boolean
  readonly defaultServerUrl: string
  readonly readyTimeoutMs: number
  readonly autoRecover: boolean
  readonly delegatedPollMs: number
  readonly desktopPollMs: number
  readonly desktopHandoffEnabled: boolean
  readonly updater: ConnectorUpdater
  private readonly detectDesktopFn: () => Promise<DesktopDetection>
  private readonly launchDesktopFn: DesktopLauncher
  private readonly desktopAutoStartSettleMs: number
  private readonly openDesktopSettleMs: number
  private readonly enableAutoUpdate: boolean
  private readonly autoUpdateInitialDelayMs: number
  private readonly autoUpdateIntervalMs: number
  private readonly fetchProfileFn: (serverUrl: string, accessToken: string, force: boolean) => Promise<RemoteUserProfile | null>
  private readonly profileRefreshTtlMs: number
  private readonly bootstrapLogs: ConnectorBootstrapLogs | undefined
  private readonly onStartupFailure: ((failure: StartupFailureDiagnostic | null) => void) | undefined
  private readonly log: Log

  private mutex: Promise<unknown> = Promise.resolve()
  private generation = 0
  private closing = false
  private ownership: ConnectorOwnership = 'disabled'
  private delegatedKind: ConnectorDelegatedKind | undefined
  private desktopState: ConnectorDesktopState | undefined
  private settings: ConnectorSettings = { ...DEFAULT_CONNECTOR_SETTINGS }
  private status: ConnectorStatusSummary | undefined
  private pendingLogin: ConnectorPendingLogin | undefined
  private pairings = new Map<string, ConnectorPairingSummary>()
  private agents: ConnectorAgentSummary[] = []
  private lastAgentsJson = '[]'
  private readonly agentListeners = new Set<(agents: ConnectorAgentSummary[]) => void>()
  private readonly stateListeners = new Set<() => void>()
  private lastStateSummaryJson = ''
  private lastError: string | undefined
  private startupFailure: StartupFailureDiagnostic | null = null
  private child: ChildProcess | undefined
  private activeLaunch: ResolvedConnectorLaunch | undefined
  private activeLaunchAt = 0
  private adminMesh: Mesh | undefined
  private watchAbort: AbortController | undefined
  private loginWatchAbort: AbortController | undefined
  private roleTimer: NodeJS.Timeout | undefined
  private roleTickInFlight = false
  private desktopAutoLaunchAttempted = false
  private autoUpdateInitialTimer: NodeJS.Timeout | undefined
  private autoUpdateTimer: NodeJS.Timeout | undefined
  private profileCache: { key: string; fetchedAt: number; profile: RemoteUserProfile } | undefined
  private profileLastAttempt: { key: string; at: number } | undefined
  private profileInFlight: { key: string; force: boolean; promise: Promise<void> } | undefined

  constructor(options: ConnectorSupervisorOptions) {
    this.dataDir = options.dataDir
    this.bridgeHome = options.bridgeHome
    this.entryPath = options.entryPath
    this.execPath = options.execPath ?? process.execPath
    this.electron = options.electron ?? Boolean(process.versions.electron)
    this.defaultServerUrl = options.defaultServerUrl ?? DEFAULT_CONNECTOR_SERVER_URL
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
    this.autoRecover = options.autoRecover ?? true
    this.delegatedPollMs = options.delegatedPollMs ?? DELEGATED_POLL_MS
    this.desktopPollMs = options.desktopPollMs ?? options.delegatedPollMs ?? DESKTOP_POLL_MS
    this.desktopHandoffEnabled = options.enableDesktopHandoff
      ?? (Boolean(options.detectDesktop) || resolve(options.dataDir) === resolve(defaultConnectorDataDir()))
    this.detectDesktopFn = options.detectDesktop ?? (() => detectDesktop())
    this.launchDesktopFn = options.launchDesktop ?? launchDesktop
    this.desktopAutoStartSettleMs = options.desktopAutoStartSettleMs ?? DESKTOP_AUTOSTART_SETTLE_MS
    this.openDesktopSettleMs = options.openDesktopSettleMs ?? DESKTOP_OPEN_SETTLE_MS
    this.desktopState = this.desktopHandoffEnabled ? { status: 'absent', canOpen: false } : undefined
    this.bootstrapLogs = options.bootstrapLogs
    this.onStartupFailure = options.onStartupFailure
    this.log = options.log ?? silentLog
    this.updater = options.updater ?? new ConnectorUpdater({
      bridgeHome: options.bridgeHome,
      bundledEntryPath: options.entryPath,
      log: this.log,
    })
    this.enableAutoUpdate = options.enableAutoUpdate
      ?? (process.env.DSH_BRIDGE_CONNECTOR_AUTO_UPDATE !== '0' && process.env.NODE_ENV !== 'test')
    this.autoUpdateInitialDelayMs = options.autoUpdateInitialDelayMs ?? AUTO_UPDATE_INITIAL_DELAY_MS
    this.autoUpdateIntervalMs = options.autoUpdateIntervalMs ?? AUTO_UPDATE_INTERVAL_MS
    this.fetchProfileFn = options.fetchProfile ?? fetchRemoteProfile
    this.profileRefreshTtlMs = options.profileRefreshTtlMs ?? PROFILE_REFRESH_TTL_MS
  }

  private profileKey(serverUrl: string, userId: string): string {
    return `${serverUrl.trim().replace(/\/+$/u, '')}\0${userId}`
  }

  private clearProfileCache(): void {
    this.profileCache = undefined
    this.profileLastAttempt = undefined
  }

  private shouldSyncProfile(serverUrl: string, userId: string, force: boolean): boolean {
    if (force) return true
    const key = this.profileKey(serverUrl, userId)
    const now = Date.now()
    if (this.profileCache?.key === key && now - this.profileCache.fetchedAt < this.profileRefreshTtlMs) {
      return false
    }
    if (this.profileLastAttempt?.key === key && now - this.profileLastAttempt.at < this.profileRefreshTtlMs) {
      return false
    }
    return true
  }

  private syncProfileWithToken(
    serverUrl: string,
    userId: string,
    getToken: () => Promise<string | undefined>,
    force: boolean,
  ): Promise<void> {
    const key = this.profileKey(serverUrl, userId)
    if (this.profileInFlight && this.profileInFlight.key === key && (!force || this.profileInFlight.force)) {
      return this.profileInFlight.promise
    }
    this.profileLastAttempt = { key, at: Date.now() }
    let flight!: { key: string; force: boolean; promise: Promise<void> }
    const promise = (async () => {
      try {
        const token = await getToken()
        if (!token || this.closing) return
        const profile = await this.fetchProfileFn(serverUrl, token, force)
        if (!profile || profile.id !== userId || this.closing) return
        this.profileCache = { key, fetchedAt: Date.now(), profile }
      } catch {
        /* Profile/avatar sync is best-effort and must never fail Connector status operations. */
      } finally {
        if (this.profileInFlight === flight) {
          this.profileInFlight = undefined
        }
      }
    })()
    flight = { key, force, promise }
    this.profileInFlight = flight
    return promise
  }

  startupDiagnostic(): StartupFailureDiagnostic | null {
    return this.startupFailure ? { ...this.startupFailure } : null
  }

  currentAgents(): ConnectorAgentSummary[] {
    return this.agents.map(item => ({ ...item }))
  }

  subscribeAgents(listener: (agents: ConnectorAgentSummary[]) => void): () => void {
    this.agentListeners.add(listener)
    return () => {
      this.agentListeners.delete(listener)
    }
  }

  private setAgents(next: ConnectorAgentSummary[]): void {
    this.agents = next
    const json = JSON.stringify(next)
    if (json === this.lastAgentsJson) return
    this.lastAgentsJson = json
    const copy = next.map(item => ({ ...item }))
    for (const listener of this.agentListeners) {
      try {
        listener(copy)
      } catch {
        // Listener errors must never destabilize the supervisor.
      }
    }
  }

  private setStartupFailure(error: unknown | null, event = 'connector.start_failed'): void {
    if (error === null) {
      if (this.startupFailure === null) return
      this.startupFailure = null
      this.onStartupFailure?.(null)
      return
    }
    this.startupFailure = startupFailureDiagnostic(error, 'plugin', event)
    this.onStartupFailure?.({ ...this.startupFailure })
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(work, work)
    this.mutex = run.catch(() => undefined)
    return run
  }

  private async loadSettings(): Promise<ConnectorSettings> {
    try {
      this.settings = await readConnectorSettings(this.bridgeHome)
    } catch (error) {
      this.settings = { ...DEFAULT_CONNECTOR_SETTINGS }
      this.lastError = error instanceof Error ? error.message : String(error)
    }
    return this.settings
  }

  private async fetchAgentsFromMesh(
    mesh: Mesh,
    refresh: boolean,
    timeoutMs: number,
  ): Promise<ConnectorAgentSummary[] | undefined> {
    try {
      const tunnel = await mesh.unary<{ scopes: string[]; ttl_seconds: number; principal: string }, { device_id: string }>(
        LOCAL_ADMIN_SERVICE,
        'open_local_tunnel',
        { scopes: [AGENTS_SERVICE], ttl_seconds: 300, principal: 'dsh-agent-bridge-panel' },
        { timeoutMs },
      )
      if (!tunnel?.device_id) return undefined
      const res = await mesh.unary<Record<string, never>, { agents: Parameters<typeof mapAgentInfo>[0][] }>(
        AGENTS_SERVICE,
        refresh ? 'refresh_scan' : 'list',
        {},
        { instance: tunnel.device_id, timeoutMs },
      )
      return res.agents.map(mapAgentInfo)
    } catch {
      return undefined
    }
  }

  private async probeExternal(options?: {
    syncProfile?: boolean
    forceProfile?: boolean
  }): Promise<{ status: RawLocalAdminStatus; accessToken?: string; agents?: ConnectorAgentSummary[] } | undefined> {
    const discovery = await readDiscovery(this.dataDir)
    if (!discovery) return undefined
    let mesh: Mesh | undefined
    try {
      mesh = await valueWithTimeout(
        Mesh.connect(new Router(discovery.router_url), {
          token: discovery.admin_token,
          retry: false,
        }),
        PROBE_TIMEOUT_MS,
        lateMesh => { void lateMesh.close().catch(() => undefined) },
      )
      if (!mesh) return undefined

      const rawStatus = await mesh.unary<Record<string, never>, RawLocalAdminStatus>(
        LOCAL_ADMIN_SERVICE,
        'status',
        {},
        { timeoutMs: PROBE_TIMEOUT_MS },
      )
      const status: RawLocalAdminStatus = rawStatus.connector_version?.trim()
        ? rawStatus
        : {
          ...rawStatus,
          connector_version: discovery.connector_version?.trim() || rawStatus.connector_version || '',
        }

      // Status is the liveness signal. Agent discovery and profile token lookup are
      // enrichment, so their latency must never make a healthy Connector unavailable.
      const details = await valueWithTimeout(Promise.all([
        (async (): Promise<string | undefined> => {
          if (
            options?.syncProfile
            && status.logged_in
            && status.user
            && status.server_url
            && this.shouldSyncProfile(status.server_url, status.user.id, Boolean(options.forceProfile))
          ) {
            const tokenRes = await mesh!.unary<{ min_validity_seconds?: number }, { access_token?: string }>(
              LOCAL_ADMIN_SERVICE,
              'get_access_token',
              { min_validity_seconds: 30 },
              { timeoutMs: PROBE_DETAILS_TIMEOUT_MS },
            ).catch(() => undefined)
            if (typeof tokenRes?.access_token === 'string' && tokenRes.access_token) {
              return tokenRes.access_token
            }
          }
          return undefined
        })(),
        this.fetchAgentsFromMesh(mesh, false, PROBE_DETAILS_TIMEOUT_MS),
      ] as const).catch(() => [undefined, undefined] as const), PROBE_DETAILS_TIMEOUT_MS)
      return {
        status,
        ...(details?.[0] ? { accessToken: details[0] } : {}),
        ...(details?.[1] ? { agents: details[1] } : {}),
      }
    } catch {
      return undefined
    } finally {
      await mesh?.close().catch(() => undefined)
    }
  }

  private clearRoleWatch(): void {
    if (this.roleTimer) {
      clearInterval(this.roleTimer)
      this.roleTimer = undefined
    }
  }

  private clearAutoUpdateWatch(): void {
    if (this.autoUpdateInitialTimer) {
      clearTimeout(this.autoUpdateInitialTimer)
      this.autoUpdateInitialTimer = undefined
    }
    if (this.autoUpdateTimer) {
      clearInterval(this.autoUpdateTimer)
      this.autoUpdateTimer = undefined
    }
  }

  private ensureAutoUpdateWatch(): void {
    if (!this.enableAutoUpdate || this.settings.autoUpdate === false || this.closing) {
      this.clearAutoUpdateWatch()
      return
    }
    if (this.autoUpdateInitialTimer || this.autoUpdateTimer) return
    const runTick = () => {
      if (this.closing || this.settings.autoUpdate === false || !this.settings.enabled) return
      if (this.ownership === 'delegated') return
      void this.checkForUpdate().catch(() => undefined)
    }
    if (this.autoUpdateIntervalMs > 0) {
      this.autoUpdateTimer = setInterval(runTick, this.autoUpdateIntervalMs)
      this.autoUpdateTimer.unref()
    }
    if (this.autoUpdateInitialDelayMs >= 0) {
      this.autoUpdateInitialTimer = setTimeout(() => {
        this.autoUpdateInitialTimer = undefined
        runTick()
      }, this.autoUpdateInitialDelayMs)
      this.autoUpdateInitialTimer.unref()
    }
  }

  private ensureRoleWatch(): void {
    const pollMs = this.desktopHandoffEnabled ? this.desktopPollMs : this.delegatedPollMs
    if (
      this.roleTimer
      || this.closing
      || pollMs <= 0
      || (!this.desktopHandoffEnabled && (this.ownership !== 'delegated' || !this.autoRecover))
    ) {
      return
    }
    this.roleTimer = setInterval(() => {
      if (this.roleTickInFlight || this.closing) return
      this.roleTickInFlight = true
      void this.exclusive(() => this.syncRoleInternal({ syncDetails: false, allowRecover: this.autoRecover }))
        .catch(() => undefined)
        .finally(() => { this.roleTickInFlight = false })
    }, pollMs)
    this.roleTimer.unref()
  }

  private async detectCurrentDesktop(): Promise<DesktopDetection> {
    if (!this.desktopHandoffEnabled) {
      return { status: 'absent', message: '' }
    }
    return await this.detectDesktopFn().catch((error): DesktopDetection => ({
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    }))
  }

  private async yieldManagedForDesktop(message: string): Promise<void> {
    const wasManaged = this.ownership === 'managed' || this.ownership === 'starting' || Boolean(this.child)
    if (wasManaged) {
      this.log.info(message)
      this.generation++
      await this.stopManagedInternal()
    } else {
      this.loginWatchAbort?.abort()
      this.loginWatchAbort = undefined
    }
  }

  private async syncExternalProfile(
    external: { status: RawLocalAdminStatus; accessToken?: string } | undefined,
    options?: { forceProfile?: boolean; waitForProfile?: boolean },
  ): Promise<void> {
    if (!external) return
    const { status, accessToken } = external
    if (!status.logged_in || !status.user || !status.server_url) {
      this.clearProfileCache()
      return
    }
    if (!accessToken) return
    const syncPromise = this.syncProfileWithToken(
      status.server_url,
      status.user.id,
      async () => accessToken,
      Boolean(options?.forceProfile),
    )
    if (options?.waitForProfile || options?.forceProfile) {
      await Promise.race([syncPromise, delay(PROFILE_SYNC_SOFT_WAIT_MS)])
    } else {
      void syncPromise
    }
  }

  private async settleDesktopRunning(
    settleMs: number,
    options?: { waitForExternal?: boolean; forceProfile?: boolean; waitForProfile?: boolean },
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, settleMs)
    let lastRunning: Extract<DesktopDetection, { status: 'running' }> | undefined
    for (;;) {
      if (this.closing) return false
      const next = await this.detectCurrentDesktop()
      if (next.status === 'running') {
        lastRunning = next
        if (!options?.waitForExternal) {
          await this.applyDesktopRunning(next, options)
          return true
        }
        const external = await this.probeExternal({
          syncProfile: true,
          ...(options.forceProfile ? { forceProfile: true } : {}),
        })
        if (external || Date.now() >= deadline) {
          await this.applyDesktopRunning(next, options, external)
          return true
        }
      } else if (next.status === 'error') {
        await this.applyDesktopErrorAndStop(next)
        return true
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await delay(Math.min(DESKTOP_SETTLE_POLL_MS, remaining))
    }
    if (lastRunning && !this.closing) {
      await this.applyDesktopRunning(lastRunning, options)
      return true
    }
    return false
  }

  private async applyDesktopRunning(
    detected: Extract<DesktopDetection, { status: 'running' }>,
    options?: { forceProfile?: boolean; waitForProfile?: boolean },
    preProbed?: { status: RawLocalAdminStatus; accessToken?: string; agents?: ConnectorAgentSummary[] },
  ): Promise<void> {
    await this.yieldManagedForDesktop('agent-bridge: Agents Anywhere Desktop detected; yielding Connector control')
    const external = preProbed ?? await this.probeExternal({ syncProfile: true, ...(options?.forceProfile ? { forceProfile: true } : {}) })
    this.ownership = 'delegated'
    this.delegatedKind = 'desktop'
    this.desktopState = { status: 'running', canOpen: true, message: detected.message }
    this.status = external ? toStatusSummary(external.status) : undefined
    this.pendingLogin = undefined
    this.pairings.clear()
    this.setAgents(external?.agents ?? this.agents)
    this.lastError = undefined
    this.setStartupFailure(null)
    if (!external) this.clearProfileCache()
    else await this.syncExternalProfile(external, options)
    this.emitStateChanged()
    this.ensureRoleWatch()
  }

  private async applyDesktopInstalled(
    detected: Extract<DesktopDetection, { status: 'installed' }>,
    options?: { allowAutoLaunch?: boolean; forceProfile?: boolean; waitForProfile?: boolean },
  ): Promise<void> {
    await this.yieldManagedForDesktop('agent-bridge: Agents Anywhere Desktop is installed; yielding Connector control')
    this.ownership = 'delegated'
    this.delegatedKind = 'desktop'
    this.desktopState = { status: 'installed', canOpen: true, message: detected.message }
    this.status = undefined
    this.clearProfileCache()
    this.pendingLogin = undefined
    this.pairings.clear()
    this.setAgents([])
    this.lastError = undefined
    this.setStartupFailure(null)
    this.emitStateChanged()

    const silentArgs = detected.silentLaunchArgs?.filter(arg => arg.trim().length > 0) ?? []
    if (
      options?.allowAutoLaunch
      && this.settings.enabled
      && !this.desktopAutoLaunchAttempted
      && detected.packaged
      && silentArgs.length > 0
      && !this.closing
    ) {
      this.desktopAutoLaunchAttempted = true
      this.log.info(`agent-bridge: silently launching Agents Anywhere Desktop (${silentArgs.join(' ')})`)
      try {
        await this.launchDesktopFn(detected, desktopLaunchUrl(detected.scheme), { silent: true })
        await this.settleDesktopRunning(this.desktopAutoStartSettleMs, {
          waitForExternal: true,
          ...(options.forceProfile ? { forceProfile: true } : {}),
          ...(options.waitForProfile !== undefined ? { waitForProfile: options.waitForProfile } : {}),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.lastError = message
        this.log.warn(`agent-bridge: failed to silently launch Agents Anywhere Desktop: ${message}`)
      }
    }

    this.ensureRoleWatch()
  }

  private async applyDesktopErrorAndStop(detected: Extract<DesktopDetection, { status: 'error' }>): Promise<void> {
    if (this.ownership === 'managed' || this.ownership === 'starting' || Boolean(this.child)) {
      this.generation++
      await this.stopManagedInternal()
    }
    this.ownership = 'error'
    this.delegatedKind = undefined
    this.desktopState = { status: 'error', canOpen: false, message: detected.message }
    this.status = undefined
    this.clearProfileCache()
    this.pendingLogin = undefined
    this.pairings.clear()
    this.setAgents([])
    this.lastError = detected.message
    this.setStartupFailure(new Error(detected.message), 'desktop.detect_failed')
    this.ensureRoleWatch()
  }

  private setDelegated(raw: RawLocalAdminStatus, agents?: ConnectorAgentSummary[]): void {
    const nextKind: ConnectorDelegatedKind = raw.host_mode === 'cli'
      ? 'cli'
      : this.desktopHandoffEnabled
        ? 'external'
        : 'desktop'
    const changed = this.ownership !== 'delegated' || this.delegatedKind !== nextKind
    this.ownership = 'delegated'
    this.delegatedKind = nextKind
    this.status = toStatusSummary(raw)
    this.pendingLogin = undefined
    this.pairings.clear()
    this.setAgents(agents ?? this.agents)
    this.lastError = undefined
    this.setStartupFailure(null)
    if (changed) {
      this.log.info(`agent-bridge: connector.delegated (${nextKind})`)
    }
    this.emitStateChanged()
    this.ensureRoleWatch()
  }

  private async checkExternalOrLock(options?: {
    syncProfile?: boolean
    forceProfile?: boolean
    waitForProfile?: boolean
  }): Promise<boolean> {
    const external = await this.probeExternal({
      ...(options?.syncProfile ? { syncProfile: true } : {}),
      ...(options?.forceProfile ? { forceProfile: true } : {}),
    })
    if (external) {
      this.setDelegated(external.status, external.agents)
      await this.syncExternalProfile(external, options)
      return true
    }
    if (!this.desktopHandoffEnabled) {
      this.clearRoleWatch()
    }
    const lock = await readLock(this.dataDir)
    if (lock && processAlive(lock.pid)) {
      this.ownership = 'conflict'
      this.delegatedKind = undefined
      this.status = undefined
      this.pendingLogin = undefined
      this.pairings.clear()
      this.setAgents([])
      this.lastError = `Another Connector process (PID ${lock.pid}) holds connector.lock but did not respond to LocalAdmin probe`
      return true
    }
    return false
  }

  onStateChanged(listener: () => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  liveSummary(): ConnectorLiveSummary {
    const userName = this.status?.user?.name || this.status?.user?.email || undefined
    const connectorVersion = this.status?.connectorVersion?.trim()
      || (this.ownership !== 'delegated' ? this.updater.snapshot(this.settings.autoUpdate !== false).version.trim() : '')
      || undefined
    return {
      ownership: this.ownership,
      ...(this.delegatedKind ? { delegatedKind: this.delegatedKind } : {}),
      ...(this.desktopState ? { desktopStatus: this.desktopState.status } : {}),
      ...(connectorVersion ? { connectorVersion } : {}),
      loggedIn: Boolean(this.status?.loggedIn),
      online: Boolean(this.status?.online),
      ...(this.status?.connection ? { connection: this.status.connection } : {}),
      ...(this.status?.mode !== undefined ? { mode: this.status.mode } : {}),
      ...(this.status ? { needsEnrollmentChoice: this.status.needsEnrollmentChoice } : {}),
      ...(userName ? { userName } : {}),
      ...(this.status?.deviceName !== undefined ? { deviceName: this.status.deviceName } : {}),
      pairings: [...this.pairings.values()].map(item => ({ ...item })),
    }
  }

  private emitStateChanged(): void {
    if (this.stateListeners.size === 0) return
    const nextJson = JSON.stringify([
      this.liveSummary(),
      this.settings.enabled,
      this.settings.serverUrl,
      this.status?.pid,
      this.status?.startedAt,
      this.status?.serverUrl,
      this.status?.deviceId,
      this.status?.user?.id,
    ])
    if (nextJson === this.lastStateSummaryJson) return
    this.lastStateSummaryJson = nextJson
    for (const listener of this.stateListeners) {
      try { listener() } catch { /* listener failure must not break supervisor */ }
    }
  }

  private async stopManagedInternal(timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
    if (!this.desktopHandoffEnabled) {
      this.clearRoleWatch()
    }
    this.watchAbort?.abort()
    this.watchAbort = undefined
    this.loginWatchAbort?.abort()
    this.loginWatchAbort = undefined

    const mesh = this.adminMesh
    this.adminMesh = undefined
    if (mesh) await mesh.close().catch(() => undefined)

    const child = this.child
    this.child = undefined
    if (!child) return
    this.bootstrapLogs?.record('stopping managed connector')

    const exited = new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      child.once('exit', () => resolve())
      child.once('error', () => resolve())
    })

    try {
      child.stdin?.end()
    } catch { /* ignore */ }

    const graceful = await waitWithTimeout(exited, timeoutMs)
    if (!graceful && typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string') {
      if (process.platform === 'win32') {
        await terminateProcessTree(child)
        await waitWithTimeout(exited, 500)
      } else {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        const terminated = await waitWithTimeout(exited, KILL_TIMEOUT_MS)
        if (!terminated && typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string') {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          await waitWithTimeout(exited, 500)
        }
      }
    }
  }

  private startWatchStreams(generation: number, mesh: Mesh): void {
    this.watchAbort?.abort()
    const abort = new AbortController()
    this.watchAbort = abort
    const { signal } = abort

    void (async () => {
      try {
        for await (const next of mesh.serverStream<Record<string, never>, RawLocalAdminStatus>(
          LOCAL_ADMIN_SERVICE,
          'watch_status',
          {},
          { signal },
        )) {
          if (signal.aborted || generation !== this.generation || this.ownership !== 'managed') return
          this.status = toStatusSummary(next)
          if (next.logged_in) {
            this.pendingLogin = undefined
            if (next.user && next.server_url && this.shouldSyncProfile(next.server_url, next.user.id, false)) {
              const userId = next.user.id
              const serverUrl = next.server_url
              void this.syncProfileWithToken(
                serverUrl,
                userId,
                async () => {
                  const res = await mesh.unary<{ min_validity_seconds?: number }, { access_token?: string }>(
                    LOCAL_ADMIN_SERVICE,
                    'get_access_token',
                    { min_validity_seconds: 30 },
                    { timeoutMs: PROBE_TIMEOUT_MS },
                  ).catch(() => undefined)
                  return typeof res?.access_token === 'string' && res.access_token ? res.access_token : undefined
                },
                false,
              )
            }
          } else {
            this.clearProfileCache()
          }
          this.emitStateChanged()
        }
      } catch (error) {
        if (!signal.aborted) this.log.debug('agent-bridge: connector watch_status ended', error)
      }
    })()

    void (async () => {
      try {
        for await (const event of mesh.serverStream<Record<string, never>, RawPairingEvent>(
          LOCAL_ADMIN_SERVICE,
          'watch_pairings',
          {},
          { signal },
        )) {
          if (signal.aborted || generation !== this.generation || this.ownership !== 'managed') return
          if (event.type === 'snapshot') {
            this.pairings.clear()
            for (const item of event.pairings) {
              if (ACTIVE_PAIRING_STATUSES.has(item.status)) {
                this.pairings.set(item.pairing_id, toPairingSummary(item))
              }
            }
          } else if (event.type === 'pairing_updated') {
            if (ACTIVE_PAIRING_STATUSES.has(event.pairing.status)) {
              this.pairings.set(event.pairing.pairing_id, toPairingSummary(event.pairing))
            } else {
              this.pairings.delete(event.pairing.pairing_id)
            }
          } else if (event.type === 'lockout') {
            this.lastError = `Pairing temporarily locked (${event.reason ?? 'lockout'})`
          }
          this.emitStateChanged()
        }
      } catch (error) {
        if (!signal.aborted) this.log.debug('agent-bridge: connector watch_pairings ended', error)
      }
    })()
  }

  private async syncManagedDetails(mesh: Mesh, forceProfile = false): Promise<void> {
    const [statusRaw, authRaw, pairingList, agents] = await Promise.all([
      mesh.unary<Record<string, never>, RawLocalAdminStatus>(LOCAL_ADMIN_SERVICE, 'status', {}, { timeoutMs: RPC_TIMEOUT_MS }),
      mesh.unary<Record<string, never>, RawAuthStatus>(LOCAL_ADMIN_SERVICE, 'auth_status', {}, { timeoutMs: RPC_TIMEOUT_MS }).catch(() => undefined),
      mesh.unary<{ include_terminal: boolean }, { pairings: RawPairing[] }>(
        LOCAL_ADMIN_SERVICE,
        'list_pairings',
        { include_terminal: false },
        { timeoutMs: RPC_TIMEOUT_MS },
      ).catch(() => undefined),
      this.fetchAgentsFromMesh(mesh, false, RPC_TIMEOUT_MS),
    ])
    this.status = toStatusSummary(statusRaw)
    if (authRaw) {
      this.pendingLogin = authRaw.pending_login ? toPendingLogin(authRaw.pending_login) : undefined
    }
    if (pairingList) {
      this.pairings.clear()
      for (const item of pairingList.pairings) {
        if (ACTIVE_PAIRING_STATUSES.has(item.status)) {
          this.pairings.set(item.pairing_id, toPairingSummary(item))
        }
      }
    }
    if (this.status.loggedIn && this.status.user && this.status.serverUrl) {
      if (this.shouldSyncProfile(this.status.serverUrl, this.status.user.id, forceProfile)) {
        const userId = this.status.user.id
        const serverUrl = this.status.serverUrl
        const syncPromise = this.syncProfileWithToken(
          serverUrl,
          userId,
          async () => {
            const res = await mesh.unary<{ min_validity_seconds?: number }, { access_token?: string }>(
              LOCAL_ADMIN_SERVICE,
              'get_access_token',
              { min_validity_seconds: 30 },
              { timeoutMs: PROBE_TIMEOUT_MS },
            ).catch(() => undefined)
            return typeof res?.access_token === 'string' && res.access_token ? res.access_token : undefined
          },
          forceProfile,
        )
        await Promise.race([syncPromise, delay(PROFILE_SYNC_SOFT_WAIT_MS)])
      }
    } else {
      this.clearProfileCache()
    }
    if (agents) {
      this.setAgents(agents)
    }
  }

  private async spawnManaged(generation: number): Promise<void> {
    const launch = await this.updater.resolveLaunch(false)
    this.activeLaunch = launch
    this.activeLaunchAt = Date.now()
    try {
      await this.spawnManagedWithLaunch(generation, launch)
    } catch (error) {
      if (launch.source !== 'cached' || this.closing || generation !== this.generation) {
        throw error
      }
      const reason = error instanceof Error ? error.message : String(error)
      await this.updater.markFailed(launch.sha256, reason)
      const bundled = await this.updater.resolveLaunch(true)
      this.activeLaunch = bundled
      this.activeLaunchAt = Date.now()
      await this.spawnManagedWithLaunch(generation, bundled)
    }
  }

  private async spawnManagedWithLaunch(generation: number, launch: ResolvedConnectorLaunch): Promise<void> {
    if (this.closing || generation !== this.generation) return
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      ...(launch.source === 'cached' ? { DSH_BRIDGE_CONNECTOR_OVERRIDE: launch.overridePath } : {}),
      AA_CONNECTOR_DATA_DIR: this.dataDir,
      DSH_AGENT_BRIDGE_HOME: this.bridgeHome,
    }
    const args = [this.entryPath, 'serve', '--rpc', '--shutdown-on-stdin-close', '--data-dir', this.dataDir]
    this.bootstrapLogs?.record(`starting connector (${launch.source} ${launch.version} ${launch.commit.slice(0, 8)})`)
    const child = spawn(this.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    })
    this.child = child

    let stderrBuf = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrBuf = `${stderrBuf}${chunk}`.slice(-MAX_STDERR_BYTES)
      this.bootstrapLogs?.output(chunk)
    })

    const ready = await new Promise<ConnectorReadyPayload>((resolve, reject) => {
      let stdoutBuf = ''
      let settled = false
      const timer = setTimeout(() => {
        finishError(new Error(`Connector did not become ready within ${this.readyTimeoutMs}ms`))
      }, this.readyTimeoutMs)
      timer.unref()

      const cleanup = () => {
        clearTimeout(timer)
        child.stdout?.off('data', onStdout)
        child.off('error', onError)
        child.off('exit', onExit)
      }
      const finishError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onStdout = (chunk: string) => {
        stdoutBuf += chunk
        for (;;) {
          const nl = stdoutBuf.indexOf('\n')
          if (nl === -1) break
          const line = stdoutBuf.slice(0, nl).trim()
          stdoutBuf = stdoutBuf.slice(nl + 1)
          if (!line) continue
          try {
            const parsed = JSON.parse(line) as Partial<ConnectorReadyPayload>
            if (
              parsed?.v === 1
              && parsed.event === 'ready'
              && typeof parsed.router_url === 'string'
              && parsed.router_url
              && typeof parsed.admin_token === 'string'
              && parsed.admin_token
            ) {
              settled = true
              cleanup()
              resolve(parsed as ConnectorReadyPayload)
              return
            }
          } catch { /* ignore non-JSON stdout line before ready */ }
        }
      }
      const onError = (err: Error) => finishError(err)
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        this.bootstrapLogs?.finish()
        this.bootstrapLogs?.record(`connector exited before ready (${code ?? signal ?? 'unknown'})`)
        void this.bootstrapLogs?.flush().catch(() => undefined)
        const detail = parseStderrMessage(stderrBuf)
        finishError(new Error(detail ?? `Connector exited before ready (${code ?? signal ?? 'unknown'})`))
      }
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', onStdout)
      child.once('error', onError)
      child.once('exit', onExit)
    }).catch(async (error) => {
      if (this.child === child) await this.stopManagedInternal()
      throw error
    })

    if (this.closing || generation !== this.generation) {
      if (this.child === child) await this.stopManagedInternal()
      return
    }
    this.bootstrapLogs?.addSecret(ready.admin_token)
    this.bootstrapLogs?.record(`connector ready (pid ${child.pid ?? 'unknown'})`)
    void this.bootstrapLogs?.flush().catch(() => undefined)

    if (this.desktopHandoffEnabled) {
      const detected = await this.detectCurrentDesktop()
      if (this.closing || generation !== this.generation) {
        if (this.child === child) await this.stopManagedInternal()
        return
      }
      if (detected.status === 'running') {
        if (this.child === child) {
          this.generation++
          await this.stopManagedInternal()
        }
        await this.applyDesktopRunning(detected)
        return
      }
      if (detected.status === 'installed') {
        if (this.child === child) {
          this.generation++
          await this.stopManagedInternal()
        }
        await this.applyDesktopInstalled(detected)
        return
      }
      if (detected.status === 'error') {
        if (this.child === child) {
          this.generation++
          await this.stopManagedInternal()
        }
        await this.applyDesktopErrorAndStop(detected)
        return
      }
    }

    child.once('exit', (code, signal) => {
      this.bootstrapLogs?.finish()
      this.bootstrapLogs?.record(`connector exited (${code ?? signal ?? 'unknown'})`)
      void this.bootstrapLogs?.flush().catch(() => undefined)
      if (this.child !== child) return
      this.child = undefined
      this.watchAbort?.abort()
      this.watchAbort = undefined
      this.loginWatchAbort?.abort()
      this.loginWatchAbort = undefined
      const oldMesh = this.adminMesh
      this.adminMesh = undefined
      void oldMesh?.close().catch(() => undefined)
      if (this.closing || generation !== this.generation) return
      const detail = parseStderrMessage(stderrBuf)
      void this.handleUnexpectedChildExit(generation, detail ?? `Connector exited (${code ?? signal ?? 'unknown'})`)
    })

    const mesh = await Mesh.connect(new Router(ready.router_url), {
      token: ready.admin_token,
      retry: false,
    })
    if (this.closing || generation !== this.generation || this.child !== child) {
      await mesh.close().catch(() => undefined)
      if (this.child === child) await this.stopManagedInternal()
      return
    }
    this.adminMesh = mesh
    try {
      await this.syncManagedDetails(mesh)
    } catch (error) {
      if (this.child === child) await this.stopManagedInternal()
      else await mesh.close().catch(() => undefined)
      throw error
    }
    if (this.closing || generation !== this.generation || this.child !== child) {
      await mesh.close().catch(() => undefined)
      if (this.child === child) await this.stopManagedInternal()
      return
    }
    this.ownership = 'managed'
    this.delegatedKind = undefined
    this.lastError = undefined
    this.setStartupFailure(null)
    this.log.info(`agent-bridge: connector.ready (version ${this.status?.connectorVersion ?? launch.version})`)
    this.emitStateChanged()
    this.startWatchStreams(generation, mesh)
  }

  private async handleUnexpectedChildExit(generation: number, message: string): Promise<void> {
    await this.exclusive(async () => {
      if (this.closing || generation !== this.generation || this.child) return
      if (this.desktopHandoffEnabled) {
        const detected = await this.detectCurrentDesktop()
        if (detected.status === 'running') {
          await this.applyDesktopRunning(detected)
          return
        }
        if (detected.status === 'installed') {
          await this.applyDesktopInstalled(detected)
          return
        }
        if (detected.status === 'error') {
          await this.applyDesktopErrorAndStop(detected)
          return
        }
        this.desktopState = { status: 'absent', canOpen: false }
      }
      if (await this.checkExternalOrLock()) return
      if (this.activeLaunch?.source === 'cached' && Date.now() - this.activeLaunchAt < 10_000 && this.settings.enabled) {
        const failedSha = this.activeLaunch.sha256
        this.activeLaunch = undefined
        await this.updater.markFailed(failedSha, message)
        const nextGen = ++this.generation
        this.ownership = 'starting'
        this.lastError = undefined
        try {
          const bundled = await this.updater.resolveLaunch(true)
          this.activeLaunch = bundled
          this.activeLaunchAt = Date.now()
          await this.spawnManagedWithLaunch(nextGen, bundled)
          return
        } catch (fallbackError) {
          this.ownership = 'error'
          this.lastError = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
          this.setStartupFailure(fallbackError, 'connector.start_failed')
          return
        }
      }
      this.ownership = 'error'
      this.delegatedKind = undefined
      this.status = undefined
      this.pendingLogin = undefined
      this.pairings.clear()
      this.setAgents([])
      this.lastError = message
      this.setStartupFailure(new Error(message), 'connector.exited')
      this.emitStateChanged()
      this.log.warn(`agent-bridge: connector exited unexpectedly: ${message}`)
    })
  }

  private async syncRoleInternal(options: {
    syncDetails: boolean
    allowRecover: boolean
    allowDesktopAutoLaunch?: boolean
    forceProfile?: boolean
  }): Promise<ConnectorManagementState> {
    if (this.closing) return this.snapshot()
    const settings = await this.loadSettings()

    if (this.desktopHandoffEnabled) {
      const detected = await this.detectCurrentDesktop()
      if (this.closing) return this.snapshot()
      if (detected.status === 'running') {
        await this.applyDesktopRunning(detected, {
          ...(options.forceProfile ? { forceProfile: true } : {}),
          waitForProfile: options.syncDetails,
        })
        return this.snapshot()
      }
      if (detected.status === 'installed') {
        await this.applyDesktopInstalled(detected, {
          allowAutoLaunch: Boolean(options.allowDesktopAutoLaunch),
          ...(options.forceProfile ? { forceProfile: true } : {}),
          waitForProfile: options.syncDetails,
        })
        return this.snapshot()
      }
      if (detected.status === 'error') {
        await this.applyDesktopErrorAndStop(detected)
        return this.snapshot()
      }
      this.desktopAutoLaunchAttempted = false
      this.desktopState = { status: 'absent', canOpen: false }
    }

    if (this.ownership === 'managed' && this.adminMesh && this.child) {
      if (options.syncDetails) {
        try {
          await this.syncManagedDetails(this.adminMesh, Boolean(options.forceProfile))
          this.ensureRoleWatch()
          return this.snapshot()
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error)
          await this.stopManagedInternal()
        }
      } else {
        this.ensureRoleWatch()
        return this.snapshot()
      }
    }

    if (await this.checkExternalOrLock({
      syncProfile: true,
      ...(options.forceProfile ? { forceProfile: true } : {}),
      waitForProfile: options.syncDetails,
    })) {
      this.ensureRoleWatch()
      return this.snapshot()
    }

    this.delegatedKind = undefined
    if (settings.enabled && options.allowRecover) {
      const generation = ++this.generation
      this.ownership = 'starting'
      this.lastError = undefined
      try {
        await this.spawnManaged(generation)
      } catch (error) {
        if (generation === this.generation && !this.closing) {
          this.ownership = 'error'
          this.status = undefined
          this.pendingLogin = undefined
          this.pairings.clear()
          this.setAgents([])
          this.lastError = error instanceof Error ? error.message : String(error)
          this.setStartupFailure(error, 'connector.start_failed')
          this.log.warn('agent-bridge: failed to take over embedded connector', error)
        }
      }
      this.ensureRoleWatch()
      this.ensureAutoUpdateWatch()
      return this.snapshot()
    }

    if (this.ownership === 'delegated' || this.ownership === 'conflict' || this.ownership === 'error' || !settings.enabled) {
      this.ownership = 'disabled'
      this.status = undefined
      this.pendingLogin = undefined
      this.pairings.clear()
      this.setAgents([])
      this.lastError = undefined
    }
    this.ensureRoleWatch()
    this.ensureAutoUpdateWatch()
    return this.snapshot()
  }

  async start(): Promise<ConnectorManagementState> {
    if (this.closing) return this.snapshot()
    await this.updater.resolveLaunch().catch(() => undefined)
    if (this.closing) return this.snapshot()
    const snap = await this.exclusive(() => this.syncRoleInternal({
      syncDetails: true,
      allowRecover: true,
      allowDesktopAutoLaunch: true,
    }))
    this.emitStateChanged()
    return snap
  }

  /** Refresh current status; yields to Desktop when running and recovers embedded Connector once it exits. */
  async refresh(options?: { forceProfile?: boolean }): Promise<ConnectorManagementState> {
    const snap = await this.exclusive(() => this.syncRoleInternal({
      syncDetails: true,
      allowRecover: this.autoRecover,
      ...(options?.forceProfile ? { forceProfile: true } : {}),
    }))
    this.emitStateChanged()
    return snap
  }

  async openDesktop(): Promise<{ url: string }> {
    return this.exclusive(async () => {
      const detected = await this.detectDesktopFn().catch((error): DesktopDetection => ({
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      }))
      if (detected.status === 'running') {
        await this.applyDesktopRunning(detected)
        const url = desktopLaunchUrl(detected.scheme)
        await this.launchDesktopFn(detected, url, { silent: false })
        return { url }
      }
      if (detected.status === 'installed') {
        await this.applyDesktopInstalled(detected, { allowAutoLaunch: false })
        const url = desktopLaunchUrl(detected.scheme)
        await this.launchDesktopFn(detected, url, { silent: false })
        await this.settleDesktopRunning(this.openDesktopSettleMs, { waitForExternal: false })
        return { url }
      }
      if (detected.status === 'error') {
        await this.applyDesktopErrorAndStop(detected)
        throw new Error(detected.message)
      }
      if (this.desktopHandoffEnabled) {
        this.desktopState = { status: 'absent', canOpen: false }
      }
      throw new Error(detected.message)
    })
  }

  async setEnabled(enabled: boolean): Promise<ConnectorManagementState> {
    const nextSettings = await this.exclusive(async () => {
      const current = await this.loadSettings()
      return await writeConnectorSettings(this.bridgeHome, { ...current, enabled })
    })
    this.settings = nextSettings

    if (!enabled) {
      return this.exclusive(async () => {
        if (this.desktopHandoffEnabled) {
          const detected = await this.detectCurrentDesktop()
          if (detected.status === 'running') {
            await this.applyDesktopRunning(detected)
            return this.snapshot()
          }
          if (detected.status === 'installed') {
            await this.applyDesktopInstalled(detected, { allowAutoLaunch: false })
            return this.snapshot()
          }
          if (detected.status === 'error') {
            await this.applyDesktopErrorAndStop(detected)
            return this.snapshot()
          }
          this.desktopState = { status: 'absent', canOpen: false }
        }
        if (await this.checkExternalOrLock()) {
          // Never stop an external AA Desktop or CLI Connector.
          this.ensureRoleWatch()
          return this.snapshot()
        }
        this.generation++
        await this.stopManagedInternal()
        this.ownership = 'disabled'
        this.delegatedKind = undefined
        this.status = undefined
        this.pendingLogin = undefined
        this.pairings.clear()
        this.setAgents([])
        this.lastError = undefined
        this.setStartupFailure(null)
        this.log.info('agent-bridge: connector.stopped')
        this.emitStateChanged()
        this.ensureRoleWatch()
        return this.snapshot()
      })
    }

    this.desktopAutoLaunchAttempted = false
    return this.start()
  }

  async setAutoUpdate(enabled: boolean): Promise<ConnectorManagementState> {
    const nextSettings = await this.exclusive(async () => {
      const current = await this.loadSettings()
      return await writeConnectorSettings(this.bridgeHome, { ...current, autoUpdate: enabled })
    })
    this.settings = nextSettings
    this.ensureAutoUpdateWatch()
    return this.snapshot()
  }

  async checkForUpdate(): Promise<ConnectorManagementState> {
    const result = await this.updater.checkAndDownload()
    if (result.status !== 'updated' || this.closing) {
      return this.snapshot()
    }
    this.log.info(`agent-bridge: connector.updated (${result.version})`)
    return this.exclusive(async () => {
      if (this.closing || this.ownership !== 'managed' || !this.settings.enabled || this.pendingLogin) {
        return this.snapshot()
      }
      this.generation++
      const generation = this.generation
      await this.stopManagedInternal()
      this.ownership = 'starting'
      this.lastError = undefined
      try {
        await this.spawnManaged(generation)
      } catch (error) {
        if (generation === this.generation && !this.closing) {
          this.ownership = 'error'
          this.status = undefined
          this.pendingLogin = undefined
          this.pairings.clear()
          this.setAgents([])
          this.lastError = error instanceof Error ? error.message : String(error)
          this.setStartupFailure(error, 'connector.update_failed')
          this.log.warn('agent-bridge: failed to restart connector after update', error)
        }
      }
      return this.snapshot()
    })
  }

  private async requireStandaloneManagedMesh(): Promise<Mesh> {
    if (this.desktopHandoffEnabled) {
      const detected = await this.detectCurrentDesktop()
      if (this.closing) throw new Error('Connector supervisor is closing')
      if (detected.status === 'running') {
        await this.applyDesktopRunning(detected)
      } else if (detected.status === 'installed') {
        await this.applyDesktopInstalled(detected, { allowAutoLaunch: false })
      } else if (detected.status === 'error') {
        await this.applyDesktopErrorAndStop(detected)
        throw new Error(detected.message)
      }
    }
    return this.requireManagedMesh()
  }

  private requireManagedMesh(): Mesh {
    if (this.ownership === 'delegated') {
      throw new Error(
        this.delegatedKind === 'desktop'
          ? 'Connector is managed by Agents Anywhere Desktop'
          : this.delegatedKind === 'external'
            ? 'Connector is managed by another local instance'
            : 'Connector is managed by an external aa-connector process',
      )
    }
    if (this.ownership !== 'managed' || !this.adminMesh || !this.child) {
      throw new Error('Embedded Connector is not running')
    }
    return this.adminMesh
  }

  private startLoginWatch(generation: number, mesh: Mesh): void {
    this.loginWatchAbort?.abort()
    const abort = new AbortController()
    this.loginWatchAbort = abort
    const { signal } = abort
    void (async () => {
      try {
        for await (const state of mesh.serverStream<Record<string, never>, RawLoginState>(
          LOCAL_ADMIN_SERVICE,
          'login_watch',
          {},
          { signal },
        )) {
          if (signal.aborted || generation !== this.generation || this.ownership !== 'managed') return
          if (state.status === 'pending' || state.status === 'slow_down') {
            if (state.auth?.pending_login) {
              this.pendingLogin = toPendingLogin(state.auth.pending_login)
            }
          } else {
            this.pendingLogin = undefined
            await this.exclusive(async () => {
              if (this.adminMesh === mesh && this.ownership === 'managed') {
                await this.syncManagedDetails(mesh).catch(() => undefined)
              }
            })
            return
          }
        }
      } catch (error) {
        if (!signal.aborted) this.log.debug('agent-bridge: connector login_watch ended', error)
      }
    })()
  }

  async loginStart(serverUrl?: string, accessLevel: 'device' | 'full' = 'full'): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      const current = await this.loadSettings()
      const requested = serverUrl !== undefined ? normalizeServerUrl(serverUrl) : ''
      if (serverUrl !== undefined) {
        this.settings = await writeConnectorSettings(this.bridgeHome, { ...current, serverUrl: requested })
      }
      const effectiveUrl = resolveLoginServerUrl({
        requested,
        hasExplicitServerUrl: serverUrl !== undefined,
        savedServerUrl: this.settings.serverUrl,
        statusServerUrl: this.status?.serverUrl,
        defaultServerUrl: this.defaultServerUrl,
      })
      const started = await mesh.unary<{ server_url?: string; access_level?: 'device' | 'full' }, RawPendingLogin>(
        LOCAL_ADMIN_SERVICE,
        'login_start',
        { server_url: effectiveUrl, access_level: accessLevel },
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      this.pendingLogin = toPendingLogin(started)
      this.lastError = undefined
      this.emitStateChanged()
      this.startLoginWatch(this.generation, mesh)
      return this.snapshot()
    })
  }

  async loginPoll(): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      const state = await mesh.unary<Record<string, never>, RawLoginState>(
        LOCAL_ADMIN_SERVICE,
        'login_poll',
        {},
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      if (state.status === 'pending' || state.status === 'slow_down') {
        this.pendingLogin = state.auth?.pending_login ? toPendingLogin(state.auth.pending_login) : this.pendingLogin
      } else {
        this.pendingLogin = undefined
        if (state.status === 'denied') this.lastError = 'Login authorization was denied'
        else if (state.status === 'expired') this.lastError = 'Login code expired; start login again'
      }
      await this.syncManagedDetails(mesh)
      return this.snapshot()
    })
  }

  async loginCancel(): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      this.loginWatchAbort?.abort()
      this.loginWatchAbort = undefined
      await mesh.unary<Record<string, never>, { cancelled: boolean }>(
        LOCAL_ADMIN_SERVICE,
        'login_cancel',
        {},
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      this.pendingLogin = undefined
      await this.syncManagedDetails(mesh)
      this.emitStateChanged()
      return this.snapshot()
    })
  }

  async goOnline(mode?: 'encrypted' | 'normal'): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      const next = await mesh.unary<{ mode?: 'encrypted' | 'normal' }, RawLocalAdminStatus>(
        LOCAL_ADMIN_SERVICE,
        'online',
        mode ? { mode } : {},
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      this.status = toStatusSummary(next)
      this.lastError = undefined
      this.emitStateChanged()
      return this.snapshot()
    })
  }

  async goOffline(): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      const next = await mesh.unary<Record<string, never>, RawLocalAdminStatus>(
        LOCAL_ADMIN_SERVICE,
        'offline',
        {},
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      this.status = toStatusSummary(next)
      this.emitStateChanged()
      return this.snapshot()
    })
  }

  async logout(unbind?: boolean): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      this.loginWatchAbort?.abort()
      this.loginWatchAbort = undefined
      await mesh.unary<{ unbind?: boolean }, { logged_out: boolean; unbound: boolean }>(
        LOCAL_ADMIN_SERVICE,
        'logout',
        { unbind: Boolean(unbind) },
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      this.pendingLogin = undefined
      this.pairings.clear()
      this.clearProfileCache()
      this.lastError = undefined
      await this.syncManagedDetails(mesh)
      this.emitStateChanged()
      return this.snapshot()
    })
  }

  async resolvePairing(
    pairingId: string,
    decision: 'allow' | 'approve' | 'reject',
    sasCode?: string,
  ): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      await mesh.unary<{ pairing_id: string; decision: 'allow' | 'approve' | 'reject'; sas_code?: string }, unknown>(
        LOCAL_ADMIN_SERVICE,
        'resolve_pairing',
        { pairing_id: pairingId, decision, ...(sasCode ? { sas_code: sasCode } : {}) },
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      await this.syncManagedDetails(mesh)
      this.emitStateChanged()
      return this.snapshot()
    })
  }

  private async resolveMobileLoginAuth(): Promise<{ serverUrl: string; accessToken: string }> {
    const fromMesh = async (mesh: Mesh, fallbackServerUrl?: string | null): Promise<{ serverUrl: string; accessToken: string }> => {
      const [statusRaw, tokenRes] = await Promise.all([
        fallbackServerUrl ? Promise.resolve(undefined) : mesh.unary<Record<string, never>, RawLocalAdminStatus>(
          LOCAL_ADMIN_SERVICE,
          'status',
          {},
          { timeoutMs: RPC_TIMEOUT_MS },
        ),
        mesh.unary<{ min_validity_seconds?: number }, { access_token?: string }>(
          LOCAL_ADMIN_SERVICE,
          'get_access_token',
          { min_validity_seconds: 60 },
          { timeoutMs: RPC_TIMEOUT_MS },
        ),
      ])
      const serverUrl = normalizeControlBaseUrl(fallbackServerUrl || statusRaw?.server_url || this.status?.serverUrl || this.defaultServerUrl)
      if (!serverUrl) throw new MobileLoginError('missing_server_url', 400, '未配置远程服务地址。')
      if (typeof tokenRes?.access_token !== 'string' || !tokenRes.access_token) {
        throw new MobileLoginError('not_logged_in', 401, '请先登录 Agents Anywhere 账号。')
      }
      return { serverUrl, accessToken: tokenRes.access_token }
    }

    return this.withActiveConnector(fromMesh)
  }

  /** Share the plugin's existing Connector selection. A delegated process remains externally owned. */
  private async withActiveConnector<T>(fromMesh: (mesh: Mesh, serverUrl?: string | null) => Promise<T>): Promise<T> {
    if (this.ownership === 'managed' && this.adminMesh && this.child) {
      return await fromMesh(this.adminMesh, this.status?.serverUrl)
    }
    if (this.ownership === 'delegated' && this.desktopState?.status !== 'installed') {
      const discovery = await readDiscovery(this.dataDir)
      if (discovery) {
        let mesh: Mesh | undefined
        try {
          mesh = await Mesh.connect(new Router(discovery.router_url), {
            token: discovery.admin_token,
            retry: false,
          })
          return await fromMesh(mesh, this.status?.serverUrl)
        } finally {
          await mesh?.close().catch(() => undefined)
        }
      }
    }
    throw new MobileLoginError('connector_unavailable', 400, 'Connector 未运行或尚未登录。')
  }

  /** AA's short-lived business tunnel, scoped by Connector. Never expose the administrative connection. */
  async workbenchTunnel() {
    return this.withActiveConnector(async mesh => {
      const tunnel = await mesh.unary<object, {
        router_url: string; http_url: string | null; credential: string; device_id: string; expires_at: string
      }>(LOCAL_ADMIN_SERVICE, 'open_local_tunnel', {
        ttl_seconds: 900, principal: 'dsh-agent-bridge-workbench',
      }, { timeoutMs: RPC_TIMEOUT_MS })
      return {
        routerUrl: tunnel.router_url, httpUrl: tunnel.http_url, credential: tunnel.credential,
        deviceId: tunnel.device_id, expiresAt: tunnel.expires_at,
      }
    })
  }

  async workbenchAccess() {
    return this.withActiveConnector(async mesh => {
      const { access_token, access_level, expires_at, server_url, user_id } = await mesh.unary<object, {
        access_token: string; access_level: string; expires_at: string | null; server_url: string; user_id: string
      }>(LOCAL_ADMIN_SERVICE, 'get_access_token', { min_validity_seconds: 60 }, { timeoutMs: RPC_TIMEOUT_MS })
      if (!this.status?.loggedIn || user_id !== this.status.user?.id || server_url !== this.status.serverUrl) {
        throw new Error('Connector account changed')
      }
      return { access_token, access_level, expires_at, server_url, user_id }
    })
  }

  async workbenchAuthStatus() {
    return this.withActiveConnector(mesh => mesh.unary(LOCAL_ADMIN_SERVICE, 'auth_status', {}, { timeoutMs: RPC_TIMEOUT_MS }))
  }

  async createMobileLoginQr(): Promise<ConnectorMobileLoginSnapshot> {
    const { serverUrl, accessToken } = await this.resolveMobileLoginAuth()
    const response = await fetch(`${serverUrl}/auth/mobile-login/qr`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(8_000),
    })
    const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (!response.ok) {
      throw parseMobileLoginError(response.status, body, `生成手机连接二维码失败（HTTP ${response.status}）`)
    }
    const loginToken = typeof body?.['login_token'] === 'string' ? body['login_token'] : ''
    const userId = typeof body?.['user_id'] === 'string' ? body['user_id'] : ''
    const displayName = typeof body?.['display_name'] === 'string' ? body['display_name'].trim() : ''
    const userEmail = typeof body?.['user_email'] === 'string' ? body['user_email'].trim() : ''
    const expiresAt = typeof body?.['expires_at'] === 'string' ? body['expires_at'] : ''
    if (!loginToken || !userId || !expiresAt) {
      throw new MobileLoginError('invalid_response', 502, '服务端返回的手机登录二维码数据不完整。')
    }
    const labelParts = [displayName, userEmail].filter(Boolean)
    return {
      loginToken,
      serverUrl,
      userId,
      userLabel: labelParts.join(' · ') || userId,
      status: 'pending_scan',
      expiresAt,
    }
  }

  async getMobileLoginStatus(loginToken: string): Promise<ConnectorMobileLoginSnapshot> {
    const trimmed = loginToken.trim()
    if (!trimmed) throw new MobileLoginError('invalid_token', 400, '缺少登录凭证。')
    const { serverUrl, accessToken } = await this.resolveMobileLoginAuth()
    const response = await fetch(`${serverUrl}/auth/mobile-login/status`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ login_token: trimmed }),
      signal: AbortSignal.timeout(8_000),
    })
    const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (response.status === 410 || response.status === 404) {
      return {
        loginToken: trimmed,
        serverUrl,
        userId: this.status?.user?.id ?? '',
        userLabel: this.status?.user?.name || this.status?.user?.email || '',
        status: 'expired',
        expiresAt: new Date(0).toISOString(),
      }
    }
    if (!response.ok) {
      throw parseMobileLoginError(response.status, body, `读取手机连接状态失败（HTTP ${response.status}）`)
    }
    const userId = typeof body?.['user_id'] === 'string' ? body['user_id'] : (this.status?.user?.id ?? '')
    const expiresAt = typeof body?.['expires_at'] === 'string' ? body['expires_at'] : new Date(0).toISOString()
    const deviceName = typeof body?.['device_name'] === 'string' ? body['device_name'] : null
    const clientPlatform = typeof body?.['client_platform'] === 'string' ? body['client_platform'] : null
    return {
      loginToken: trimmed,
      serverUrl,
      userId,
      userLabel: this.status?.user?.name || this.status?.user?.email || userId,
      status: parseMobileLoginStatusValue(body?.['status']),
      deviceName,
      clientPlatform,
      expiresAt,
    }
  }

  async confirmMobileLogin(loginToken: string, approved: boolean): Promise<ConnectorMobileLoginSnapshot> {
    const trimmed = loginToken.trim()
    if (!trimmed) throw new MobileLoginError('invalid_token', 400, '缺少登录凭证。')
    const { serverUrl, accessToken } = await this.resolveMobileLoginAuth()
    const response = await fetch(`${serverUrl}/auth/mobile-login/confirm`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ login_token: trimmed, approved }),
      signal: AbortSignal.timeout(8_000),
    })
    const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (response.status === 410) {
      return {
        loginToken: trimmed,
        serverUrl,
        userId: this.status?.user?.id ?? '',
        userLabel: this.status?.user?.name || this.status?.user?.email || '',
        status: 'expired',
        expiresAt: new Date(0).toISOString(),
      }
    }
    if (!response.ok) {
      throw parseMobileLoginError(response.status, body, `确认手机登录失败（HTTP ${response.status}）`)
    }
    const userId = typeof body?.['user_id'] === 'string' ? body['user_id'] : (this.status?.user?.id ?? '')
    const expiresAt = typeof body?.['expires_at'] === 'string' ? body['expires_at'] : new Date(0).toISOString()
    const deviceName = typeof body?.['device_name'] === 'string' ? body['device_name'] : null
    const clientPlatform = typeof body?.['client_platform'] === 'string' ? body['client_platform'] : null
    return {
      loginToken: trimmed,
      serverUrl,
      userId,
      userLabel: this.status?.user?.name || this.status?.user?.email || userId,
      status: parseMobileLoginStatusValue(body?.['status']),
      deviceName,
      clientPlatform,
      expiresAt,
    }
  }

  async refreshAgents(): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      if (this.ownership === 'managed' && this.adminMesh && this.child) {
        const agents = await this.fetchAgentsFromMesh(this.adminMesh, true, RPC_TIMEOUT_MS)
        if (agents) this.setAgents(agents)
        return this.snapshot()
      }
      if (this.ownership === 'delegated' && this.desktopState?.status !== 'installed') {
        const discovery = await readDiscovery(this.dataDir)
        if (discovery) {
          let mesh: Mesh | undefined
          try {
            mesh = await Mesh.connect(new Router(discovery.router_url), {
              token: discovery.admin_token,
              retry: false,
            })
            const agents = await this.fetchAgentsFromMesh(mesh, true, RPC_TIMEOUT_MS)
            if (agents) this.setAgents(agents)
          } finally {
            await mesh?.close().catch(() => undefined)
          }
        }
        return this.snapshot()
      }
      throw new Error('Connector is not running')
    })
  }

  async setAgentEnabled(agentId: string, enabled: boolean): Promise<ConnectorManagementState> {
    return this.exclusive(async () => {
      const mesh = await this.requireStandaloneManagedMesh()
      const tunnel = await mesh.unary<{ scopes: string[]; ttl_seconds: number; principal: string }, { device_id: string }>(
        LOCAL_ADMIN_SERVICE,
        'open_local_tunnel',
        { scopes: [AGENTS_SERVICE], ttl_seconds: 300, principal: 'dsh-agent-bridge-panel' },
        { timeoutMs: RPC_TIMEOUT_MS },
      )
      await mesh.unary<{ agent_id: string }, unknown>(
        AGENTS_SERVICE,
        enabled ? 'enable' : 'disable',
        { agent_id: agentId },
        { instance: tunnel.device_id, timeoutMs: RPC_TIMEOUT_MS },
      )
      const agents = await this.fetchAgentsFromMesh(mesh, false, RPC_TIMEOUT_MS)
      if (agents) this.setAgents(agents)
      return this.snapshot()
    })
  }

  snapshot(): ConnectorManagementState {
    let userSnapshot: ConnectorStatusSummary['user'] = null
    if (this.status?.user) {
      const base = this.status.user
      const cached = this.status.loggedIn && this.status.serverUrl
        && this.profileCache?.key === this.profileKey(this.status.serverUrl, base.id)
        ? this.profileCache.profile
        : undefined
      const name = cached?.name ?? base.name
      const email = cached?.email ?? base.email
      const avatar = cached && 'avatar' in cached ? (cached.avatar ?? undefined) : base.avatar
      userSnapshot = {
        id: base.id,
        ...(email ? { email } : {}),
        ...(name ? { name } : {}),
        ...(avatar ? { avatar } : {}),
      }
    }
    return {
      ownership: this.ownership,
      ...(this.delegatedKind ? { delegatedKind: this.delegatedKind } : {}),
      ...(this.desktopState ? { desktop: { ...this.desktopState } } : {}),
      dataDir: this.dataDir,
      defaultServerUrl: this.defaultServerUrl,
      settings: { ...this.settings },
      ...(this.status ? { status: { ...this.status, user: userSnapshot } } : {}),
      ...(this.pendingLogin ? { pendingLogin: { ...this.pendingLogin } } : {}),
      pairings: [...this.pairings.values()].map(item => ({ ...item })),
      ...(this.agents.length > 0 ? { agents: this.agents.map(item => ({ ...item })) } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      update: this.updater.snapshot(this.settings.autoUpdate !== false),
    }
  }

  async close(): Promise<void> {
    this.closing = true
    this.clearRoleWatch()
    this.clearAutoUpdateWatch()
    this.generation++
    this.watchAbort?.abort()
    this.watchAbort = undefined
    this.loginWatchAbort?.abort()
    this.loginWatchAbort = undefined
    await this.stopManagedInternal(1_500)
  }
}
