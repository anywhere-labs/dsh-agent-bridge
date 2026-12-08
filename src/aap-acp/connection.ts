/**
 * One ACP v1 server connection backed by an AAP v0.1 `AapClient`.
 * Adapts a Connector-hosted agent (`pi`, `claude`, `codex`, etc.) so any
 * ACP client can create, list, load, prompt, steer, fork,
 * rename, and delete sessions over stdio.
 */

import {
  agent as acpAgent, methods, PROTOCOL_VERSION, RequestError,
  type AgentConnection, type AnyMessage, type ClientCapabilities,
  type InitializeRequest, type InitializeResponse, type ListSessionsResponse,
  type SessionInfo, type SessionUpdate, type Stream,
} from '@agentclientprotocol/sdk'
import { isCapabilityAvailable, type AapClient } from '@anywhere-labs/aap'
import { once } from 'node:events'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { SET_SESSION_TITLE, parseSessionTitle } from '../acp/title.js'
import { silentLog, type Log } from '../host/log.js'
import { aapErrorToRequestError } from './convert.js'
import { AapAcpSession, type AapAcpClient } from './session.js'

const LIST_PAGE = 100
const PARSE_ERROR = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
const INVALID_REQUEST = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

async function directory(cwd: unknown): Promise<string> {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    throw RequestError.invalidParams(undefined, 'cwd 必须是绝对路径。')
  }
  try {
    const path = await realpath(cwd)
    if ((await stat(path)).isDirectory()) return path
  } catch { /* reported below */ }
  throw RequestError.invalidParams(undefined, `工作目录不存在或不是目录：${cwd}`)
}

async function canonical(path: string): Promise<string> {
  const real = await realpath(path).catch(() => resolve(path))
  return process.platform === 'win32' ? real.toLowerCase() : real
}

function steeringParams(raw: unknown): { sessionId: string; prompt: unknown[] } {
  const params = record(raw)
  if (typeof params.sessionId !== 'string' || !Array.isArray(params.prompt)) {
    throw RequestError.invalidParams(undefined, '插话需要 sessionId 和 prompt。')
  }
  return { sessionId: params.sessionId, prompt: params.prompt }
}

/**
 * Create a line-delimited JSON-RPC ACP `Stream` over Node `Readable` / `Writable` streams.
 * Handles backpressure and emits JSON-RPC parse/invalid-request errors on malformed lines.
 */
export function createStdioAcpStream(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Stream {
  const writeLine = async (line: string): Promise<void> => {
    if (!output.write(line)) {
      await once(output, 'drain')
    }
  }
  const lines = createInterface({ input, crlfDelay: Infinity })
  const iterator = lines[Symbol.asyncIterator]()

  return {
    readable: new ReadableStream<AnyMessage>({
      async pull(controller) {
        for (;;) {
          const next = await iterator.next()
          if (next.done) {
            controller.close()
            return
          }
          const line = next.value
          if (!line.trim()) continue
          let message: unknown
          try {
            message = JSON.parse(line)
          } catch {
            await writeLine(`${JSON.stringify(PARSE_ERROR)}\n`).catch(() => undefined)
            continue
          }
          if (message === null || typeof message !== 'object' || Array.isArray(message)) {
            await writeLine(`${JSON.stringify(INVALID_REQUEST)}\n`).catch(() => undefined)
            continue
          }
          controller.enqueue(message as AnyMessage)
          return
        }
      },
      cancel() {
        lines.close()
      },
    }),
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        await writeLine(`${JSON.stringify(message)}\n`)
      },
      close() {
        lines.close()
      },
      abort() {
        lines.close()
      },
    }),
  }
}

export interface AapAcpConnectionOptions {
  agentId: string
  version: string
  log?: Log
}

export class AapAcpConnection implements AapAcpClient {
  private readonly sessions = new Map<string, AapAcpSession>()
  private readonly log: Log
  private capabilities: ClientCapabilities = {}
  private connection: AgentConnection | undefined
  private closing: Promise<void> | undefined

  constructor(
    private readonly aap: AapClient,
    private readonly options: AapAcpConnectionOptions,
  ) {
    this.log = options.log ?? silentLog
  }

  get elicitation(): boolean {
    return Boolean(this.capabilities.elicitation?.form)
  }

  get booleanOptions(): boolean {
    return Boolean(record(record(record(this.capabilities).session).configOptions).boolean)
  }

  async serve(stream: Stream): Promise<void> {
    const guard = <T>(op: () => Promise<T>) => op().catch((error: unknown) => {
      throw aapErrorToRequestError(error)
    })

    const app = acpAgent({ name: `agents-anywhere-${this.options.agentId}` })
      .onRequest(methods.agent.initialize, ({ params }) => guard(() => this.initialize(params.clientCapabilities, params.clientInfo)))
      .onRequest(methods.agent.authenticate, async () => ({}))
      .onRequest(methods.agent.session.new, ({ params }) => guard(() => this.newSession(params.cwd, params.mcpServers)))
      .onRequest(methods.agent.session.load, ({ params }) => guard(async () => ({
        configOptions: await this.open(params.sessionId, params.cwd, params.mcpServers, true),
      })))
      .onRequest(methods.agent.session.resume, ({ params }) => guard(async () => ({
        configOptions: await this.open(params.sessionId, params.cwd, params.mcpServers, false),
      })))
      .onRequest(methods.agent.session.list, ({ params, signal }) => guard(() => this.list(params.cwd, params.cursor, signal)))
      .onRequest(SET_SESSION_TITLE, parseSessionTitle, ({ params }) => guard(() => this.setTitle(params.sessionId, params.title)))
      .onRequest(methods.agent.session.close, ({ params }) => guard(async () => {
        await this.closeSession(params.sessionId)
        return {}
      }))
      .onRequest(methods.agent.session.delete, ({ params }) => guard(async () => {
        await this.deleteSession(params.sessionId)
        return {}
      }))
      .onRequest(methods.agent.session.fork, ({ params }) => guard(() => this.fork(params.sessionId, params.cwd, params.mcpServers)))
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => guard(async () => ({
        configOptions: await this.session(params.sessionId).setConfig(params.configId, (params as Record<string, unknown>).value),
      })))
      .onRequest(methods.agent.session.prompt, ({ params, signal }) => guard(() => this.session(params.sessionId).prompt(params.prompt, signal)))
      .onRequest('_session/steering', steeringParams, ({ params }) => guard(() => this.session(params.sessionId).steer(params.prompt)))
      .onNotification(methods.agent.session.cancel, ({ params }) => {
        void this.sessions.get(params.sessionId)?.cancel().catch(error => this.log.debug('aap-acp: cancel failed', error))
      })

    const connection = app.connect(stream)
    this.connection = connection
    try {
      await connection.closed
    } catch (error) {
      this.log.debug('aap-acp: ACP connection closed with an error', error)
    }
    await this.close()
  }

  private ensureOpen(): void {
    if (this.closing) throw RequestError.internalError(undefined, 'ACP 连接已关闭。')
  }

  private async initialize(
    capabilities: ClientCapabilities | undefined,
    _clientInfo: InitializeRequest['clientInfo'],
  ): Promise<InitializeResponse> {
    this.capabilities = capabilities ?? {}
    const [{ agents }, inspected] = await Promise.all([
      this.aap.getAgents().catch(() => ({ agents: [] })),
      this.aap.inspectContext({ agent: this.options.agentId }).catch(() => undefined),
    ])
    const descriptor = agents.find(item => item.id === this.options.agentId)
    const image = inspected ? isCapabilityAvailable(inspected.capabilities.input_image) : true
    const audio = inspected ? isCapabilityAvailable(inspected.capabilities.input_audio) : false
    const promptQueueing = inspected ? isCapabilityAvailable(inspected.capabilities.queue) : true
    const steering = inspected ? isCapabilityAvailable(inspected.capabilities.steer) : true

    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: `agents-anywhere-${this.options.agentId}`,
        title: descriptor?.title ?? this.options.agentId,
        version: descriptor?.version ?? this.options.version,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image, audio, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, fork: {}, ...({ title: {} }) },
        ...(promptQueueing ? { _meta: { claudeCode: { promptQueueing: true } } } : {}),
      },
      authMethods: [],
      ...(steering ? { _meta: { steering: { supported: true } } } : {}),
    }
  }

  private noteIgnoredMcp(mcpServers: unknown): void {
    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      this.log.debug(`aap-acp: ignoring ${mcpServers.length} client MCP server declaration(s) over AAP`)
    }
  }

  private async newSession(cwd: unknown, mcpServers: unknown) {
    const path = await directory(cwd)
    this.noteIgnoredMcp(mcpServers)
    this.ensureOpen()

    const created = await this.aap.createSession({ agent: this.options.agentId, cwd: path })
    const session = new AapAcpSession(created.session.id, path, this.aap, this, this.log)
    this.sessions.set(session.id, session)
    try {
      const configOptions = await session.open(false)
      session.scheduleInitialSync()
      return { sessionId: session.id, configOptions }
    } catch (error) {
      if (this.sessions.get(session.id) === session) this.sessions.delete(session.id)
      await session.close()
      throw error
    }
  }

  private async open(sessionId: string, cwd: unknown, mcpServers: unknown, replay: boolean) {
    const path = await directory(cwd)
    this.noteIgnoredMcp(mcpServers)
    await this.closeSession(sessionId)
    this.ensureOpen()

    const session = new AapAcpSession(sessionId, path, this.aap, this, this.log)
    this.sessions.set(sessionId, session)
    try {
      const configOptions = await session.open(replay)
      session.scheduleInitialSync()
      return configOptions
    } catch (error) {
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
      await session.close()
      throw error
    }
  }

  private session(id: string): AapAcpSession {
    const session = this.sessions.get(id)
    if (!session || session.closed) throw RequestError.invalidParams(undefined, `未知的会话：${id}`)
    return session
  }

  private async list(cwd: unknown, cursor: unknown, signal: AbortSignal): Promise<ListSessionsResponse> {
    let filter: string | undefined
    if (cwd !== undefined && cwd !== null) {
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
        throw RequestError.invalidParams(undefined, 'cwd 必须是绝对路径。')
      }
      filter = await canonical(cwd)
    }
    const res = await this.aap.getSessions({
      agent: this.options.agentId,
      ...(filter ? { cwd: filter } : {}),
      ...(typeof cursor === 'string' && cursor ? { cursor } : {}),
      limit: LIST_PAGE,
    }, { signal })

    const sessions: SessionInfo[] = res.sessions.map(item => ({
      sessionId: item.id,
      cwd: item.cwd ?? filter ?? process.cwd(),
      updatedAt: item.updated_at,
      ...(item.title ? { title: item.title } : {}),
    }))
    return {
      sessions,
      ...(res.next_cursor ? { nextCursor: res.next_cursor } : {}),
    }
  }

  private async setTitle(sessionId: string, title: string): Promise<{ title: string }> {
    this.ensureOpen()
    const { session } = await this.aap.renameSession(sessionId, title)
    return { title: session.title }
  }

  private async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    await session?.close()
  }

  private async deleteSession(sessionId: string): Promise<void> {
    await this.closeSession(sessionId)
    await this.aap.deleteSession(sessionId)
  }

  private async fork(sessionId: string, cwd: unknown, mcpServers: unknown) {
    const path = await directory(cwd)
    this.noteIgnoredMcp(mcpServers)
    this.ensureOpen()
    const { session: forked } = await this.aap.forkSession({ session_id: sessionId })
    const configOptions = await this.open(forked.id, path, undefined, false)
    return { sessionId: forked.id, configOptions }
  }

  async update(sessionId: string, update: SessionUpdate): Promise<void> {
    if (!this.connection) return
    await this.connection.client.notify(methods.client.session.update, { sessionId, update })
  }

  async requestPermission(params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.connection) throw new Error('ACP connection is closed')
    return record(await this.connection.client.request(methods.client.session.requestPermission, params as never, {
      cancellationSignal: signal,
    }))
  }

  async elicit(params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.connection) throw new Error('ACP connection is closed')
    return record(await this.connection.client.request(methods.client.elicitation.create, params as never, {
      cancellationSignal: signal,
    }))
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      const sessions = [...this.sessions.values()]
      this.sessions.clear()
      await Promise.allSettled(sessions.map(session => session.close()))
      this.connection?.close()
    })()
  }
}
