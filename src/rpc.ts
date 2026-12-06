/**
 * The MeshCall service the plugin serves on its local Router, contract version 1
 * (see contract.ts): one duplex call carries one ACP connection's JSON-RPC
 * messages, unchanged, in both directions.
 */

import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { method, query, service, z, type DuplexChannel, type RpcContext } from 'meshcall'
import { CONTRACT_VERSION, PROTOCOL, RPC_SERVICE, type BridgeInfo } from './contract.js'

type Message = Record<string, unknown>

/** What the RPC layer needs from the plugin. */
export interface AcpServer {
  info(): BridgeInfo
  serve(stream: Stream, signal: AbortSignal): Promise<void>
}

const payload = z.looseObject({})
// Loose objects: later releases of this contract version may add fields.
const infoResponse = z.looseObject({
  protocol: z.literal(PROTOCOL), version: z.literal(CONTRACT_VERSION), acpProtocolVersion: z.int().min(0),
  bridgeVersion: z.string(), runtimeVersion: z.string().optional(), pid: z.int().min(0),
  connections: z.int().min(0), followed: z.int().min(0),
  interactions: z.looseObject({ approvals: z.boolean(), questions: z.boolean() }),
})

/** The duplex channel as an ACP SDK stream: input items are read, output items are sent. */
export function channelStream(channel: DuplexChannel<Message, Message>): Stream {
  const input = channel[Symbol.asyncIterator]()
  const readable = new ReadableStream<AnyMessage>({
    async pull(controller) {
      try {
        const next = await input.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value as AnyMessage)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() { await input.return?.() },
  })
  // Once the call has ended the client is gone: late messages are dropped
  // rather than rejected, because DSH treats an unhandled rejection as fatal.
  const writable = new WritableStream<AnyMessage>({
    async write(message) { await channel.send(message as Message).catch(() => undefined) },
    async close() { await channel.closeSend().catch(() => undefined) },
  })
  return { readable, writable }
}

@service(RPC_SERVICE, {
  targeted: true,
  description: 'Agent Client Protocol connections to the DeepSeek Harness this plugin runs in.',
})
export class AcpRpcService {
  constructor(private readonly server: AcpServer) {}

  @query({ description: 'Identify the bridge, the DSH it runs in and the ACP version it speaks.', request: payload, response: infoResponse })
  async info(_request: Message): Promise<z.input<typeof infoResponse>> {
    return this.server.info()
  }

  @method.duplex({
    description: 'One ACP connection: JSON-RPC messages in both directions until either side ends.',
    reason: 'ACP is bidirectional JSON-RPC: the agent sends permission and form requests while client requests are still running.',
    request: payload, inputItem: payload, outputItem: payload,
  })
  async connect(_request: Message, channel: DuplexChannel<Message, Message>, context: RpcContext): Promise<void> {
    await this.server.serve(channelStream(channel), context.signal)
  }
}
