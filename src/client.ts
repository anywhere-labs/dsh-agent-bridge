/**
 * Client for the plugin's local MeshCall Router, contract version 1 (see contract.ts),
 * published as `@agents-anywhere/dsh-agent-bridge/client`. It discovers a running DSH
 * that loaded the plugin, connects to its authenticated local MeshCall Router, verifies
 * its identity (`info.pid` and `instanceId`), and opens ACP or native AAP v0.1 clients.
 * It needs Node.js and meshcall only, not DSH; the stdio launcher is built on it.
 *
 * Every ACP connection behaves as one editor connection: when it ends, the
 * prompts it started that are still running are cancelled and its queued
 * messages are withdrawn. A DSH restart ends every connection, and the next
 * DSH serves a new Router endpoint: connect again, `initialize`, then `session/load`
 * or `session/resume` the session to continue it.
 */

import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { AapClient, AapError } from '@anywhere-labs/aap'
import { connectMeshCall } from '@anywhere-labs/aap/meshcall'
import {
  Mesh, Router, type CallOptions as MeshCallOptions, type DuplexCallOptions, type MeshCallRpc,
  type RpcDuplex, type RpcLogger, type RpcStream,
} from 'meshcall'
import { CONTRACT_VERSION, parseInfo, PROTOCOL, RPC_SERVICE, type AapEndpointInfo, type BridgeInfo } from './contract.js'
import { processAlive, readRecords, type EndpointRecord } from './endpoint.js'
import { defaultHome } from './paths.js'

export { AapError, CONTRACT_VERSION, defaultHome, PROTOCOL, RPC_SERVICE }
export type { AapClient, AapEndpointInfo, BridgeInfo, EndpointRecord }

/** One ACP JSON-RPC message as the RPC carries it: a JSON object, never rewritten. */
export type AcpMessage = Record<string, unknown>

/** One ACP connection as the raw duplex call. Read DSH's messages while sending, or DSH stops sending. */
export interface AcpCall extends AsyncIterable<AcpMessage> {
  /** Send one message to DSH; rejects once the connection has ended. */
  send(message: AcpMessage): Promise<void>
  /** Send nothing more; DSH then ends this ACP connection. */
  closeSend(): Promise<void>
  /** End this ACP connection at once. */
  cancel(): Promise<void>
}

/** `no-instance`: no running DSH (matching `instance`) loaded the plugin. `unreachable`: every candidate failed. */
export type DshBridgeErrorCode = 'no-instance' | 'unreachable'

/** Why one DSH instance was not used: its `info` identity did not match the record, or the RPC failed. */
export interface InstanceFailure {
  instanceId: string
  reason: 'mismatched' | 'error'
  error?: unknown
}

export class DshBridgeError extends Error {
  /** Instances tried, in order, for `unreachable`. */
  readonly failures: readonly InstanceFailure[]

  constructor(readonly code: DshBridgeErrorCode, message: string, failures: readonly InstanceFailure[] = [], options?: ErrorOptions) {
    super(message, options)
    this.name = 'DshBridgeError'
    this.failures = failures
  }
}

export interface FindOptions {
  /** Where the endpoint records are; `~/.agents-anywhere/dsh-agent-bridge` of the operating-system user by default. */
  home?: string
}

/** Endpoint records of running DSH processes that loaded the plugin, newest first. Records of other contract versions are skipped. */
export async function listInstances(options: FindOptions = {}): Promise<EndpointRecord[]> {
  return (await readRecords(options.home ?? defaultHome())).map(stored => stored.record).filter(record => processAlive(record.pid))
}

export interface ConnectOptions extends FindOptions {
  /** An instance ID or a prefix of it. Without it, the newest instance that answers and matches is used. */
  instance?: string
  /** Restrict a background launch to the selected Profile directory. */
  application?: import('./applications.js').Application
  strictApplication?: boolean
  profileDirectory?: string
  /** How long `info` may take per instance, in milliseconds; 5000 by default. */
  timeoutMs?: number
  /** MeshCall peer ID, for diagnostics. */
  peerId?: string
  /** MeshCall's background diagnostics. */
  logger?: RpcLogger
}

export interface DshConnection {
  /** The endpoint record of the DSH this connection reached. */
  readonly record: EndpointRecord
  /** What the plugin reported when the connection was made. */
  readonly info: BridgeInfo
  /** What the plugin reports now. */
  fetchInfo(): Promise<BridgeInfo>
  /** Open one ACP connection as a stream for the ACP SDK: `client(...).connect(connection.openAcpStream())`. */
  openAcpStream(): Stream
  /** Open one ACP connection as the raw duplex call. */
  openAcpCall(): AcpCall
  /**
   * Open an AAP v0.1 client over this connection's MeshCall Router transport.
   * Closing the returned AapClient does not close the shared DshConnection; call `DshConnection.close()` when done.
   */
  openAapClient(): AapClient
  /** Close the Mesh connection; every ACP connection opened through it ends. */
  close(): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 5_000

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * A raw ACP call as an ACP SDK stream. A send after the connection ended rejects, which ends the
 * SDK connection and fails its pending requests instead of leaving them waiting.
 */
export function acpStream(call: AcpCall): Stream {
  const output = call[Symbol.asyncIterator]()
  return {
    readable: new ReadableStream<AnyMessage>({
      async pull(controller) {
        let next: IteratorResult<AcpMessage>
        try { next = await output.next() } catch (error) { controller.error(error); return }
        if (next.done) controller.close()
        else controller.enqueue(next.value as AnyMessage)
      },
      async cancel() { await call.cancel().catch(() => undefined) },
    }),
    writable: new WritableStream<AnyMessage>({
      async write(message) { await call.send(message as AcpMessage) },
      async close() { await call.closeSend() },
      async abort() { await call.cancel().catch(() => undefined) },
    }),
  }
}

/** Non-owning MeshCallRpc view over a shared Mesh so `AapClient.close()` does not close the underlying connection. */
class SharedMeshCallRpc implements MeshCallRpc {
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
    // Intentionally a no-op: DshConnection.close() owns the underlying Mesh.
  }
}

class Connection implements DshConnection {
  constructor(readonly record: EndpointRecord, readonly info: BridgeInfo, private readonly mesh: Mesh, private readonly timeoutMs: number) {}

  async fetchInfo(): Promise<BridgeInfo> {
    return requireInfo(this.record, await this.mesh.unary<object, unknown>(RPC_SERVICE, 'info', {}, {
      instance: this.record.instance_id,
      timeoutMs: this.timeoutMs,
    }))
  }

  openAcpCall(): AcpCall {
    return this.mesh.duplex<object, AcpMessage, AcpMessage>(RPC_SERVICE, 'connect', {}, {
      instance: this.record.instance_id,
    })
  }

  openAcpStream(): Stream {
    return acpStream(this.openAcpCall())
  }

  openAapClient(): AapClient {
    return connectMeshCall(new SharedMeshCallRpc(this.mesh), { instance: this.record.instance_id })
  }

  async close(): Promise<void> {
    await this.mesh.close()
  }
}

function requireInfo(record: EndpointRecord, value: unknown): BridgeInfo {
  const info = parseInfo(value)
  if (!info) throw new Error(`Instance ${record.instance_id} answered info outside ${PROTOCOL} contract version ${CONTRACT_VERSION}.`)
  return info
}

/**
 * Connect to a running DSH via its local MeshCall Router: the newest instance first,
 * then older ones when it does not answer or its identity does not match its record.
 */
export async function connectDsh(options: ConnectOptions = {}): Promise<DshConnection> {
  const { orderedInstances } = await import('./applications.js')
  const candidates = await listInstances(options)
  const records = (options.application ? orderedInstances(candidates, options.application, options.strictApplication) : candidates)
    .filter(record => options.instance === undefined || record.instance_id.startsWith(options.instance))
    .filter(record => options.profileDirectory === undefined || record.profile_directory === options.profileDirectory)
  if (!records.length) {
    throw new DshBridgeError('no-instance', options.instance === undefined
      ? 'No running DSH has loaded @agents-anywhere/dsh-agent-bridge.'
      : `No running DSH instance matches ${options.instance}.`)
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const failures: InstanceFailure[] = []
  for (const record of records) {
    let mesh: Mesh | undefined
    try {
      // An endpoint belongs to one DSH process: once it is gone, connect again rather than wait for it.
      mesh = await Mesh.connect(new Router(record.router_url), {
        token: record.token,
        ...(options.peerId ? { peerId: options.peerId } : {}),
        retry: false,
        reconnect: { enabled: false },
        ...(options.logger ? { logger: options.logger } : {}),
      })
      const raw = await mesh.unary<object, unknown>(RPC_SERVICE, 'info', {}, {
        instance: record.instance_id,
        timeoutMs,
      })
      const info = parseInfo(raw)
      if (!info || info.pid !== record.pid || info.aap?.instanceId !== record.instance_id) {
        failures.push({ instanceId: record.instance_id, reason: 'mismatched' })
        await mesh.close().catch(() => undefined)
        continue
      }
      return new Connection(record, info, mesh, timeoutMs)
    } catch (error) {
      failures.push({ instanceId: record.instance_id, reason: 'error', error })
      await mesh?.close().catch(() => undefined)
    }
  }
  const summary = failures.map(failure => `${failure.instanceId}: ${failure.reason === 'mismatched'
    ? 'endpoint identity did not match its record' : describe(failure.error)}`).join('; ')
  throw new DshBridgeError('unreachable', `No running DSH could be used (${summary}).`, failures, { cause: failures.at(-1)?.error })
}
