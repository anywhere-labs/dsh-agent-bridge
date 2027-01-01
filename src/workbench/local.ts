import { Mesh, MeshCallError, Router, type RpcDuplex } from 'meshcall'
import { z } from 'zod'
import type { ConnectorSupervisor } from '../connector-supervisor.js'
import type { ConnectorManagementState } from '../management-contract.js'

export function ready(state: ConnectorManagementState) {
  return state.settings.enabled && (state.ownership === 'managed'
    || (state.ownership === 'delegated' && state.desktop?.status !== 'installed' && !!state.status))
}

export function controlBase(state: ConnectorManagementState) {
  return (state.status?.serverUrl || state.settings.serverUrl || state.defaultServerUrl || '').replace(/\/+$/u, '')
}

/** Shared Connector identity across local and cloud transports so any account, device, server, or PID switch drops stale handles. */
export function connectorIdentity(state: ConnectorManagementState) {
  return ready(state)
    ? JSON.stringify([controlBase(state), state.ownership, state.status?.pid, state.status?.startedAt, state.status?.deviceId, state.status?.user?.id])
    : ''
}

// Mirror AA's local business contract. The Connector further constrains the tunnel itself.
const service = z.enum([
  'aap.v1.Agents', 'aap.v1.Sessions', 'aa.v3.Agents', 'aa.v3.Device',
  'aa.v3.Terminals', 'aa.v3.Logs', 'aa.v3.Previews',
])
const call = z.object({
  device: z.string(), service, method: z.string().regex(/^[a-zA-Z0-9_]+$/u), params: z.unknown(),
  timeoutMs: z.number().optional(), idleTimeoutMs: z.number().optional(),
  idempotencyKey: z.string().optional(), metadata: z.record(z.string(), z.string()).optional(),
})
const id = z.string().uuid()
const message = z.discriminatedUnion('kind', [
  call.extend({ kind: z.literal('unary') }),
  call.extend({ kind: z.literal('upload'), items: z.array(z.unknown()) }),
  call.extend({ kind: z.enum(['stream', 'duplex']), id }),
  z.object({ kind: z.literal('send'), id, item: z.unknown() }),
  z.object({ kind: z.literal('end'), id }),
])

const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
function failure(err: unknown) {
  if (!(err instanceof MeshCallError)) return { error: { code: 'unavailable', message: 'Local Connector unavailable' } }
  return { error: { code: err.code, message: err.message, details: err.details, retryable: err.retryable } }
}

async function open(connector: ConnectorSupervisor) {
  const first = await connector.workbenchTunnel()
  let initial = true
  const mesh = await Mesh.connect(new Router(first.routerUrl), {
    tunnel: async () => {
      if (initial) { initial = false; return first.credential }
      const next = await connector.workbenchTunnel()
      if (first.deviceId !== next.deviceId || first.routerUrl !== next.routerUrl) throw new Error('Connector changed')
      return next.credential
    },
  })
  return { mesh, deviceId: first.deviceId, expiresAt: first.expiresAt }
}

/** One authenticated Mesh per plugin. No local tunnel credentials are sent to Web clients. */
export function localTransport(connector: ConnectorSupervisor) {
  let pending: ReturnType<typeof open> | undefined
  const terminals = new Map<string, RpcDuplex<unknown, unknown>>()
  let identity = ''
  let epoch = 0
  const close = async () => {
    const active = pending
    pending = undefined
    const activeTerminals = [...terminals.values()]
    terminals.clear()
    for (const channel of activeTerminals) void channel.cancel().catch(() => {})
    await active?.then(({ mesh }) => mesh.close()).catch(() => {})
  }
  const sync = () => {
    const key = connectorIdentity(connector.snapshot())
    if (identity !== key) {
      epoch += 1
      void close()
    }
    identity = key
  }
  const unsubscribe = connector.onStateChanged(sync)
  async function acquire() {
    sync()
    if (!identity) throw new Error('Connector unavailable')
    const reqEpoch = epoch
    const job = pending ??= open(connector)
    try {
      const result = await job
      if (job !== pending || reqEpoch !== epoch) throw new Error('Connector changed')
      return { ...result, epoch: reqEpoch }
    } catch (err) {
      if (job === pending) pending = undefined
      throw err
    }
  }
  async function fetch(request: Request) {
    if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
    const result = message.safeParse(await request.json().catch(() => null))
    if (!result.success) return new Response(null, { status: 400 })
    const data = result.data
    try {
      const { mesh, deviceId, epoch: reqEpoch } = await acquire()
      if (data.kind === 'send' || data.kind === 'end') {
        const channel = terminals.get(data.id)
        if (!channel || reqEpoch !== epoch) return new Response(null, { status: 404 })
        if (data.kind === 'send') await channel.send(data.item)
        else await channel.closeSend()
        // Connector identity may change while MeshCall is awaiting the write. Do not
        // report success for a channel that was invalidated during the operation.
        if (reqEpoch !== epoch) return new Response(null, { status: 409 })
        // Return 200 instead of 204: Electron's custom-protocol fetch reports 204 responses as net::ERR_ABORTED.
        return new Response('', { status: 200, headers: { ...headers, 'content-type': 'text/plain' } })
      }
      if (deviceId !== data.device) return new Response(null, { status: 403 })
      const options = {
        instance: deviceId, signal: request.signal,
        ...(data.metadata && { metadata: data.metadata }),
        ...(data.idempotencyKey && { idempotencyKey: data.idempotencyKey }),
        ...(data.timeoutMs !== undefined && { timeoutMs: data.timeoutMs }),
        ...(data.idleTimeoutMs !== undefined && { idleTimeoutMs: data.idleTimeoutMs }),
      }
      const { service, method, params } = data
      if (data.kind === 'unary' || data.kind === 'upload') {
        const value = data.kind === 'unary'
          ? await mesh.unary(service, method, params, options)
          : await mesh.clientStream(service, method, params, (async function* () { yield* data.items })(), options)
        if (reqEpoch !== epoch) throw new Error('Connector changed')
        return Response.json({ value }, { headers })
      }
      if (reqEpoch !== epoch) throw new Error('Connector changed')
      if (terminals.has(data.id)) return new Response(null, { status: 409 })
      const duplex = data.kind === 'duplex' ? mesh.duplex(service, method, params, options) : undefined
      if (duplex) terminals.set(data.id, duplex)
      const stream = duplex ?? mesh.serverStream(service, method, params, options)
      const finish = () => { if (duplex && terminals.get(data.id) === duplex) terminals.delete(data.id) }
      const encode = (item: object) => Buffer.from(JSON.stringify(item) + '\n')
      const body = new ReadableStream({
        // Flush headers before the first terminal input.
        start(controller) { controller.enqueue(Buffer.from('\n')) },
        async pull(controller) {
          try {
            if (reqEpoch !== epoch) throw new Error('Connector changed')
            const item = await stream.next()
            if (!item.done && reqEpoch === epoch) { controller.enqueue(encode({ value: item.value })); return }
          } catch (err) {
            if (!request.signal.aborted && reqEpoch === epoch) controller.enqueue(encode(failure(err)))
          }
          finish()
          controller.close()
        },
        async cancel() { finish(); await stream.cancel().catch(() => {}) },
      })
      return new Response(body, { headers: { ...headers, 'content-type': 'application/x-ndjson' } })
    } catch (err) {
      if (data.kind === 'send' || data.kind === 'end') return new Response(null, { status: 409 })
      return Response.json(failure(err), { headers })
    }
  }
  return {
    fetch,
    async describe() {
      const { deviceId, expiresAt } = await acquire()
      return { deviceId, expiresAt }
    },
    async dispose() { unsubscribe(); await close() },
  }
}
