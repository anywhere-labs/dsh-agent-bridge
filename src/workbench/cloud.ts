/** Owner-only carrier for the AA Web Mesh client. The Host never terminates device encryption. */
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { z } from 'zod'
import type { ConnectorSupervisor } from '../connector-supervisor.js'
import type { ConnectorManagementState } from '../management-contract.js'
import { connectorIdentity, controlBase } from './local.js'

export { controlBase }

const id = z.string().uuid()
const frame = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open'), url: z.string().url() }),
  z.object({ kind: z.literal('send'), id, data: z.string().max(16 * 1024 * 1024) }),
  z.object({ kind: z.literal('close'), id }),
])
const routers = z.object({ tokens: z.array(z.object({ router_url: z.string() })) })
const headers = { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

export function cloudTransport(connector: ConnectorSupervisor) {
  const sockets = new Map<string, WebSocket>()
  const endpoints = new Set<string>()
  let current = connectorIdentity(connector.snapshot())
  let epoch = 0
  const clear = () => {
    endpoints.clear()
    for (const socket of sockets.values()) socket.terminate()
    sockets.clear()
  }
  function sync() {
    const next = connectorIdentity(connector.snapshot())
    if (current !== next) {
      epoch += 1
      clear()
    }
    current = next
  }
  const unsubscribe = connector.onStateChanged(sync)

  // Only learn addresses from the configured service's successful router-token response.
  // No client-specified destinations, credentials in URLs, redirects or TLS downgrade.
  function discover(state: ConnectorManagementState, payload: unknown) {
    sync()
    const result = routers.safeParse(payload)
    const base = URL.parse(controlBase(state))
    if (!current || current !== connectorIdentity(state) || !result.success || !base) return
    endpoints.clear()
    for (const { router_url } of result.data.tokens) {
      const url = URL.parse(router_url)
      if (!url || url.username || url.password || url.hash || url.hostname !== base.hostname) continue
      if (url.protocol === 'https:') url.protocol = 'wss:'
      if (url.protocol === 'http:') url.protocol = 'ws:'
      if (url.protocol === 'wss:' || (url.protocol === 'ws:' && base.protocol === 'http:')) endpoints.add(url.href)
    }
  }

  function open(url: string, signal: AbortSignal, reqEpoch: number) {
    const key = randomUUID()
    const socket = new WebSocket(url, { handshakeTimeout: 9000, followRedirects: false, perMessageDeflate: false })
    sockets.set(key, socket)
    let cancelled = false
    const end = () => {
      sockets.delete(key)
      signal.removeEventListener('abort', end)
      socket.terminate()
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const emit = (item: object) => controller.enqueue(Buffer.from(JSON.stringify(item) + '\n'))
        socket.once('open', () => {
          if (reqEpoch !== epoch) { end(); return }
          if (sockets.has(key)) emit({ id: key })
        })
        socket.on('message', data => {
          if (reqEpoch !== epoch || !sockets.has(key)) return
          emit({ data: data.toString() })
          if ((controller.desiredSize ?? 0) <= 0) socket.pause()
        })
        // ws always follows an error with close. Do not forward URL or handshake diagnostics.
        socket.on('error', () => {})
        socket.once('close', (code, reason) => {
          signal.removeEventListener('abort', end)
          if (sockets.delete(key)) emit({ code, reason: reason.toString() })
          if (!cancelled) controller.close()
        })
        signal.addEventListener('abort', end, { once: true })
        if (signal.aborted || reqEpoch !== epoch) end()
      },
      pull() { if (socket.isPaused) socket.resume() },
      cancel() { cancelled = true; end() },
    })
    return new Response(body, { headers })
  }

  async function fetch(request: Request) {
    if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
    const result = frame.safeParse(await request.json().catch(() => null))
    if (!result.success) return new Response(null, { status: 400 })
    sync()
    if (!current) return new Response(null, { status: 503 })
    const reqEpoch = epoch
    const data = result.data
    if (data.kind === 'open') {
      const url = new URL(data.url).href
      if (!endpoints.has(url)) return new Response(null, { status: 403 })
      return open(url, request.signal, reqEpoch)
    }
    const socket = sockets.get(data.id)
    if (!socket) return new Response(null, { status: 404 })
    if (reqEpoch !== epoch) return new Response(null, { status: 409 })
    if (data.kind === 'close') socket.close(1000)
    else {
      if (socket.readyState !== WebSocket.OPEN) return new Response(null, { status: 409 })
      const ok = await new Promise<boolean>(resolve => socket.send(data.data, err => resolve(!err)))
      if (!ok) return new Response(null, { status: 502 })
    }
    // A Connector switch can terminate the socket while the write callback is pending.
    // Never turn that stale operation into a successful response.
    if (reqEpoch !== epoch) return new Response(null, { status: 409 })
    // Return 200 instead of 204: Electron's custom-protocol fetch reports 204 responses as net::ERR_ABORTED.
    return new Response('', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    })
  }

  return { discover, fetch, dispose() { unsubscribe(); clear() } }
}
