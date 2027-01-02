/**
 * Plugin lifecycle: start the local MeshCall Router inside the DSH process,
 * mount AAP v0.1 and ACP services, publish the discovery record and launcher,
 * and close every connection on unload.
 */

import { PROTOCOL_VERSION, type Stream } from '@agentclientprotocol/sdk'
import { AAP_PROTOCOL_VERSION } from '@anywhere-labs/aap'
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, createAapMeshServices } from '@anywhere-labs/aap/meshcall'
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { type LogContext, type LogLevel, type RpcLogger } from 'meshcall'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { format } from 'node:util'
import { fileURLToPath } from 'node:url'
import { DshAapHandler } from './aap/handler.js'
import { startBridgeLocalRouter, type BridgeLocalRouterHandle } from './aap/local-router.js'
import { AcpConnection } from './acp/connection.js'
import { applications, identifyApplication, registerApplication, unregisterApplication, type Application, type ProfileRuntimeInfo } from './applications.js'
import { CONTRACT_VERSION, PROTOCOL, RPC_SERVICE, type AapEndpointInfo, type BridgeInfo } from './contract.js'
import { processAlive, readRecords, removeRecordIfOwned, removeRecordIfOwnedSync, writeRecord, type EndpointRecord } from './endpoint.js'
import { DshHost } from './host/dsh-host.js'
import { InteractionHub } from './host/interactions.js'
import type { Log } from './host/log.js'
import type { RuntimeLogStore } from './logs/runtime-logs.js'
import { errorDetails } from './logs/sanitize.js'
import { withdrawLauncher, writeLauncher, type LauncherTarget } from './launcher.js'
import { DEFAULT_ROUTER_SETTINGS, DEFAULT_STREAM_SETTINGS, type ConnectionState } from './management-contract.js'
import { routerAuthDirectory, routerAuthPath } from './paths.js'
import { readRouterSettings } from './router-settings.js'
import { AcpRpcService, type AcpServer } from './rpc.js'
import { readStreamSettings } from './stream-settings.js'

function packageVersion(specifier: string): string | undefined {
  try { return String(createRequire(import.meta.url)(specifier).version) || undefined } catch { return undefined }
}

/** The host resolves this peer to its own copy, so it reports the running DSH release. */
const RUNTIME_VERSION = packageVersion('@deepseek-ai/dsh-typert-protocol/package.json')
const BRIDGE_VERSION = packageVersion('@agents-anywhere/dsh-agent-bridge/package.json') ?? '0.0.0'

/** MeshCall diagnostics through the plugin log; request content is never logged. */
class BridgeRpcLogger implements RpcLogger {
  constructor(
    private readonly sink: Log,
    private readonly runtimeLogs?: RuntimeLogStore,
    private readonly fields: Record<string, string | number | boolean> = {},
  ) {}
  bind(context: LogContext): RpcLogger {
    const next: Record<string, string | number | boolean> = { ...this.fields }
    for (const [key, value] of Object.entries(context)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        next[key] = value
      }
    }
    return new BridgeRpcLogger(this.sink, this.runtimeLogs, next)
  }
  log(level: LogLevel, message: string, ...args: unknown[]): void {
    const safeArgs = args.map(value => value instanceof Error ? JSON.stringify(errorDetails(value)) : value)
    const formatted = safeArgs.length > 0 ? format(message, ...safeArgs) : message
    if (level === 'error') this.sink.warn(`agent-bridge rpc: ${formatted}`)
    else if (level === 'warning') this.sink.info(`agent-bridge rpc: ${formatted}`)
    if (this.runtimeLogs && (level === 'error' || level === 'warning')) {
      this.runtimeLogs.record({
        source: 'bridge',
        level: level === 'warning' ? 'warn' : 'error',
        name: 'dsh-bridge.rpc',
        message: formatted,
        ...(Object.keys(this.fields).length > 0 ? { fields: this.fields } : {}),
      })
    }
  }
  debug(): void {}
  info(): void {}
  warning(message: string, ...args: unknown[]): void { this.log('warning', message, ...args) }
  error(message: string, ...args: unknown[]): void { this.log('error', message, ...args) }
}

/**
 * A directory only this user can enter. A symbolic link, a non-directory or a
 * directory owned by someone else is refused, never followed or changed.
 */
async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  const info = await lstat(path)
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`Bridge directory is not a directory owned by this user: ${path}`)
  }
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700)
}

export interface BridgeOptions {
  /** Where endpoint records, router auth files and the launcher live. */
  home: string
  /** Loopback port for the local MeshCall Router on 127.0.0.1 (`0` = ephemeral). */
  routerPort?: number
  /** Optional explicit `meshcall-router` binary path. */
  routerBinaryPath?: string
  /** Optional unified runtime log store for structured bridge events and token redaction. */
  runtimeLogs?: RuntimeLogStore
  /** Raw host logger used by RPC adapter to avoid double-recording into `runtimeLogs`. */
  rpcSinkLog?: Log
}

const AAP_BASE_SERVICES = [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE] as const
const ALL_SERVICES = [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, RPC_SERVICE] as const
const STALE_AUTH_GRACE_MS = 60_000

export class AcpBridge implements AcpServer {
  private readonly host: DshHost
  private readonly hub: InteractionHub
  readonly aap: DshAapHandler
  private readonly connections = new Set<AcpConnection>()
  private revision = 0
  private readonly statusInstanceId = randomUUID()
  private readonly listeners = new Set<() => void>()
  private router: BridgeLocalRouterHandle | undefined
  private published: { path: string, instanceId: string, pid: number, authPath: string } | undefined
  private exitCleanup: (() => void) | undefined
  /** The app this instance runs in, once it was identified. */
  private applicationId: string | undefined
  /** What the launcher written by this instance runs, once it was written. */
  private launcher: { instanceId: string, target: LauncherTarget } | undefined
  private closed = false
  private starting: Promise<void> | undefined

  constructor(private readonly ctx: Context, private readonly options: BridgeOptions, private readonly log: Log) {
    this.host = new DshHost(ctx, log)
    this.hub = new InteractionHub(ctx, log)
    this.aap = new DshAapHandler(this.host, this.hub, log, {
      ...(RUNTIME_VERSION ? { runtimeVersion: RUNTIME_VERSION } : {}),
      bridgeVersion: BRIDGE_VERSION,
      onActivityChanged: this.changed,
    })
    ctx.on('commands/change', () => { for (const connection of this.connections) connection.refreshCommands() }, { global: true })
  }

  aapEndpointInfo(): AapEndpointInfo | undefined {
    const router = this.router
    if (!router) return undefined
    return {
      protocolVersion: AAP_PROTOCOL_VERSION,
      services: AAP_BASE_SERVICES,
      instanceId: router.instanceId,
      routerUrl: router.url,
      httpUrl: router.httpUrl,
      ...(router.portFallbackReason ? { requestedPort: router.requestedPort, portFallbackReason: router.portFallbackReason } : {}),
    }
  }

  get routerPortOverridden(): boolean {
    return this.options.routerPort !== undefined && this.options.routerPort > 0
  }

  info(): BridgeInfo {
    const aap = this.aapEndpointInfo()
    return {
      protocol: PROTOCOL, version: CONTRACT_VERSION, acpProtocolVersion: PROTOCOL_VERSION,
      bridgeVersion: BRIDGE_VERSION, ...(RUNTIME_VERSION ? { runtimeVersion: RUNTIME_VERSION } : {}),
      pid: process.pid, connections: this.connections.size, followed: this.hub.size, interactions: this.hub.available,
      ...(aap ? { aap } : {}),
    }
  }

  get ready(): boolean { return this.published !== undefined && !this.closed }

  connectionState(): ConnectionState {
    const clients = [...this.connections].map(connection => connection.details())
    const aapStats = this.aap.stats()
    return {
      instanceId: this.statusInstanceId,
      revision: this.revision,
      ready: this.ready,
      connections: clients.length,
      sessions: new Set(clients.flatMap(client => client.sessions.map(session => session.id))).size,
      clients,
      aap: {
        activeWatchers: aapStats.activeWatchers,
        trackedSessions: aapStats.trackedSessions,
      },
    }
  }

  onConnectionsChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private changed = (): void => {
    this.revision++
    for (const listener of this.listeners) {
      try { listener() } catch (error) { this.log.debug('agent-bridge: status listener failed', error) }
    }
  }

  get currentApplicationId(): string | undefined { return this.applicationId }

  private runtimeProfile(): ProfileRuntimeInfo {
    const profileCtx = this.ctx.get('profileContext' as never) as {
      name?: unknown
      dir?: unknown
      home?: unknown
      installAnchor?: unknown
      startedBundles?: unknown
    } | undefined
    const name = typeof profileCtx?.name === 'string' && profileCtx.name.trim() ? profileCtx.name.trim() : undefined
    const dir = typeof profileCtx?.dir === 'string' && profileCtx.dir ? profileCtx.dir : undefined
    const home = typeof profileCtx?.home === 'string' && profileCtx.home ? profileCtx.home : undefined
    const installAnchor = typeof profileCtx?.installAnchor === 'string' && profileCtx.installAnchor ? profileCtx.installAnchor : undefined
    const startedBundles = Array.isArray(profileCtx?.startedBundles)
      ? profileCtx.startedBundles.filter((b): b is string => typeof b === 'string')
      : undefined
    const hasWebApp = Boolean(this.ctx.get('webApp' as never) || this.ctx.get('webServer' as never))
    const entryScript = process.argv[1] || undefined
    return {
      ...(name ? { name } : {}),
      ...(dir ? { dir } : {}),
      ...(home ? { home } : {}),
      ...(installAnchor ? { installAnchor } : {}),
      ...(startedBundles ? { startedBundles } : {}),
      hasWebApp,
      ...(entryScript ? { entryScript } : {}),
    }
  }

  get profileName(): string {
    const info = this.runtimeProfile()
    return info.name || basename(info.dir || process.cwd())
  }

  async ensureApplicationRegistered(): Promise<Application | undefined> {
    if (!this.launcher || this.closed) return undefined
    const profileInfo = this.runtimeProfile()
    const rawProfileDir = profileInfo.dir ?? process.cwd()
    const profileDirectory = await realpath(rawProfileDir).catch(() => rawProfileDir)
    return this.register(this.launcher.target, profileDirectory, profileInfo)
  }

  async repairLauncher(): Promise<void> {
    if (!this.launcher || !this.ready) throw new Error('Bridge is not ready')
    await writeLauncher(this.options.home, this.launcher.target)
  }

  async serve(stream: Stream, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new Error('The agent bridge is closing.')
    const connection = new AcpConnection(this.host, this.hub, this.log, { version: BRIDGE_VERSION }, this.changed)
    this.connections.add(connection)
    this.options.runtimeLogs?.record({
      source: 'bridge',
      level: 'info',
      name: 'dsh-bridge.acp',
      message: 'acp.connection.opened',
      fields: { connections: this.connections.size },
    })
    this.changed()
    const onAbort = () => { void connection.close().catch(error => this.log.debug('agent-bridge: connection close failed', error)) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await connection.serve(stream)
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.connections.delete(connection)
      this.options.runtimeLogs?.record({
        source: 'bridge',
        level: 'info',
        name: 'dsh-bridge.acp',
        message: 'acp.connection.closed',
        fields: { connections: this.connections.size },
      })
      this.changed()
    }
  }

  start(): Promise<void> {
    return this.starting ??= this.open()
  }

  private async open(): Promise<void> {
    const home = this.options.home
    await privateDirectory(home)
    await privateDirectory(routerAuthDirectory(home))
    await this.removeStale()
    const instanceId = randomUUID()
    const streamSettings = await readStreamSettings(home).catch(() => DEFAULT_STREAM_SETTINGS)
    this.aap.setStreamOptimizationEnabled(streamSettings.optimizeLargeOutput)
    const port = this.options.routerPort ?? (await readRouterSettings(home).catch(() => DEFAULT_ROUTER_SETTINGS)).port
    const router = await startBridgeLocalRouter({
      authFilePath: routerAuthPath(home, instanceId),
      instanceId,
      services: [new AcpRpcService(this), ...createAapMeshServices(this.aap)],
      serviceNames: ALL_SERVICES,
      port,
      ...(this.options.routerBinaryPath ? { binaryPath: this.options.routerBinaryPath } : {}),
      logger: new BridgeRpcLogger(this.options.rpcSinkLog ?? this.log, this.options.runtimeLogs),
    })
    if (this.closed) {
      await router.close().catch(() => undefined)
      return
    }
    this.router = router
    this.options.runtimeLogs?.addSecret(router.clientToken)
    if (router.portFallbackReason) {
      this.log.warn(
        `agent-bridge: configured port ${router.requestedPort} unavailable (${router.portFallbackReason}); using port ${router.port}`,
      )
    }
    this.log.info(`agent-bridge: local MeshCall Router listening at ${router.url} (HTTP ${router.httpUrl})`)
    this.options.runtimeLogs?.record({
      source: 'bridge',
      level: 'info',
      name: 'dsh-bridge',
      message: 'bridge.listening',
      fields: { port: router.port },
    })

    const profileInfo = this.runtimeProfile()
    const rawProfileDir = profileInfo.dir ?? process.cwd()
    const profileDirectory = await realpath(rawProfileDir).catch(() => rawProfileDir)
    const dshHome = profileInfo.home ?? resolveDshHome()
    // DSH Desktop runs its host with ELECTRON_RUN_AS_NODE=1, which proves its binary allows
    // Node mode. Any other Electron host could start a second app instead: use Node from PATH.
    const electron = Boolean(process.versions.electron)
    const runtime = electron && process.env.ELECTRON_RUN_AS_NODE !== '1' ? 'node' : process.execPath
    const launcher: LauncherTarget = {
      runtime, electron: electron && runtime === process.execPath,
      script: fileURLToPath(new URL('./stdio.js', import.meta.url)), home, dshHome,
    }
    const application = await this.register(launcher, profileDirectory, profileInfo)
    const record: EndpointRecord = {
      v: CONTRACT_VERSION,
      protocol: 'meshcall',
      instance_id: instanceId,
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: router.url,
      http_url: router.httpUrl,
      token: router.clientToken,
      services: ALL_SERVICES,
      aap_protocol_version: AAP_PROTOCOL_VERSION,
      bridge_version: BRIDGE_VERSION,
      ...(RUNTIME_VERSION ? { runtime_version: RUNTIME_VERSION } : {}),
      profile_directory: profileDirectory,
      ...(application ? { application } : {}),
      launcher,
    }
    const published = {
      path: await writeRecord(home, record),
      instanceId,
      pid: process.pid,
      authPath: routerAuthPath(home, instanceId),
    }
    if (this.closed) {
      await removeRecordIfOwned(published.path, published.instanceId, published.pid).catch(() => undefined)
      await rm(published.authPath, { force: true }).catch(() => undefined)
      await router.close().catch(() => undefined)
      return
    }
    this.published = published
    this.registerExitCleanup(published)
    let path: string
    try {
      path = await writeLauncher(home, launcher)
    } catch (error) {
      this.unregisterExitCleanup()
      this.published = undefined
      await removeRecordIfOwned(published.path, published.instanceId, published.pid).catch(() => undefined)
      await rm(published.authPath, { force: true }).catch(() => undefined)
      this.router = undefined
      await router.close().catch(() => undefined)
      throw error
    }
    this.launcher = { instanceId, target: launcher }
    this.changed()
    this.log.info(`agent-bridge: ACP/AAP clients can start ${path}`)
  }

  private registerExitCleanup(published: { path: string, instanceId: string, pid: number, authPath: string }): void {
    this.unregisterExitCleanup()
    const onExit = () => {
      this.exitCleanup = undefined
      const removed = removeRecordIfOwnedSync(published.path, published.instanceId, published.pid)
      if (removed) {
        try { rmSync(published.authPath, { force: true }) } catch { /* Best-effort during process exit. */ }
      }
    }
    this.exitCleanup = onExit
    process.once('exit', onExit)
  }

  private unregisterExitCleanup(): void {
    if (!this.exitCleanup) return
    process.removeListener('exit', this.exitCleanup)
    this.exitCleanup = undefined
  }

  /**
   * Register the app this DSH runs in, for connections to prefer and editors to start. Clients reach this DSH
   * without it, so a failure is only logged. The record names the app all the same: a registration from before
   * stays the one it belongs to.
   */
  private async register(launcher: LauncherTarget, profileDirectory: string, profileInfo: ProfileRuntimeInfo): Promise<Application | undefined> {
    let application: Application | undefined
    try {
      application = await identifyApplication(launcher, profileDirectory, BRIDGE_VERSION, profileInfo)
      if (!application) return undefined
      this.applicationId = application.id
      await registerApplication(this.options.home, application)
    } catch (error) {
      this.log.warn('agent-bridge: could not register this app for connections and automatic startup', error)
    }
    return application
  }

  /**
   * The plugin unloaded while DSH runs on (disabled, removed, uninstalled or reloaded): the launcher this
   * instance wrote has nothing behind it. Another running DSH that serves the plugin takes it over; otherwise it
   * is removed. Not called when DSH itself stops: the launcher then stays, to start DSH for the next editor.
   */
  async withdrawLauncher(): Promise<void> {
    const launcher = this.launcher
    if (!launcher) return
    this.launcher = undefined
    const others = (await readRecords(this.options.home)).map(stored => stored.record)
      .filter(record => record.instance_id !== launcher.instanceId && processAlive(record.pid))
    if (this.applicationId && !others.some(record => record.application?.id === this.applicationId)) {
      await unregisterApplication(this.options.home, this.applicationId)
    }
    const registered = await applications(this.options.home)
    const heirs = [...others, ...registered.map(app => ({ launcher: app.launcher }) as EndpointRecord)]
    const succession = await withdrawLauncher(this.options.home, launcher.target, heirs)
    if (succession.action === 'write') this.log.info(`agent-bridge: the launcher now runs ${succession.target.script}`)
    else if (succession.action === 'remove') this.log.info('agent-bridge: removed the launcher with the plugin')
  }

  /** Records and router auth files left by DSH processes that exited without unloading the plugin. */
  private async removeStale(): Promise<void> {
    const liveIds = new Set<string>()
    for (const { path, record } of await readRecords(this.options.home)) {
      if (processAlive(record.pid)) {
        liveIds.add(record.instance_id)
        continue
      }
      await rm(path, { force: true }).catch(() => undefined)
      await rm(routerAuthPath(this.options.home, record.instance_id), { force: true }).catch(() => undefined)
    }
    const authDir = routerAuthDirectory(this.options.home)
    const names = await readdir(authDir).catch(() => [] as string[])
    const now = Date.now()
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      const instanceId = name.slice(0, -'.json'.length)
      if (liveIds.has(instanceId)) continue
      const filePath = join(authDir, name)
      const info = await stat(filePath).catch(() => undefined)
      if (info && now - info.mtimeMs > STALE_AUTH_GRACE_MS) {
        await rm(filePath, { force: true }).catch(() => undefined)
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.changed()
    await this.starting?.catch(() => undefined)
    this.unregisterExitCleanup()
    const published = this.published
    this.published = undefined
    if (published) {
      await removeRecordIfOwned(published.path, published.instanceId, published.pid).catch(() => undefined)
      await rm(published.authPath, { force: true }).catch(() => undefined)
    }
    await Promise.allSettled([...this.connections].map(connection => connection.close()))
    this.aap.close()
    const router = this.router
    this.router = undefined
    await router?.close().catch(error => this.log.debug('agent-bridge: local Router close failed', error))
    await this.hub.close()
  }
}
