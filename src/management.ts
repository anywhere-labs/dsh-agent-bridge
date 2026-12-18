/** Panel routes use DSH's authenticated connection; no additional HTTP listener. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AcpBridge } from './bridge.js'
import { readConnectorSettings } from './connector-settings.js'
import { MobileLoginError, type ConnectorSupervisor } from './connector-supervisor.js'
import { applications, defaultApplication, detectApplications, removeApplication } from './applications.js'
import { desktopLaunch } from './autostart.js'
import { bundledCli, exists, listProfiles, checkProfile } from './cli-launch.js'
import { processAlive, readRecords } from './endpoint.js'
import {
  CONNECTOR_LOGS_PATH, CONNECTIONS_PATH, DEFAULT_ORCHES_SETTINGS, DEFAULT_PLACEMENT_SETTINGS, DEFAULT_ROUTER_SETTINGS,
  DEFAULT_STARTUP, DEFAULT_STREAM_SETTINGS, MANAGEMENT_PATH, MOBILE_LOGIN_PATH, OPEN_LOGS_DIR_PATH, PLACEMENT_PATH,
  RUNTIME_LOGS_PATH, STARTUP_DIAGNOSTICS_PATH,
  type ApplicationDetectionSummary, type ConnectionState, type ConnectorLogQuery, type LogDirectoryTarget,
  type ManagementState, type OpenLogsDirResult, type OrchesManagementState, type OrchesSessionBindingSummary,
  type RuntimeLogPage, type StartupFailureDiagnostic,
} from './management-contract.js'
import { readConnectorLogs } from './logs/connector-logs.js'
import { parseRuntimeLogQueryParams, type RuntimeLogStore } from './logs/runtime-logs.js'
import { openFolder } from './open-folder.js'
import { parseOrchesAgentModelPolicy, readOrchesSettings, writeOrchesSettings } from './orches-settings.js'
import { launcherPath, logsDirectory } from './paths.js'
import { readPlacementSettings, writePlacementSettings } from './placement-settings.js'
import type { ConnectorProxyController } from './proxy/index.js'
import { ConnectorProxyStore } from './proxy/store.js'
import { readRouterSettings, writeRouterSettings } from './router-settings.js'
import { parseStartup, readStartup, writeStartup } from './startup-settings.js'
import { readStreamSettings, writeStreamSettings } from './stream-settings.js'

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export async function enrichOrchesBindings(
  bindings: readonly OrchesSessionBindingSummary[],
  ctx?: Context,
): Promise<OrchesSessionBindingSummary[]> {
  const sorted = [...bindings].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
  if (sorted.length === 0 || !ctx) return sorted
  const controller = ctx.get('sessionController')
  if (!controller) return sorted
  const listed = await Promise.resolve()
    .then(() => controller.list({}, AbortSignal.timeout(1_500)))
    .catch(() => undefined)
  if (!listed?.items?.length) return sorted

  const summaryById = new Map<string, SessionSummary>()
  const childCatalogById = new Map<string, {
    label?: string
    name?: string
    parentSessionId: string
    parentTitle?: string
  }>()

  for (const item of listed.items) {
    summaryById.set(item.sessionId, item)
    const values = item.projections?.values as Record<string, unknown> | undefined
    const itemTitle = trimNonEmpty(values?.title)
    const catalog = values?.subagentCatalog
    if (!Array.isArray(catalog)) continue
    for (const entry of catalog) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      if (typeof record.id !== 'string' || !record.id) continue
      const label = trimNonEmpty(record.label)
      const name = trimNonEmpty(record.name)
      childCatalogById.set(record.id, {
        ...(label ? { label } : {}),
        ...(name ? { name } : {}),
        parentSessionId: item.sessionId,
        ...(itemTitle ? { parentTitle: itemTitle } : {}),
      })
    }
  }

  return sorted.map((binding) => {
    const childMeta = childCatalogById.get(binding.dshSessionId)
    const selfSummary = summaryById.get(binding.dshSessionId)
    const selfValues = selfSummary?.projections?.values as Record<string, unknown> | undefined
    const selfSubagent = selfValues?.subagent
    const selfSubagentLabel = selfSubagent && typeof selfSubagent === 'object'
      ? trimNonEmpty((selfSubagent as Record<string, unknown>).label)
      : undefined
    const selfTitle = trimNonEmpty(selfValues?.title)
    const parentSessionId = childMeta?.parentSessionId ?? selfSummary?.parentSessionId
    const parentValues = parentSessionId
      ? (summaryById.get(parentSessionId)?.projections?.values as Record<string, unknown> | undefined)
      : undefined
    const parentTitleFromSummary = trimNonEmpty(parentValues?.title)

    const resolvedTitle = childMeta?.label ?? selfSubagentLabel ?? selfTitle ?? trimNonEmpty(binding.title)
    const resolvedName = childMeta?.name ?? trimNonEmpty(binding.name)
    const rawParentTitle = childMeta?.parentTitle ?? parentTitleFromSummary
    const resolvedParentTitle = rawParentTitle && rawParentTitle !== resolvedTitle ? rawParentTitle : undefined
    const {
      title: _oldTitle,
      name: _oldName,
      parentTitle: _oldParentTitle,
      parentSessionId: _oldParentId,
      ...base
    } = binding

    return {
      ...base,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(resolvedName ? { name: resolvedName } : {}),
      ...(resolvedParentTitle ? { parentTitle: resolvedParentTitle } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
    }
  })
}

async function buildOrchesState(home: string, proxy?: ConnectorProxyController, ctx?: Context): Promise<OrchesManagementState> {
  const settings = await readOrchesSettings(home).catch(() => ({ ...DEFAULT_ORCHES_SETTINGS }))
  const agentPolicies = proxy ? proxy.getAgentPolicies() : settings.agentPolicies
  const agentCatalogs = proxy?.cachedAgentCatalogs()
  if (proxy) {
    const rawBindings = await proxy.listBindings().catch(() => [])
    const bindings = await enrichOrchesBindings(rawBindings, ctx)
    const err = proxy.lastError()
    return {
      enabled: proxy.isEnabled(),
      active: proxy.isActive(),
      providerId: 'connector',
      tools: proxy.registeredTools(),
      bindings,
      ...(agentPolicies && Object.keys(agentPolicies).length > 0 ? { agentPolicies } : {}),
      ...(agentCatalogs && Object.keys(agentCatalogs).length > 0 ? { agentCatalogs } : {}),
      ...(err ? { lastError: err } : {}),
    }
  }
  const rawBindings = await new ConnectorProxyStore(home).list().catch(() => [])
  const bindings = await enrichOrchesBindings(rawBindings, ctx)
  return {
    enabled: settings.enabled,
    active: false,
    providerId: 'connector',
    tools: [],
    bindings,
    ...(agentPolicies && Object.keys(agentPolicies).length > 0 ? { agentPolicies } : {}),
  }
}

export async function managementState(
  bridge: AcpBridge,
  home: string,
  connector?: ConnectorSupervisor,
  applicationDetection?: ApplicationDetectionSummary,
  options?: { refreshConnector?: boolean; proxy?: ConnectorProxyController; ctx?: Context },
): Promise<ManagementState> {
  const info = bridge.info()
  const desktop = desktopLaunch(process.execPath, process.platform, Boolean(process.versions.electron))
  const cli = bundledCli(process.execPath, process.platform)
  const launcher = launcherPath(home)
  const checks = await Promise.all([
    ['Launcher', launcher], ['Plugin', fileURLToPath(new URL('./stdio.js', import.meta.url))], ['Runtime', process.execPath],
  ].map(async ([label, path]) => ({ label: label!, ok: await exists(path!), detail: path! })))
  let settings
  try { settings = await readStartup(home) }
  catch (error) {
    settings = { ...DEFAULT_STARTUP, enabled: false }
    checks.push({ label: 'Startup settings', ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  let routerSettings
  try { routerSettings = await readRouterSettings(home) }
  catch (error) {
    routerSettings = { ...DEFAULT_ROUTER_SETTINGS }
    checks.push({ label: 'Router settings', ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  let streamSettings
  try { streamSettings = await readStreamSettings(home) }
  catch (error) {
    streamSettings = { ...DEFAULT_STREAM_SETTINGS }
    checks.push({ label: 'Stream settings', ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  try { await readConnectorSettings(home) }
  catch (error) {
    checks.push({ label: 'Connector settings', ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  const connectorState = connector
    ? (options?.refreshConnector === false
      ? connector.snapshot()
      : await connector.refresh().catch(() => connector.snapshot()))
    : undefined
  let lastStart: ManagementState['lastStart']
  try {
    const value = JSON.parse(await readFile(join(home, 'last-start.json'), 'utf8')) as Record<string, unknown>
    if (typeof value.at === 'string' && typeof value.ok === 'boolean' && typeof value.message === 'string') lastStart = { at: value.at, ok: value.ok, message: value.message }
  } catch { /* A new installation has no attempt yet. */ }
  const apps = await applications(home)
  const selectedApp = defaultApplication(apps, settings.defaultApp)
  const live = bridge.connectionState()
  const aapEndpoint = bridge.aapEndpointInfo()
  const orches = await buildOrchesState(home, options?.proxy, options?.ctx)
  return { applications: apps, ...(selectedApp ? { defaultApp: selectedApp.id } : {}),
    ...(bridge.currentApplicationId ? { currentApp: bridge.currentApplicationId } : {}),
    ...(applicationDetection ? { applicationDetection } : {}),
    live, ready: live.ready, connections: live.connections, sessions: live.sessions, bridgeVersion: info.bridgeVersion,
    ...(info.runtimeVersion ? { runtimeVersion: info.runtimeVersion } : {}), profile: bridge.profileName, host: desktop?.name ?? 'DSH CLI', platform: process.platform, launcher,
    settings, routerSettings, ...(bridge.routerPortOverridden ? { routerPortOverridden: true } : {}), streamSettings, desktopAvailable: Boolean(desktop),
    cliAvailable: Boolean(process.versions.electron && cli && await exists(cli)), profiles: await listProfiles(resolveDshHome()), checks,
    ...(lastStart ? { lastStart } : {}),
    ...(connectorState ? { connector: connectorState } : {}),
    orches,
    ...(aapEndpoint ? {
      aap: {
        protocolVersion: aapEndpoint.protocolVersion,
        services: aapEndpoint.services,
        instanceId: aapEndpoint.instanceId,
        routerUrl: aapEndpoint.routerUrl,
        httpUrl: aapEndpoint.httpUrl,
        stdioCommand: `${launcher} --protocol aap`,
        ...(aapEndpoint.requestedPort !== undefined ? { requestedPort: aapEndpoint.requestedPort } : {}),
        ...(aapEndpoint.portFallbackReason ? { portFallbackReason: aapEndpoint.portFallbackReason } : {}),
      },
    } : {}),
  }
}
export interface ManagementLogsProvider {
  runtimeLogs: RuntimeLogStore
  bootstrapLogsDir: string
  startupDiagnostics: () => StartupFailureDiagnostic[]
  openFolder?: (path: string) => Promise<void>
}

export function resolveLogsDirectoryTarget(
  rawTarget: unknown,
  home: string,
  logs?: Pick<ManagementLogsProvider, 'runtimeLogs' | 'bootstrapLogsDir'>,
): string {
  const target: unknown = rawTarget === undefined ? 'bridge' : rawTarget
  if (target !== 'bridge' && target !== 'connector' && target !== 'bootstrap') {
    throw new Error('日志目录参数无效。')
  }
  const kind: LogDirectoryTarget = target
  if (kind === 'connector') {
    const dir = logs?.runtimeLogs.connectorLogsDir
    if (!dir) throw new Error('Connector 日志目录不可用。')
    return dir
  }
  if (kind === 'bootstrap') {
    return logs?.bootstrapLogsDir ?? logsDirectory(home)
  }
  return logs?.runtimeLogs.logsDir ?? logsDirectory(home)
}

function parseConnectorLogQueryParams(searchParams: URLSearchParams): ConnectorLogQuery {
  for (const key of searchParams.keys()) {
    if (key !== 'before' && key !== 'after') {
      throw new Error('Connector 日志分页参数无效。')
    }
  }
  const parseCursor = (raw: string | null): number | undefined => {
    if (raw === null || raw === '') return undefined
    if (!/^\d+$/u.test(raw)) throw new Error('Connector 日志分页参数无效。')
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Connector 日志分页参数无效。')
    return parsed
  }
  const before = parseCursor(searchParams.get('before'))
  const after = parseCursor(searchParams.get('after'))
  if (before !== undefined && after !== undefined) {
    throw new Error('Connector 日志分页参数无效。')
  }
  return {
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
  }
}

export function installManagement(
  ctx: Context,
  bridge: AcpBridge,
  home: string,
  started: Promise<void>,
  connector?: ConnectorSupervisor,
  logs?: ManagementLogsProvider,
  proxy?: ConnectorProxyController,
): void {
  let saves: Promise<unknown> = Promise.resolve()
  ctx.inject(['connection'], inner => {
    const streams = new Set<() => void>()
    inner.effect(() => () => { for (const close of streams) close() }, 'ACP status streams')
    const buildConnectionState = (): ConnectionState => ({
      ...bridge.connectionState(),
      ...(connector ? { connector: connector.liveSummary() } : {}),
    })
    inner.connection.fetch.register({ path: CONNECTIONS_PATH, methods: ['GET'], requestBody: 'buffered',
      fetch: async request => {
        const headers = { 'cache-control': 'no-store' }
        if (new URL(request.url).searchParams.get('watch') !== '1') return Response.json(buildConnectionState(), { headers })
        const encoder = new TextEncoder()
        let stop: (closeBody?: boolean) => void = () => {}
        let flush = () => {}
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false
            let dirty = true
            const send = () => {
              if (closed || (controller.desiredSize ?? 0) <= 0) return
              controller.enqueue(encoder.encode(dirty ? `${JSON.stringify(buildConnectionState())}\n` : '\n'))
              dirty = false
            }
            flush = () => { if (dirty) send() }
            const off = bridge.onConnectionsChanged(() => { dirty = true; send() })
            const offConnector = connector?.onStateChanged(() => { dirty = true; send() })
            // Keep the transport alive without polling the connection registry or buffering stale snapshots.
            const heartbeat = setInterval(send, 20_000)
            heartbeat.unref()
            const abort = () => { stop() }
            stop = (closeBody = true) => {
              if (closed) return
              closed = true
              clearInterval(heartbeat); off(); offConnector?.()
              request.signal.removeEventListener('abort', abort)
              streams.delete(stop)
              if (closeBody) controller.close()
            }
            streams.add(stop)
            request.signal.addEventListener('abort', abort, { once: true })
            if (request.signal.aborted) stop(); else send()
          },
          pull() { flush() },
          cancel() { stop(false) },
        })
        return new Response(body, { headers: { ...headers, 'content-type': 'application/x-ndjson' } })
      },
    })
    inner.connection.fetch.register({ path: MOBILE_LOGIN_PATH, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          await started
          if (!connector) {
            return Response.json({ error: 'Connector supervisor is not available', code: 'connector_unavailable' }, { status: 400, headers })
          }
          const body = await request.json() as {
            action?: unknown
            loginToken?: unknown
            approved?: unknown
          }
          if (body.action === 'create') {
            return Response.json(await connector.createMobileLoginQr(), { headers })
          }
          if (body.action === 'status') {
            if (typeof body.loginToken !== 'string' || !body.loginToken.trim()) {
              return Response.json({ error: 'Invalid login token', code: 'invalid_token' }, { status: 400, headers })
            }
            return Response.json(await connector.getMobileLoginStatus(body.loginToken), { headers })
          }
          if (body.action === 'confirm') {
            if (typeof body.loginToken !== 'string' || !body.loginToken.trim()) {
              return Response.json({ error: 'Invalid login token', code: 'invalid_token' }, { status: 400, headers })
            }
            if (typeof body.approved !== 'boolean') {
              return Response.json({ error: 'Invalid approval flag', code: 'invalid_approved' }, { status: 400, headers })
            }
            return Response.json(await connector.confirmMobileLogin(body.loginToken, body.approved), { headers })
          }
          return Response.json({ error: 'Unknown mobile login action', code: 'invalid_action' }, { status: 400, headers })
        } catch (error) {
          if (error instanceof MobileLoginError) {
            return Response.json({ error: error.message, code: error.code }, { status: error.status, headers })
          }
          return Response.json({
            error: error instanceof Error ? error.message : '手机连接操作失败。',
            code: 'mobile_login_error',
          }, { status: 500, headers })
        }
      },
    })
    inner.connection.fetch.register({ path: PLACEMENT_PATH, methods: ['GET', 'POST'], requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          if (request.method !== 'POST') {
            return Response.json(await readPlacementSettings(home).catch(() => ({ ...DEFAULT_PLACEMENT_SETTINGS })), { headers })
          }
          const body: unknown = JSON.parse((await request.text()) || '{}')
          const operation = saves.then(() => writePlacementSettings(home, body))
          saves = operation.catch(() => {})
          return Response.json(await operation, { headers })
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : 'Placement settings failed' }, { status: 400, headers })
        }
      },
    })
    inner.connection.fetch.register({ path: RUNTIME_LOGS_PATH, methods: ['GET'], requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          const query = parseRuntimeLogQueryParams(new URL(request.url).searchParams)
          if (!logs) {
            const empty: RuntimeLogPage = {
              available: false,
              items: [],
              firstSeq: null,
              lastSeq: null,
              total: 0,
              hasMoreBefore: false,
              hasMoreAfter: false,
              logsPath: logsDirectory(home),
              updatedAt: new Date().toISOString(),
            }
            return Response.json(empty, { headers })
          }
          return Response.json(await logs.runtimeLogs.read(query), { headers })
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : '运行日志查询失败' }, { status: 400, headers })
        }
      },
    })
    inner.connection.fetch.register({ path: CONNECTOR_LOGS_PATH, methods: ['GET'], requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          const query = parseConnectorLogQueryParams(new URL(request.url).searchParams)
          return Response.json(await readConnectorLogs(logs?.bootstrapLogsDir ?? logsDirectory(home), query), { headers })
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : 'Connector 日志读取失败' }, { status: 400, headers })
        }
      },
    })
    inner.connection.fetch.register({ path: STARTUP_DIAGNOSTICS_PATH, methods: ['GET'], requestBody: 'buffered',
      fetch: async () => {
        const headers = { 'cache-control': 'no-store' }
        return Response.json(logs ? logs.startupDiagnostics() : [], { headers })
      },
    })
    inner.connection.fetch.register({ path: OPEN_LOGS_DIR_PATH, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' }
        let targetPath: string
        try {
          const parsed: unknown = JSON.parse((await request.text()) || '{}')
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('日志目录请求格式无效。')
          }
          targetPath = resolveLogsDirectoryTarget((parsed as { target?: unknown }).target, home, logs)
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : '日志目录参数无效。' }, { status: 400, headers })
        }
        try {
          await (logs?.openFolder ?? openFolder)(targetPath)
          return Response.json({ opened: true, path: targetPath } satisfies OpenLogsDirResult, { headers })
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : '无法打开日志目录。' }, { status: 500, headers })
        }
      },
    })
    inner.connection.fetch.register({ path: MANAGEMENT_PATH, methods: ['GET', 'POST'], requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          // The first diagnostics request can arrive while the launcher is still being written.
          await started
          let applicationDetection: ApplicationDetectionSummary | undefined
          let refreshConnector = true
          if (request.method === 'POST') {
            const body = await request.json() as {
              action?: unknown
              settings?: unknown
              routerSettings?: unknown
              streamSettings?: unknown
              applicationId?: unknown
              enabled?: unknown
              serverUrl?: unknown
              mode?: unknown
              unbind?: unknown
              pairingId?: unknown
              decision?: unknown
              sasCode?: unknown
              agentId?: unknown
              dshSessionId?: unknown
              policy?: unknown
              refresh?: unknown
            }
            const requireConnector = () => {
              if (!connector) throw new Error('Connector supervisor is not available')
              return connector
            }
            const operation = saves.then(async () => {
              if (body.action === 'repair') {
                refreshConnector = false
                await bridge.repairLauncher()
              } else if (body.action === 'detectApplications') {
                refreshConnector = false
                await bridge.ensureApplicationRegistered()
                const liveRecords = (await readRecords(home)).map(s => s.record).filter(r => processAlive(r.pid))
                const detected = await detectApplications(home, {
                  currentAppId: bridge.currentApplicationId,
                  platform: process.platform,
                  liveRecords,
                })
                applicationDetection = detected.detection
              } else if (body.action === 'removeApplication') {
                refreshConnector = false
                if (typeof body.applicationId !== 'string' || !/^[a-f0-9]{24}$/u.test(body.applicationId)) {
                  throw new Error('Invalid application ID')
                }
                if (bridge.currentApplicationId && body.applicationId === bridge.currentApplicationId) {
                  throw new Error('Cannot remove the currently running application')
                }
                await removeApplication(home, body.applicationId)
              } else if (body.action === 'saveRouter') {
                refreshConnector = false
                await writeRouterSettings(home, body.routerSettings)
              } else if (body.action === 'saveStream') {
                refreshConnector = false
                const saved = await writeStreamSettings(home, body.streamSettings)
                bridge.aap.setStreamOptimizationEnabled(saved.optimizeLargeOutput)
              } else if (body.action === 'connectorToggle') {
                if (typeof body.enabled !== 'boolean') throw new Error('Invalid connector enabled flag')
                await requireConnector().setEnabled(body.enabled)
              } else if (body.action === 'connectorAutoUpdate') {
                refreshConnector = false
                if (typeof body.enabled !== 'boolean') throw new Error('Invalid connector autoUpdate flag')
                await requireConnector().setAutoUpdate(body.enabled)
              } else if (body.action === 'connectorCheckUpdate') {
                await requireConnector().checkForUpdate()
              } else if (body.action === 'connectorStart') {
                await requireConnector().start()
              } else if (body.action === 'connectorOpenDesktop') {
                await requireConnector().openDesktop()
              } else if (body.action === 'connectorRefresh') {
                refreshConnector = false
                await requireConnector().refresh({ forceProfile: true })
              } else if (body.action === 'connectorLoginStart') {
                if (body.serverUrl !== undefined && typeof body.serverUrl !== 'string') throw new Error('Invalid server URL')
                const accessLevel = (body as { accessLevel?: unknown }).accessLevel
                if (accessLevel !== undefined && accessLevel !== 'device' && accessLevel !== 'full') {
                  throw new Error('Invalid access level')
                }
                await requireConnector().loginStart(body.serverUrl, accessLevel ?? 'full')
              } else if (body.action === 'connectorLoginPoll') {
                await requireConnector().loginPoll()
              } else if (body.action === 'connectorLoginCancel') {
                await requireConnector().loginCancel()
              } else if (body.action === 'connectorOnline') {
                const mode = body.mode === undefined ? undefined
                  : (body.mode === 'encrypted' || body.mode === 'normal' ? body.mode : (() => { throw new Error('Invalid device mode') })())
                await requireConnector().goOnline(mode)
              } else if (body.action === 'connectorOffline') {
                await requireConnector().goOffline()
              } else if (body.action === 'connectorLogout') {
                await requireConnector().logout(Boolean(body.unbind))
              } else if (body.action === 'connectorResolvePairing') {
                if (typeof body.pairingId !== 'string' || !body.pairingId) throw new Error('Invalid pairing ID')
                if (body.decision !== 'allow' && body.decision !== 'approve' && body.decision !== 'reject') {
                  throw new Error('Invalid pairing decision')
                }
                if (body.sasCode !== undefined && typeof body.sasCode !== 'string') throw new Error('Invalid SAS code')
                await requireConnector().resolvePairing(body.pairingId, body.decision, body.sasCode)
              } else if (body.action === 'connectorRefreshAgents') {
                await requireConnector().refreshAgents()
              } else if (body.action === 'connectorToggleAgent') {
                if (typeof body.agentId !== 'string' || !body.agentId) throw new Error('Invalid agent ID')
                if (typeof body.enabled !== 'boolean') throw new Error('Invalid agent enabled flag')
                await requireConnector().setAgentEnabled(body.agentId, body.enabled)
              } else if (body.action === 'orchesToggle') {
                refreshConnector = false
                if (typeof body.enabled !== 'boolean') throw new Error('Invalid Orches enabled flag')
                const existing = await readOrchesSettings(home).catch(() => ({ ...DEFAULT_ORCHES_SETTINGS }))
                const saved = await writeOrchesSettings(home, { ...existing, enabled: body.enabled })
                await proxy?.setEnabled(saved.enabled)
              } else if (body.action === 'orchesSaveAgentPolicy') {
                refreshConnector = false
                if (typeof body.agentId !== 'string' || !body.agentId.trim() || body.agentId.trim() === 'dsh') {
                  throw new Error('Invalid agent ID')
                }
                const agentId = body.agentId.trim()
                const policy = parseOrchesAgentModelPolicy(body.policy)
                const existing = await readOrchesSettings(home).catch(() => ({ ...DEFAULT_ORCHES_SETTINGS }))
                const saved = await writeOrchesSettings(home, {
                  ...existing,
                  agentPolicies: {
                    ...(existing.agentPolicies ?? {}),
                    [agentId]: policy,
                  },
                })
                proxy?.setAgentPolicies(saved.agentPolicies)
              } else if (body.action === 'orchesInspectAgentCatalog') {
                refreshConnector = false
                if (typeof body.agentId !== 'string' || !body.agentId.trim() || body.agentId.trim() === 'dsh') {
                  throw new Error('Invalid agent ID')
                }
                if (!proxy) throw new Error('Orches proxy controller is unavailable')
                await proxy.inspectAgentCatalog(body.agentId.trim(), body.refresh !== false)
              } else if (body.action === 'orchesRemoveBinding') {
                refreshConnector = false
                if (typeof body.dshSessionId !== 'string' || !body.dshSessionId) throw new Error('Invalid DSH session ID')
                if (proxy) await proxy.removeBinding(body.dshSessionId)
                else await new ConnectorProxyStore(home).delete(body.dshSessionId)
              } else if (body.action === 'orchesClearBindings') {
                refreshConnector = false
                if (proxy) await proxy.clearBindings()
                else {
                  const store = new ConnectorProxyStore(home)
                  for (const item of await store.list()) await store.delete(item.dshSessionId)
                }
              } else if (body.action === 'save') {
                refreshConnector = false
                const settings = parseStartup(body.settings)
                let state = await managementState(bridge, home)
                if (settings.enabled && !state.defaultApp) {
                  await bridge.ensureApplicationRegistered()
                  state = await managementState(bridge, home)
                }
                if (settings.defaultApp && !state.applications?.some(app => app.id === settings.defaultApp)) {
                  const explicitlySelected = settings.defaultApp !== state.settings.defaultApp
                  if (settings.enabled && explicitlySelected) {
                    throw new Error('Selected application is no longer available; refresh the panel')
                  }
                  delete settings.defaultApp
                }
                if (settings.mode === 'cli') {
                  const app = state.applications?.find(app => app.id === (settings.defaultApp ?? state.defaultApp))
                  if (!app) throw new Error('Select the application for the saved CLI settings')
                  settings.applications = { ...settings.applications,
                    [app.id]: settings.applications?.[app.id] ?? { mode: 'cli', profile: settings.profile, dshHome: app.dshHome } }
                  settings.mode = 'desktop'; settings.profile = ''
                }
                if (settings.applications) {
                  for (const [id, config] of Object.entries(settings.applications)) {
                    const app = state.applications?.find(app => app.id === id)
                    if (!app) { delete settings.applications[id]; continue }
                    if (config.dshHome !== app.dshHome) throw new Error('Application data directory does not match its registration')
                    if (config.mode === 'cli') {
                      const check = await checkProfile(app.dshHome, config.profile)
                      if (!check.valid) throw new Error(check.reason)
                    }
                  }
                }
                if (settings.cliWeb) {
                  for (const id of Object.keys(settings.cliWeb)) {
                    const app = state.applications?.find(entry => entry.id === id)
                    if (!app || app.kind !== 'cli') delete settings.cliWeb[id]
                  }
                  if (Object.keys(settings.cliWeb).length === 0) delete settings.cliWeb
                }
                await writeStartup(home, settings)
              } else throw new Error('Unknown management action')
            })
            saves = operation.catch(() => {})
            await operation
          }
          return Response.json(
            await managementState(bridge, home, connector, applicationDetection, { refreshConnector, ...(proxy ? { proxy } : {}), ctx }),
            { headers },
          )
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : 'ACP management failed' }, { status: 400, headers })
        }
      },
    })
  })
}
