/**
 * Client for a running local Agents Anywhere Connector (`connector-v3`) over its
 * loopback MeshCall Router (`~/.agents-anywhere/connector-v3/local-admin.json`).
 * Resolves the live business `instanceId`, exchanges the admin token for a
 * least-privilege business token (`aa.v3.LocalAdmin/issue_local_token`), and
 * exposes `aa.v3.Agents` management plus native AAP v0.1 (`AapClient`).
 */

import type { AapClient } from '@anywhere-labs/aap'
import { connectMeshCall } from '@anywhere-labs/aap/meshcall'
import {
  Mesh, Router, type CallOptions as MeshCallOptions, type DuplexCallOptions, type MeshCallRpc,
  type RpcDuplex, type RpcLogger, type RpcStream,
} from 'meshcall'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultConnectorDataDir } from './connector-settings.js'
import type { ConnectorAgentSummary } from './management-contract.js'

export type { ConnectorAgentSummary }

const LOCAL_ADMIN_SERVICE = 'aa.v3.LocalAdmin'
const AGENTS_SERVICE = 'aa.v3.Agents'
const BUSINESS_SCOPES = ['aap.v1.Agents', 'aap.v1.Sessions', 'aa.v3.Agents'] as const
const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_READY_TIMEOUT_MS = 30_000
const DEFAULT_POLL_MS = 250
const LOCAL_TOKEN_TTL_SECONDS = 86_400

interface LocalAdminDiscovery {
  v: 1
  pid?: number
  instance_nonce: string
  router_url: string
  admin_token: string
  connector_version?: string
}

interface RawLocalAdminStatus {
  pid: number
  connector_version?: string
  device_id?: string | null
}

interface RawLocalTunnelResponse {
  device_id: string
}

interface RawLocalTokenResponse {
  token: string
  router_url?: string
}

interface RawAgentInfo {
  agent_id: string
  name: string
  kind: 'builtin' | 'custom'
  protocol: 'acp' | 'aap'
  enabled: boolean
  status: 'disabled' | 'starting' | 'running' | 'error'
  sleeping: boolean
  installed: boolean
  program: string | null
  version: string | null
  last_error: string | null
  session_count: number
}

export type ConnectorConnectionErrorCode =
  | 'not-running'
  | 'unreachable'
  | 'agent-not-found'
  | 'agent-not-installed'
  | 'agent-disabled'
  | 'agent-error'

export class ConnectorConnectionError extends Error {
  constructor(
    readonly code: ConnectorConnectionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'ConnectorConnectionError'
  }
}

export interface ConnectorConnectOptions {
  /** Override Connector data directory (defaults to `~/.agents-anywhere/connector-v3`). */
  dataDir?: string
  /** Per-RPC timeout in milliseconds (defaults to 5000). */
  timeoutMs?: number
  /** Optional MeshCall peer ID for diagnostics. */
  peerId?: string
  /** Optional MeshCall logger. */
  logger?: RpcLogger
}

export interface ConnectorLocalConnection {
  readonly dataDir: string
  readonly routerUrl: string
  readonly instanceId: string
  readonly connectorVersion?: string | undefined
  openAapClient(): AapClient
  listAgents(refresh?: boolean): Promise<ConnectorAgentSummary[]>
  enableAgent(agentId: string): Promise<ConnectorAgentSummary>
  disableAgent(agentId: string): Promise<ConnectorAgentSummary>
  close(): Promise<void>
}

export interface EnsureAgentReadyOptions {
  /** Enable a disabled agent automatically before waiting for it to start (default `true`). */
  autoEnable?: boolean
  /** Maximum wait time for the agent to become `running`, in milliseconds (default 30000). */
  timeoutMs?: number
  /** Polling interval while waiting for `starting` -> `running`, in milliseconds (default 250). */
  pollMs?: number
  signal?: AbortSignal
}

/** Non-owning `MeshCallRpc` view over a shared `Mesh` so `AapClient.close()` does not tear down the parent connection. */
export class SharedMeshCallRpc implements MeshCallRpc {
  constructor(private readonly rpc: MeshCallRpc) {}

  unary<Request, Response>(service: string, method: string, request: Request, options?: MeshCallOptions): Promise<Response> {
    return this.rpc.unary<Request, Response>(service, method, request, options)
  }

  serverStream<Request, Item>(service: string, method: string, request: Request, options?: MeshCallOptions): RpcStream<Item> {
    return this.rpc.serverStream<Request, Item>(service, method, request, options)
  }

  clientStream<Request, Item, Response>(
    service: string,
    method: string,
    request: Request,
    items: AsyncIterable<Item>,
    options?: MeshCallOptions,
  ): Promise<Response> {
    return this.rpc.clientStream<Request, Item, Response>(service, method, request, items, options)
  }

  duplex<Request, InputItem, OutputItem>(
    service: string,
    method: string,
    request: Request,
    options?: DuplexCallOptions,
  ): RpcDuplex<InputItem, OutputItem> {
    if (!this.rpc.duplex) throw new Error('Underlying MeshCall client does not support duplex calls.')
    return this.rpc.duplex<Request, InputItem, OutputItem>(service, method, request, options)
  }

  withOptions(options: MeshCallOptions): this {
    return new SharedMeshCallRpc(this.rpc.withOptions(options)) as this
  }

  async close(): Promise<void> {
    // Intentionally a no-op: the parent connection owns the underlying Mesh.
  }
}

export function mapAgentInfo(raw: RawAgentInfo): ConnectorAgentSummary {
  return {
    agentId: raw.agent_id,
    name: raw.name,
    kind: raw.kind,
    protocol: raw.protocol,
    enabled: raw.enabled,
    status: raw.status,
    sleeping: raw.sleeping,
    installed: raw.installed,
    program: raw.program ?? null,
    version: raw.version ?? null,
    lastError: raw.last_error ?? null,
    sessionCount: raw.session_count ?? 0,
  }
}

async function readLocalAdminDiscovery(dataDir: string): Promise<LocalAdminDiscovery | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, 'local-admin.json'), 'utf8')) as Partial<LocalAdminDiscovery>
    if (
      raw
      && raw.v === 1
      && typeof raw.router_url === 'string' && raw.router_url.length > 0
      && typeof raw.admin_token === 'string' && raw.admin_token.length > 0
      && typeof raw.instance_nonce === 'string'
    ) {
      return raw as LocalAdminDiscovery
    }
  } catch {
    return undefined
  }
  return undefined
}

class ConnectorConnectionImpl implements ConnectorLocalConnection {
  constructor(
    readonly dataDir: string,
    readonly routerUrl: string,
    readonly instanceId: string,
    readonly connectorVersion: string | undefined,
    private readonly mesh: Mesh,
    private readonly timeoutMs: number,
  ) {}

  openAapClient(): AapClient {
    return connectMeshCall(new SharedMeshCallRpc(this.mesh), { instance: this.instanceId })
  }

  async listAgents(refresh = false): Promise<ConnectorAgentSummary[]> {
    const method = refresh ? 'refresh_scan' : 'list'
    const res = await this.mesh.unary<Record<string, never>, { agents: RawAgentInfo[] }>(
      AGENTS_SERVICE,
      method,
      {},
      { instance: this.instanceId, timeoutMs: this.timeoutMs },
    )
    return res.agents.map(mapAgentInfo)
  }

  async enableAgent(agentId: string): Promise<ConnectorAgentSummary> {
    const raw = await this.mesh.unary<{ agent_id: string }, RawAgentInfo>(
      AGENTS_SERVICE,
      'enable',
      { agent_id: agentId },
      { instance: this.instanceId, timeoutMs: this.timeoutMs },
    )
    return mapAgentInfo(raw)
  }

  async disableAgent(agentId: string): Promise<ConnectorAgentSummary> {
    const raw = await this.mesh.unary<{ agent_id: string }, RawAgentInfo>(
      AGENTS_SERVICE,
      'disable',
      { agent_id: agentId },
      { instance: this.instanceId, timeoutMs: this.timeoutMs },
    )
    return mapAgentInfo(raw)
  }

  async close(): Promise<void> {
    await this.mesh.close()
  }
}

/**
 * Connect to a running local Agents Anywhere Connector via its `local-admin.json` discovery file.
 * Resolves the live business `instanceId` and exchanges the admin token for a scoped business token.
 */
export async function connectConnector(options: ConnectorConnectOptions = {}): Promise<ConnectorLocalConnection> {
  const dataDir = options.dataDir?.trim() || defaultConnectorDataDir()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const discovery = await readLocalAdminDiscovery(dataDir)
  if (!discovery) {
    throw new ConnectorConnectionError('not-running', `Connector discovery file not found in ${dataDir}`)
  }

  let adminMesh: Mesh | undefined
  let status: RawLocalAdminStatus
  let tunnel: RawLocalTunnelResponse
  let issued: RawLocalTokenResponse
  try {
    adminMesh = await Mesh.connect(new Router(discovery.router_url), {
      token: discovery.admin_token,
      ...(options.peerId ? { peerId: `${options.peerId}-admin` } : {}),
      retry: false,
      reconnect: { enabled: false },
      ...(options.logger ? { logger: options.logger } : {}),
    })
    status = await adminMesh.unary<Record<string, never>, RawLocalAdminStatus>(
      LOCAL_ADMIN_SERVICE,
      'status',
      {},
      { timeoutMs },
    )
    tunnel = await adminMesh.unary<{ scopes: string[]; ttl_seconds: number; principal: string }, RawLocalTunnelResponse>(
      LOCAL_ADMIN_SERVICE,
      'open_local_tunnel',
      { scopes: [...BUSINESS_SCOPES], ttl_seconds: 300, principal: 'dsh-agent-bridge' },
      { timeoutMs },
    )
    issued = await adminMesh.unary<{ scopes: string[]; ttl_seconds: number; principal: string }, RawLocalTokenResponse>(
      LOCAL_ADMIN_SERVICE,
      'issue_local_token',
      { scopes: [...BUSINESS_SCOPES], ttl_seconds: LOCAL_TOKEN_TTL_SECONDS, principal: 'dsh-agent-bridge' },
      { timeoutMs },
    )
  } catch (error) {
    throw new ConnectorConnectionError(
      'unreachable',
      `Failed to connect to local Connector at ${discovery.router_url}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  } finally {
    await adminMesh?.close().catch(() => undefined)
  }

  const instanceId = tunnel.device_id
  if (!instanceId) {
    throw new ConnectorConnectionError('unreachable', 'Connector did not report a live instance device_id')
  }
  const routerUrl = issued.router_url || discovery.router_url
  let businessMesh: Mesh | undefined
  try {
    businessMesh = await Mesh.connect(new Router(routerUrl), {
      token: issued.token,
      ...(options.peerId ? { peerId: options.peerId } : {}),
      retry: false,
      reconnect: { enabled: false },
      ...(options.logger ? { logger: options.logger } : {}),
    })
  } catch (error) {
    await businessMesh?.close().catch(() => undefined)
    throw new ConnectorConnectionError(
      'unreachable',
      `Failed to open Connector business mesh at ${routerUrl}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  return new ConnectorConnectionImpl(
    dataDir,
    routerUrl,
    instanceId,
    status.connector_version ?? discovery.connector_version,
    businessMesh,
    timeoutMs,
  )
}

/**
 * Ensure the requested agent exists, is installed, is enabled (unless `autoEnable: false`),
 * and reaches `running` state before opening sessions against it.
 */
export async function ensureAgentReady(
  conn: ConnectorLocalConnection,
  agentId: string,
  options: EnsureAgentReadyOptions = {},
): Promise<ConnectorAgentSummary> {
  const autoEnable = options.autoEnable ?? true
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS

  const findAgent = (agents: readonly ConnectorAgentSummary[]) => agents.find(agent => agent.agentId === agentId)

  let agents = await conn.listAgents()
  let agent = findAgent(agents)
  if (!agent) {
    const available = agents.filter(item => item.installed || item.enabled).map(item => item.agentId)
    const hint = available.length > 0 ? `（可用 Agent：${available.join('、')}）` : ''
    throw new ConnectorConnectionError('agent-not-found', `Connector 中未找到 Agent "${agentId}"${hint}。`)
  }
  if (!agent.installed && agent.kind === 'builtin') {
    throw new ConnectorConnectionError('agent-not-installed', `Agent "${agent.name}" (${agentId}) 尚未安装在本机。`)
  }
  if (!agent.enabled) {
    if (!autoEnable) {
      throw new ConnectorConnectionError('agent-disabled', `Agent "${agent.name}" (${agentId}) 当前已禁用。`)
    }
    agent = await conn.enableAgent(agentId)
  }

  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'running') {
    if (agent.status === 'error') {
      throw new ConnectorConnectionError(
        'agent-error',
        agent.lastError || `Agent "${agent.name}" (${agentId}) 启动失败。`,
      )
    }
    if (!agent.enabled) {
      throw new ConnectorConnectionError('agent-disabled', `Agent "${agent.name}" (${agentId}) 已被禁用。`)
    }
    if (Date.now() >= deadline) {
      throw new ConnectorConnectionError(
        'agent-error',
        `等待 Agent "${agent.name}" (${agentId}) 就绪超时（当前状态：${agent.status}）。`,
      )
    }
    options.signal?.throwIfAborted()
    await delay(pollMs, undefined, options.signal ? { signal: options.signal } : undefined)
    agents = await conn.listAgents()
    agent = findAgent(agents)
    if (!agent) {
      throw new ConnectorConnectionError('agent-not-found', `Agent "${agentId}" 已从 Connector 中移除。`)
    }
  }
  return agent
}
