#!/usr/bin/env node
/**
 * stdio ⇄ MeshCall Router bridge for ACP and AAP v0.1 applications, scripts and automation tools.
 *
 * A client starts this script and speaks either ACP JSON-RPC or AAP v0.1 NDJSON on
 * its stdin/stdout. The script reaches a running DSH that loaded the plugin through
 * its local MeshCall Router (`client.ts`) and forwards messages in both directions.
 * Stdout carries protocol messages only; diagnostics go to stderr.
 */

import { createNdjsonFramePeer, MultiplexedFrameServer, type AapClient, type AapHandler } from '@anywhere-labs/aap'
import { once } from 'node:events'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { LogContext, LogLevel, RpcLogger } from 'meshcall'
import { AapAcpConnection, createStdioAcpStream } from './aap-acp/index.js'
import { applicationId, applications, applicationLaunch, applicationSupportsBackground, runningApplications, selectApplication, type Application } from './applications.js'
import { desktopLaunch, isEndpointReachable, probeListenPort, startDesktop, waitForDsh, waitWhileRunning, type DesktopLaunch, type StartedDesktop } from './autostart.js'
import {
  connectConnector, connectDsh, ConnectorConnectionError, DshBridgeError, ensureAgentReady, listInstances,
  type AcpMessage, type ConnectorLocalConnection, type DshConnection,
} from './client.js'
import { cliLaunch } from './cli-launch.js'
import { defaultConnectorDataDir } from './connector-settings.js'
import type { EndpointRecord } from './endpoint.js'
import { describe as describeError, type Log } from './host/log.js'
import { writePrivateJson } from './json-store.js'
import { defaultHome, endpointsDirectory } from './paths.js'
import { withStartupLock } from './startup-lock.js'
import { readStartup } from './startup-settings.js'
import { peekStdioProtocol, type ProtocolMode } from './stdio-protocol.js'
import { terminateProcessTree } from './windows-process.js'

interface Options {
  app?: string
  home: string
  instance?: string
  agent?: string
  listAgents: boolean
  connectorDataDir: string
  autoEnable: boolean
  protocol: ProtocolMode
  check: boolean
  ensureStarted: boolean
  list: boolean
  start: boolean
  startTimeout: number
}

const PLUGIN = '@agents-anywhere/dsh-agent-bridge'
const DEFAULT_START_TIMEOUT = 90

const USAGE = `用法：dsh-agent-bridge [选项]

通过 stdio 将 ACP 或 AAP v0.1 应用、脚本和自动化工具连接到 DeepSeek Harness，
或通过内置 Agents Anywhere Connector 连接本机其他 Agent（如 pi、claude、codex）。
DSH 需要已启用插件 ${PLUGIN}。DSH 未运行时，
根据面板的默认启动配置自动启动（桌面端或 CLI Web UI）；官方应用在 Windows 与 macOS 上
默认隐藏窗口启动。

选项：
  --protocol <auto|acp|aap>  选择 stdio 协议：auto（默认，按首帧自动识别 ACP / AAP）、acp 或 aap
  --agent <id>               通过 Connector 连接指定的本机 Agent（如 pi、claude、codex）
  --list-agents              列出 Connector 发现的本机 Agent
  --connector-data-dir <目录> 指定 Connector 数据目录（默认 ~/.agents-anywhere/connector-v3）
  --no-enable                连接 --agent 时不自动启用已禁用的 Agent
  --app <应用>               固定应用：next、beta、official、cli 或面板中的应用 ID
  --instance <id>        连接指定的 DSH 实例（实例 ID 或其前缀）
  --list                 列出可以连接的 DSH 实例
  --check                只检查连接，打印实例信息后退出
  --ensure-started       确保 DSH 已启动并就绪（按面板配置自动启动），打印实例信息后退出
  --no-start             DSH 没有运行时直接报错，不启动它
  --start-timeout <秒>   启动 DSH 后最多等待多少秒（默认 ${DEFAULT_START_TIMEOUT}）
  --home <目录>          读取其他位置的实例记录（默认 ~/.agents-anywhere/dsh-agent-bridge）
  --version              显示插件版本
  -h, --help             显示帮助
`

/** The plugin version, as `--version` prints it; the package resolves itself. */
function version(): string {
  try { return String(createRequire(import.meta.url)(`${PLUGIN}/package.json`).version) } catch { return '0.0.0' }
}

function fail(message: string): never {
  process.stderr.write(`dsh-agent-bridge: ${message}\n`)
  process.exit(1)
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    home: defaultHome(),
    listAgents: false,
    connectorDataDir: defaultConnectorDataDir(),
    autoEnable: true,
    protocol: 'auto',
    check: false,
    ensureStarted: false,
    list: false,
    start: true,
    startTimeout: DEFAULT_START_TIMEOUT,
  }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    const value = () => {
      const next = argv[++index]
      if (next === undefined || next.startsWith('--')) fail(`${argument} 需要一个参数`)
      return next
    }
    if (argument === '-h' || argument === '--help') { process.stdout.write(USAGE); process.exit(0) }
    // One line, the version alone: ACP clients read the last line of `--version` as the agent's version.
    else if (argument === '--version') { process.stdout.write(`${version()}\n`); process.exit(0) }
    else if (argument === '--protocol') {
      const mode = value().toLowerCase()
      if (mode !== 'auto' && mode !== 'acp' && mode !== 'aap') fail(`未知协议 ${mode}，仅支持 auto、acp 或 aap`)
      options.protocol = mode
    }
    else if (argument === '--agent') options.agent = value()
    else if (argument === '--list-agents') options.listAgents = true
    else if (argument === '--connector-data-dir') options.connectorDataDir = value()
    else if (argument === '--no-enable') options.autoEnable = false
    else if (argument === '--check') options.check = true
    else if (argument === '--ensure-started') options.ensureStarted = true
    else if (argument === '--list') options.list = true
    else if (argument === '--no-start') options.start = false
    else if (argument === '--start-timeout') {
      const seconds = Number(value())
      if (!Number.isFinite(seconds) || seconds <= 0) fail('--start-timeout 需要一个正数（秒）')
      options.startTimeout = seconds
    }
    else if (argument === '--app') options.app = value()
    else if (argument === '--instance') options.instance = value()
    else if (argument === '--home') options.home = value()
    else fail(`未知选项 ${argument}，运行 --help 查看用法`)
  }
  return options
}

/** MeshCall diagnostics stay on stderr, and only when asked for. */
class StderrLogger implements RpcLogger {
  constructor(private readonly verbose: boolean, private readonly context: LogContext = {}) {}
  bind(context: LogContext): RpcLogger { return new StderrLogger(this.verbose, { ...this.context, ...context }) }
  log(level: LogLevel, message: string, ...args: unknown[]): void {
    if (!this.verbose && level !== 'error') return
    process.stderr.write(`dsh-agent-bridge [${level}] ${message} ${args.map(arg => arg instanceof Error ? arg.message : JSON.stringify(arg)).join(' ')}\n`)
  }
  debug(message: string, ...args: unknown[]): void { this.log('debug', message, ...args) }
  info(message: string, ...args: unknown[]): void { this.log('info', message, ...args) }
  warning(message: string, ...args: unknown[]): void { this.log('warning', message, ...args) }
  error(message: string, ...args: unknown[]): void { this.log('error', message, ...args) }
}

const logger = new StderrLogger(Boolean(process.env.DSH_AGENT_BRIDGE_DEBUG))
const debugEnabled = Boolean(process.env.DSH_AGENT_BRIDGE_DEBUG)
const bridgeLog: Log = {
  debug(message, error) { if (debugEnabled) process.stderr.write(`dsh-agent-bridge [debug] ${message}${error === undefined ? '' : `: ${describeError(error)}`}\n`) },
  info(message, error) { if (debugEnabled) process.stderr.write(`dsh-agent-bridge [info] ${message}${error === undefined ? '' : `: ${describeError(error)}`}\n`) },
  warn(message, error) { process.stderr.write(`dsh-agent-bridge [warn] ${message}${error === undefined ? '' : `: ${describeError(error)}`}\n`) },
  error(message, error) { process.stderr.write(`dsh-agent-bridge [error] ${message}${error === undefined ? '' : `: ${describeError(error)}`}\n`) },
}

// Guard against any late unhandled rejection ending the editor's agent process (meshcall 0.5.0
// fixed #1574 upstream, kept here as a process-level safety net since every path awaits its errors).
process.on('unhandledRejection', reason => {
  process.stderr.write(`dsh-agent-bridge: 忽略了一个未处理的异步错误：${reason instanceof Error ? reason.message : String(reason)}\n`)
})

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function reachableInstances(home: string): Promise<EndpointRecord[]> {
  const records = await listInstances({ home })
  if (records.length === 0) return []
  const checks = await Promise.all(records.map(record => isEndpointReachable(record.router_url)))
  return records.filter((_, index) => checks[index])
}

async function isStartableConnectError(error: unknown, home: string): Promise<boolean> {
  if (!(error instanceof DshBridgeError)) return false
  if (error.code === 'no-instance') return true
  if (error.code === 'unreachable') return (await reachableInstances(home)).length === 0
  return false
}

/** The newest live instance that answers and matches; the reason in Chinese when there is none. */
async function connect(options: Options, signal?: AbortSignal): Promise<DshConnection> {
  const [settings, apps] = await Promise.all([readStartup(options.home), applications(options.home)])
  const target = selectApplication(apps, options.app, settings.defaultApp)
  const scoped = target ? settings.applications?.[target.id] : undefined
  if (!process.argv.includes('--start-timeout')) options.startTimeout = settings.timeoutSeconds
  const route = target && scoped?.mode === 'cli' ? { ...target, dshHome: scoped.dshHome,
    profileDirectory: await realpath(join(scoped.dshHome, 'profiles', scoped.profile)),
    id: applicationId(target.launcher.runtime, scoped.dshHome, await realpath(join(scoped.dshHome, 'profiles', scoped.profile))) } : target
  let strict = Boolean(options.app)
  let profileDirectory: string | undefined
  const attempt = () => connectDsh({ home: options.home, peerId: `dsh-agent-bridge-stdio-${process.pid}`, logger,
    ...(route && !profileDirectory ? { application: route, strictApplication: strict } : {}),
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(profileDirectory ? { profileDirectory } : {}) })
  try { return await attempt() } catch (error) {
    if (!options.start || options.check || options.instance !== undefined || !settings.enabled
      || !(await isStartableConnectError(error, options.home))) failConnect(error, options)
  }
  return withStartupLock(options.home, options.startTimeout * 1000, async () => {
    try { return await attempt() } catch (error) {
      if (!(await isStartableConnectError(error, options.home))) throw error
    }
    // Even a pinned editor must not open a second DSH beside another running application.
    const live = await reachableInstances(options.home)
    const runningApps = live.length > 0 ? [] : await runningApplications(apps)
    if (live.length || runningApps.length) {
      const names = [...new Set((runningApps.length ? runningApps.map(a => a.name) : live.map(r => r.application?.name))
        .filter((name): name is string => Boolean(name)))]
      process.stderr.write(names.length
        ? `dsh-agent-bridge: DSH（${names.join('、')}）已运行，等待目标插件就绪；不会启动第二个应用。\n`
        : 'dsh-agent-bridge: DSH 已运行，等待目标插件就绪；不会启动第二个应用。\n')
      // An app that was still quitting counted as running: once no DSH runs, start one rather than wait out the timeout.
      let queryFailures = 0
      const stillRunning = async () => {
        if ((await reachableInstances(options.home)).length) return true
        try {
          const matches = await runningApplications(apps)
          queryFailures = 0
          return matches.length > 0
        } catch {
          // Tolerate transient query failures without hanging forever on persistent permission/OS errors.
          return ++queryFailures < 3
        }
      }
      const connection = await waitWhileRunning(attempt, error => error instanceof DshBridgeError, stillRunning,
        { timeoutMs: options.startTimeout * 1000, watchDir: endpointsDirectory(options.home), ...(signal ? { signal } : {}) })
      if (connection) return connection
      process.stderr.write('dsh-agent-bridge: 运行中的 DSH 已退出，改为启动。\n')
    }
    // A legacy CLI setting without an application/data-directory binding must not inherit the last writer's home.
    if (settings.mode === 'cli' && !scoped) throw new Error('Please select and save the startup application in the Bridge panel again')
    if (!target && settings.defaultApp) throw new Error('默认应用已不可用，请打开另一个 DSH 并在插件面板选择默认应用。')
    let cliWeb = target?.kind === 'cli' ? settings.cliWeb?.[target.id] : undefined
    const hasCustomCliCommand = Boolean(cliWeb?.command)
    if (!hasCustomCliCommand && cliWeb?.port && cliWeb.port > 0) {
      const probe = await probeListenPort(cliWeb.port, cliWeb.host || '127.0.0.1')
      if (probe === 'busy') {
        process.stderr.write(`dsh-agent-bridge: 配置的 Web 端口 ${cliWeb.port} 已被占用，已自动改用随机端口。\n`)
        cliWeb = { ...cliWeb, port: 0 }
      }
    }
    const launch = target ? scoped?.mode === 'cli'
      ? await cliLaunch(target.launcher.runtime, process.platform, scoped.dshHome, scoped.profile)
      : applicationLaunch(target, process.platform, process.env, cliWeb)
      : desktopLaunch(process.execPath, process.platform, Boolean(process.versions.electron))
    if (!launch) throw new Error('没有找到正在运行的 DSH。请打开 DSH 并启用 Agent Bridge 插件。')
    strict = Boolean(target) && !hasCustomCliCommand
    if (target && scoped?.mode === 'cli') profileDirectory = await realpath(join(scoped.dshHome, 'profiles', scoped.profile))
    if (target && !applicationSupportsBackground(target) && scoped?.mode !== 'cli' && !launch.hiddenStart && !launch.inspectorHiddenStart) process.stderr.write(`dsh-agent-bridge: ${launch.name} 启动时可能显示窗口。\n`)
    return startAndConnect(options, launch, apps, attempt, signal)
  }, 'startup.lock', undefined, signal)
}

/** Start DSH Desktop in the background and connect once the plugin in it is ready. */
async function startAndConnect(options: Options, launch: DesktopLaunch, apps: Application[],
  attempt: () => Promise<DshConnection>, signal?: AbortSignal): Promise<DshConnection> {
  const record = (ok: boolean, message: string) => writePrivateJson(options.home, 'last-start.json', { at: new Date().toISOString(), ok, message }).catch(() => {})
  process.stderr.write(`dsh-agent-bridge: 没有正在运行的 DSH，正在后台启动 ${launch.name}，最多等待 ${options.startTimeout} 秒…\n`)
  let started: StartedDesktop
  try {
    started = await startDesktop(launch)
  } catch (error) {
    await record(false, `Cannot start ${launch.name}: ${errorText(error)}`)
    throw new Error(`无法启动 ${launch.name}：${errorText(error)}。请手动打开 DSH，并在 DSH 中启用插件 ${PLUGIN}。`)
  }
  if (started.notHidden !== undefined) process.stderr.write(`dsh-agent-bridge: 无法隐藏启动 ${launch.name}（${started.notHidden}），应用可能显示窗口。\n`)
  let exited: { at: number; code: number | null; signal: NodeJS.Signals | null } | undefined
  let onExit: ((code: number | null, exitSignal: NodeJS.Signals | null) => void) | undefined
  const child = !launch.waitForExit ? started.child : undefined
  if (child) {
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') {
      exited = { at: Date.now(), code: child.exitCode, signal: child.signalCode }
    } else {
      onExit = (code, exitSignal) => {
        exited = { at: Date.now(), code, signal: exitSignal }
      }
      child.once('exit', onExit)
    }
  }
  try {
    const connection = child
      ? await waitWhileRunning(attempt, error => error instanceof DshBridgeError, async () => {
          if (!exited) return true
          // Brief grace window when process exits cleanly (e.g., Windows elevation / single-instance handoff).
          if (exited.code === 0 && exited.signal === null && Date.now() - exited.at < 1_000) return true
          return (await reachableInstances(options.home)).length > 0
            || (await runningApplications(apps).catch(() => [])).length > 0
        }, { timeoutMs: options.startTimeout * 1_000, checkMs: 500, watchDir: endpointsDirectory(options.home), ...(signal ? { signal } : {}) })
      : await waitForDsh(attempt, error => error instanceof DshBridgeError,
        { timeoutMs: options.startTimeout * 1_000, watchDir: endpointsDirectory(options.home), ...(signal ? { signal } : {}) })
    if (!connection) {
      const reason = exited?.signal ? `信号 ${exited.signal}` : `退出码 ${exited?.code ?? '未知'}`
      await record(false, `${launch.name}: Exited early (${reason})`)
      throw new Error(`${launch.name} 启动后提前退出（${reason}），未能就绪。请手动打开 ${launch.name} 查看并确认已启用插件 ${PLUGIN}。`)
    }
    await record(true, `${launch.name}: Bridge connected`)
    return connection
  } catch (error) {
    if ((launch.killOnFailure || launch.environment?.ELECTRON_RUN_AS_NODE === '1') && started.child) await terminateProcessTree(started.child)
    if (signal?.aborted) throw error
    if (error instanceof Error && /提前退出/u.test(error.message)) throw error
    await record(false, `${launch.name}: Bridge did not become ready within ${options.startTimeout}s`)
    if (error instanceof DshBridgeError && error.code === 'no-instance') {
      throw new Error(`已启动 ${launch.name}，但 ${options.startTimeout} 秒内没有等到插件就绪。请打开 ${launch.name} 查看：`
        + `当前 Profile 需要启用插件 ${PLUGIN}；DSH 正在首次设置、恢复或升级时，请先完成。`)
    }
    throw new Error(`无法连接 ${launch.name}：${errorText(error)}`)
  } finally {
    if (child && onExit) child.off('exit', onExit)
  }
}

function failConnect(error: unknown, options: Options): never {
  if (!(error instanceof DshBridgeError)) fail(`无法连接 DSH：${errorText(error)}`)
  if (error.code === 'no-instance') {
    fail(options.instance === undefined
      ? `没有找到正在运行的 DSH。请启动 DSH，并在 DSH 中启用插件 ${PLUGIN}。`
      : `没有找到实例 ${options.instance}，运行 --list 查看可以连接的实例。`)
  }
  const last = error.failures.at(-1)
  fail(`无法连接 DSH：${last?.reason === 'mismatched' ? `实例 ${last.instanceId} 身份不匹配，已跳过` : errorText(last?.error ?? error)}`)
}

async function list(options: Options): Promise<void> {
  const records = await listInstances({ home: options.home })
  if (!records.length) { process.stdout.write('没有正在运行的 DSH 实例。\n'); return }
  for (const record of records) {
    process.stdout.write(`${record.instance_id}  pid ${record.pid}  启动于 ${record.started_at}  DSH ${record.runtime_version ?? '未知'}  插件 ${record.bridge_version}  ${record.router_url}\n`)
  }
}

async function write(line: string): Promise<void> {
  if (!process.stdout.write(line)) await once(process.stdout, 'drain')
}

const PARSE_ERROR = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }

/** Forward messages until either side ends. Resolves with the process exit code. */
async function forward(connection: DshConnection, input: NodeJS.ReadableStream): Promise<number> {
  const call = connection.openAcpCall()
  let serverEnded = false
  const output = (async () => {
    for await (const message of call) await write(`${JSON.stringify(message)}\n`)
  })().then(() => { serverEnded = true }, (error: unknown) => {
    serverEnded = true
    process.stderr.write(`dsh-agent-bridge: DSH 连接中断：${errorText(error)}\n`)
    throw error
  })
  const lines = createInterface({ input, crlfDelay: Infinity })
  // DSH ending the call ends the agent: stop reading so the client sees EOF.
  void output.finally(() => lines.close()).catch(() => undefined)
  try {
    for await (const line of lines) {
      if (serverEnded) break
      if (!line.trim()) continue
      let message: unknown
      try { message = JSON.parse(line) } catch { await write(`${JSON.stringify(PARSE_ERROR)}\n`); continue }
      if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        await write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })}\n`)
        continue
      }
      await call.send(message as AcpMessage)
    }
    if (!serverEnded) await call.closeSend()
  } catch (error) {
    if (!serverEnded) process.stderr.write(`dsh-agent-bridge: 发送失败：${errorText(error)}\n`)
  }
  try {
    await output
    return 0
  } catch {
    return 1
  }
}

/** Adapt an `AapClient` into an `AapHandler` so stdio NDJSON frames proxy cleanly to DSH over MeshCall. */
function clientAsAapHandler(client: AapClient): AapHandler {
  return {
    getAgents: (_params, ctx) => client.getAgents(ctx),
    watchAgents: (_params, ctx) => client.watchAgents(ctx),
    authenticate: (params, ctx) => client.authenticate(params, ctx),
    inspectContext: (params, ctx) => client.inspectContext(params, ctx),
    getSessions: (params, ctx) => client.getSessions(params, ctx),
    watchSessions: (params, ctx) => client.watchSessions(params, ctx),
    getSession: (params, ctx) => client.getSession(params.session_id, ctx),
    createSession: (params, ctx) => client.createSession(params, ctx),
    renameSession: (params, ctx) => client.renameSession(params.session_id, params.title, ctx),
    deleteSession: (params, ctx) => client.deleteSession(params.session_id, ctx),
    forkSession: (params, ctx) => client.forkSession(params, ctx),
    rewindSession: (params, ctx) => client.rewindSession(params, ctx),
    runSessionAction: (params, ctx) => client.runSessionAction(params, ctx),
    getSnapshot: (params, ctx) => client.getSnapshot(params, ctx),
    getTimeline: (params, ctx) => client.getTimeline(params, ctx),
    watchSession: (params, ctx) => client.watchSession(params, ctx),
    send: (params, ctx) => client.send(params, ctx),
    cancelQueued: (params, ctx) => client.cancelQueued(params.session_id, params.queue_id, ctx),
    promoteQueued: (params, ctx) => client.promoteQueued(params, ctx),
    interrupt: (params, ctx) => client.interrupt(params.session_id, params.slot_id, ctx),
    setSelections: (params, ctx) => client.setSelections(params.session_id, params.values, ctx),
    runCommand: (params, ctx) => client.runCommand(params, ctx),
    interact: (params, ctx) => client.interact(params, ctx),
    getCommands: (params, ctx) => client.getCommands(params.session_id, ctx),
    getSlots: (params, ctx) => client.getSlots(params, ctx),
    watchSlots: (params, ctx) => client.watchSlots(params, ctx),
    getSlot: (params, ctx) => client.getSlot(params, ctx),
    watchSlot: (params, ctx) => client.watchSlot(params, ctx),
  }
}

async function serveAapClient(aapClient: AapClient, input: Readable, onCleanup: (fn: () => Promise<void>) => void): Promise<number> {
  const peer = createNdjsonFramePeer(input, process.stdout)
  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })
  peer.onClose(resolveClosed)
  const server = new MultiplexedFrameServer(peer, clientAsAapHandler(aapClient))
  onCleanup(async () => {
    await server.close().catch(() => undefined)
    await aapClient.close().catch(() => undefined)
  })
  await closed
  await server.close().catch(() => undefined)
  await aapClient.close().catch(() => undefined)
  return 0
}

/**
 * Forward AAP v0.1 NDJSON frames on stdin/stdout to the running DSH over MeshCall.
 * Closing stdin or cancelling a stream only detaches local watchers and never interrupts running DSH turns.
 */
async function forwardAap(connection: DshConnection, input: Readable, onCleanup: (fn: () => Promise<void>) => void): Promise<number> {
  if (!connection.info.aap) {
    process.stderr.write(`dsh-agent-bridge: 当前连接的 DSH 插件（${connection.info.bridgeVersion}）不支持 AAP 协议。\n`)
    return 1
  }
  return serveAapClient(connection.openAapClient(), input, onCleanup)
}

async function connectToConnector(options: Options): Promise<ConnectorLocalConnection> {
  const attempt = () => connectConnector({
    dataDir: options.connectorDataDir,
    peerId: `dsh-agent-bridge-connector-${process.pid}`,
    logger,
  })
  try {
    return await attempt()
  } catch (error) {
    if (
      !options.start
      || options.check
      || !(error instanceof ConnectorConnectionError)
      || error.code !== 'not-running'
    ) {
      if (error instanceof ConnectorConnectionError && error.code === 'not-running') {
        fail(`未检测到正在运行的 Agents Anywhere Connector（${options.connectorDataDir}）。请先启动 DSH（并在插件面板开启 Connector），或打开 Agents Anywhere Desktop。`)
      }
      fail(`无法连接本机 Connector：${errorText(error)}`)
    }
  }

  const dsh = await connect(options)
  await dsh.close().catch(() => undefined)

  const deadline = Date.now() + options.startTimeout * 1000
  for (;;) {
    try {
      return await attempt()
    } catch {
      if (Date.now() >= deadline) {
        fail(`已启动 DSH，但 ${options.startTimeout} 秒内未能连接本机 Connector（${options.connectorDataDir}）。请检查 DSH 插件面板中的 Connector 开关是否开启。`)
      }
      await delay(500)
    }
  }
}

async function runListAgents(options: Options): Promise<void> {
  const conn = await connectToConnector(options)
  try {
    const agents = await conn.listAgents()
    if (agents.length === 0) {
      process.stdout.write('Connector 未报告任何 Agent。\n')
      return
    }
    for (const agent of agents) {
      const installLabel = agent.installed ? '已安装' : '未安装'
      const ver = agent.version ? ` v${agent.version}` : ''
      process.stdout.write(`${agent.agentId}\t${agent.name}\t${installLabel}\t${agent.status}\t${agent.protocol}${ver}\n`)
    }
  } finally {
    await conn.close().catch(() => undefined)
  }
}

async function serveConnectorAcp(
  conn: ConnectorLocalConnection,
  agentId: string,
  input: Readable,
  onCleanup: (fn: () => Promise<void>) => void,
): Promise<number> {
  const aapClient = conn.openAapClient()
  const acp = new AapAcpConnection(aapClient, { agentId, version: version(), log: bridgeLog })
  onCleanup(async () => {
    await acp.close().catch(() => undefined)
    await aapClient.close().catch(() => undefined)
  })
  await acp.serve(createStdioAcpStream(input, process.stdout))
  await aapClient.close().catch(() => undefined)
  return 0
}

async function runConnectorAgent(options: Options): Promise<void> {
  const agentId = options.agent!
  const conn = await connectToConnector(options)
  const closeConn = () => conn.close().catch(() => undefined)

  if (options.check) {
    try {
      const agents = await conn.listAgents()
      const agent = agents.find(item => item.agentId === agentId)
      if (!agent) {
        fail(`Connector 中未找到 Agent "${agentId}"。运行 --list-agents 查看可用 Agent。`)
      }
      process.stdout.write(`${JSON.stringify({
        connectorVersion: conn.connectorVersion,
        instanceId: conn.instanceId,
        routerUrl: conn.routerUrl,
        dataDir: conn.dataDir,
        agent,
      }, null, 2)}\n`)
    } finally {
      await closeConn()
    }
    return
  }

  try {
    await ensureAgentReady(conn, agentId, { autoEnable: options.autoEnable })
  } catch (error) {
    await closeConn()
    fail(errorText(error))
  }

  let cleanup: (() => Promise<void>) | undefined
  let stopReplay: (() => void) | undefined
  const peekAbort = new AbortController()
  const stop = () => {
    peekAbort.abort()
    stopReplay?.()
    void (async () => {
      await cleanup?.().catch(() => undefined)
      await closeConn()
    })().finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  let code = 0
  if (options.protocol === 'aap') {
    code = await serveAapClient(conn.openAapClient(), process.stdin, fn => { cleanup = fn })
  } else if (options.protocol === 'acp') {
    code = await serveConnectorAcp(conn, agentId, process.stdin, fn => { cleanup = fn })
  } else {
    const detected = await peekStdioProtocol(process.stdin, peekAbort.signal)
    if (detected) {
      stopReplay = detected.stop
      try {
        code = detected.protocol === 'aap'
          ? await serveAapClient(conn.openAapClient(), detected.stream, fn => { cleanup = fn })
          : await serveConnectorAcp(conn, agentId, detected.stream, fn => { cleanup = fn })
      } finally {
        detected.stop()
      }
    }
  }
  await closeConn()
  process.exit(code)
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.listAgents) { await runListAgents(options); return }
  if (options.agent) { await runConnectorAgent(options); return }
  if (options.list) { await list(options); return }
  const connectAbort = new AbortController()
  const onConnectSignal = () => connectAbort.abort(new Error('启动已取消'))
  process.once('SIGINT', onConnectSignal)
  process.once('SIGTERM', onConnectSignal)
  let connection: DshConnection
  try {
    connection = await connect(options, connectAbort.signal)
  } finally {
    process.off('SIGINT', onConnectSignal)
    process.off('SIGTERM', onConnectSignal)
  }
  if (connectAbort.signal.aborted) {
    await connection.close().catch(() => undefined)
    process.exit(0)
  }
  if (options.check || options.ensureStarted) {
    process.stdout.write(`${JSON.stringify({ instanceId: connection.record.instance_id, ...connection.info }, null, 2)}\n`)
    await connection.close()
    return
  }
  let cleanup: (() => Promise<void>) | undefined
  let stopReplay: (() => void) | undefined
  const peekAbort = new AbortController()
  const stop = () => {
    peekAbort.abort()
    stopReplay?.()
    void (async () => {
      await cleanup?.().catch(() => undefined)
      await connection.close().catch(() => undefined)
    })().finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let code = 0
  if (options.protocol === 'aap') {
    code = await forwardAap(connection, process.stdin, fn => { cleanup = fn })
  } else if (options.protocol === 'acp') {
    code = await forward(connection, process.stdin)
  } else {
    const detected = await peekStdioProtocol(process.stdin, peekAbort.signal)
    if (detected) {
      stopReplay = detected.stop
      try {
        code = detected.protocol === 'aap'
          ? await forwardAap(connection, detected.stream, fn => { cleanup = fn })
          : await forward(connection, detected.stream)
      } finally {
        detected.stop()
      }
    }
  }
  await connection.close().catch(() => undefined)
  process.exit(code)
}

main().catch((error: unknown) => fail(errorText(error)))
