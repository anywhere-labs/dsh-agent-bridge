/** AA is a self-contained Web client contribution. Its routes have the lifetime of the plugin. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { z } from 'zod'
import type { ConnectorSupervisor } from '../connector-supervisor.js'
import type { ConnectorManagementState } from '../management-contract.js'
import { connectorIdentity, localTransport, ready } from './local.js'
import { cloudTransport, controlBase } from './cloud.js'
import { CLOUD, CONTROL, PLATFORM, WORKBENCH } from './paths.js'

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.txt': 'text/x-component', '.json': 'application/json', '.woff2': 'font/woff2',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
}
const privateHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const dynamic = new Map([['devices', 1], ['orches', 1], ['sessions', 2]])

/** Next's desktop export emits one page per pattern. AA reads the real IDs from usePathname. */
export function assetPath(path: string): string | null {
  if (path === WORKBENCH + '.txt') return 'index.txt'
  if (path === WORKBENCH || path === WORKBENCH + '/') return 'index.html'
  if (!path.startsWith(WORKBENCH + '/')) return null
  let parts: string[]
  try {
    parts = path.slice(WORKBENCH.length + 1).split('/').map(decodeURIComponent)
  } catch { return null }
  if (parts.some(p => !p || p === '.' || p === '..' || /[\\/\0]/u.test(p))) return null
  const count = dynamic.get(parts[0]!) ?? 0
  if (count && parts.length > count && !parts[1]?.startsWith('__next.')) {
    // AA IDs such as "claude:ses_1" are URL parameters, never filenames.
    // Keep only a terminal payload suffix and validate the resulting static path.
    const suffix = parts.length === count + 1 ? parts[count]!.match(/\.(txt|html)$/u)?.[0] : ''
    parts.fill('_', 1, count + 1)
    parts[count] += suffix ?? ''
  }
  if (parts.some(p => /[:?#%]/u.test(p))) return null
  const name = parts.join('/')
  return extname(name) ? name : name + '.html'
}

export async function serveWorkbench(path: string, server: string) {
  try {
    const relative = assetPath(path)
    if (!relative || !mime[extname(relative)]) return new Response(null, { status: 404 })
    const file = relative === 'aa-platform.js'
      ? new URL('./aa-platform.iife.js', import.meta.url)
      : new URL('./workbench/' + relative.split('/').map(encodeURIComponent).join('/'), import.meta.url)
    const bytes = await readFile(file)
    const headers = new Headers(privateHeaders)
    headers.set('content-type', mime[extname(relative)]!)
    headers.set('referrer-policy', 'no-referrer')
    if (relative.startsWith('_next/static/')) headers.set('cache-control', 'private, max-age=31536000, immutable')
    if (!relative.endsWith('.html')) return new Response(new Uint8Array(bytes), { headers })
    // MeshCall uses Ajv at runtime, as in AA Desktop. Only the export's own script tags receive a nonce.
    const nonce = randomBytes(18).toString('base64')
    headers.set('content-security-policy', `frame-ancestors 'self'; base-uri 'none'; object-src 'none'; default-src 'self'; script-src 'self' 'nonce-${nonce}' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss: https: http:; worker-src 'self' blob:; frame-src 'self' blob:`)
    const script = '<script src="' + WORKBENCH + '/aa-platform.js" data-server="' + encodeURIComponent(server) + '"></script>'
    const html = bytes.toString().replace('<head>', '<head>' + script).replace(/<script\b/gu, '<script nonce="' + nonce + '"')
    return new Response(html, { headers })
  } catch {
    return new Response(null, { status: 404 })
  }
}

function snapshot(state: ConnectorManagementState) {
  const s = state.status
  return {
    ownership: state.ownership === 'delegated' ? 'attached' : state.ownership,
    status: s ? {
      pid: s.pid, host_mode: s.hostMode, connector_version: s.connectorVersion, logged_in: s.loggedIn,
      online: s.online, mode: s.mode, needs_enrollment_choice: s.needsEnrollmentChoice, server_url: s.serverUrl,
      user: s.user, device_id: s.deviceId, device_name: s.deviceName, connection: s.connection, last_error: s.lastError,
    } : null,
    pendingPairings: state.pairings.map(p => ({
      pairing_id: p.pairingId, status: p.status, client_label: p.clientLabel, platform: p.platform,
      sas_code: p.sasCode, expires_at: p.expiresAt,
    })),
    lastError: state.lastError ?? null, conflict: null, dataDir: '', controlUrl: controlBase(state),
  }
}

const action = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['state', 'tunnel', 'access', 'auth', 'login', 'poll', 'cancel', 'offline']) }),
  z.object({ action: z.literal('online'), mode: z.enum(['encrypted', 'normal']).optional() }),
  z.object({ action: z.literal('logout'), unbind: z.boolean().optional() }),
  z.object({ action: z.literal('pair'), id: z.string().min(1), decision: z.enum(['allow', 'approve', 'reject']), code: z.string().optional() }),
])

async function dispatch(c: ConnectorSupervisor, input: z.infer<typeof action>, local: ReturnType<typeof localTransport>) {
  switch (input.action) {
    case 'state': return snapshot(c.snapshot())
    case 'tunnel': return local.describe()
    case 'access': return c.workbenchAccess()
    case 'auth': return c.workbenchAuthStatus()
    case 'login': {
      const pending = (await c.loginStart()).pendingLogin
      if (!pending) throw new Error('Login did not start')
      return {
        server_url: pending.serverUrl, user_code: pending.userCode, verification_uri: pending.verificationUri,
        verification_uri_complete: pending.verificationUriComplete, expires_at: pending.expiresAt,
        access_level: pending.accessLevel, interval_seconds: 5,
      }
    }
    case 'poll': {
      const result = await c.loginPoll()
      return { status: result.status?.loggedIn ? 'approved' : result.pendingLogin ? 'pending' : 'none', auth: await c.workbenchAuthStatus() }
    }
    case 'cancel': await c.loginCancel(); return { cancelled: true }
    case 'online': return snapshot(await c.goOnline(input.mode)).status
    case 'offline': return snapshot(await c.goOffline()).status
    case 'logout': await c.logout(input.unbind); return { logged_out: true, unbound: !!input.unbind }
    case 'pair': await c.resolvePairing(input.id, input.decision, input.code); return { ok: true }
  }
}

const managedOnlyActions = new Set(['login', 'poll', 'cancel', 'online', 'offline', 'logout', 'pair'])

export async function platformRequest(c: ConnectorSupervisor, request: Request, local: ReturnType<typeof localTransport>): Promise<Response> {
  const headers = privateHeaders
  if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
  const input = action.safeParse(await request.json().catch(() => null))
  if (!input.success) return new Response(null, { status: 400 })
  if (!ready(c.snapshot())) return new Response(null, { status: 503, headers })
  try {
    return Response.json(await dispatch(c, input.data, local), { headers })
  } catch {
    const code = c.snapshot().ownership === 'delegated' && managedOnlyActions.has(input.data.action)
      ? 'delegated'
      : 'conflict'
    return Response.json({ code }, { status: 409, headers })
  }
}

const TOKENS_ANYWHERE_HOSTS = new Set(['tokens-anywhere.com', 'tokens-anywhere.cn'])

/** Relay only requests for this Connector's control plane (plus read-only Tokens Anywhere model listing).
 * Never send DSH credentials or follow redirects. */
export async function controlRequest(c: ConnectorSupervisor, request: Request, cloud?: ReturnType<typeof cloudTransport>): Promise<Response> {
  const state = c.snapshot()
  if (!ready(state)) return new Response(null, { status: 503 })
  const requestIdentity = connectorIdentity(state)
  let changed = false
  const abort = new AbortController()
  const abortOnRequest = () => abort.abort()
  request.signal.addEventListener('abort', abortOnRequest, { once: true })
  if (request.signal.aborted) abort.abort()
  const offState = typeof c.onStateChanged === 'function'
    ? c.onStateChanged(() => {
      if (connectorIdentity(c.snapshot()) !== requestIdentity) {
        changed = true
        abort.abort()
      }
    })
    : () => {}
  const method = request.headers.get('x-aa-method') ?? ''
  const target = URL.parse(request.headers.get('x-aa-target') ?? '')
  const base = URL.parse(controlBase(state) + '/')
  if (!target || target.username || target.password) {
    offState()
    request.signal.removeEventListener('abort', abortOnRequest)
    return new Response(null, { status: 403 })
  }
  const isControl = !!base && ['https:', 'http:'].includes(base.protocol)
    && target.origin === base.origin && target.pathname.startsWith(base.pathname)
    && ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
  const isTokensModels = target.protocol === 'https:' && !target.port
    && TOKENS_ANYWHERE_HOSTS.has(target.hostname) && target.pathname === '/v1/models' && method === 'GET'
  if (!isControl && !isTokensModels) {
    offState()
    request.signal.removeEventListener('abort', abortOnRequest)
    return new Response(null, { status: 403 })
  }
  const events = isControl && method === 'GET' && request.headers.get('accept') === 'text/event-stream'
  const headers = new Headers({ accept: events ? 'text/event-stream' : 'application/json' })
  const authorization = request.headers.get('x-aa-authorization')
  if (authorization?.startsWith('Bearer ')) headers.set('authorization', authorization)
  const type = request.headers.get('content-type')
  if (type) headers.set('content-type', type)
  try {
    const upstream = await fetch(target, {
      method, headers, redirect: 'error', signal: abort.signal,
      ...(method !== 'GET' ? { body: await request.arrayBuffer() } : {}),
    })
    if (changed || connectorIdentity(c.snapshot()) !== requestIdentity) {
      void upstream.body?.cancel().catch(() => {})
      return new Response(null, { status: 409, headers: privateHeaders })
    }
    if (cloud && isControl && upstream.ok && method === 'POST' && target.href === base!.href + 'auth/router-token') {
      cloud.discover(state, await upstream.clone().json())
    }
    const eventStream = events && upstream.headers.get('content-type')?.split(';')[0] === 'text/event-stream'
    return new Response(upstream.body, {
      status: upstream.status, headers: { ...privateHeaders, 'content-type': eventStream ? 'text/event-stream' : 'application/json' },
    })
  } catch {
    return new Response(null, { status: changed ? 409 : 502, headers: privateHeaders })
  } finally {
    offState()
    request.signal.removeEventListener('abort', abortOnRequest)
  }
}

export function installWorkbench(ctx: Context, connector: ConnectorSupervisor) {
  ctx.inject(['webServer', 'connection'], scope => {
    const local = localTransport(connector)
    const cloud = cloudTransport(connector)
    scope.effect(() => cloud.dispose, 'AA cloud transport')
    scope.effect(() => local.dispose, 'AA local business connection')
    // Next appends .txt to the base path itself on client navigation back to the home page.
    for (const route of [{ kind: 'prefix', path: WORKBENCH }, { kind: 'exact', path: WORKBENCH + '.txt' }] as const) {
      scope.effect(() => scope.webServer.register({
        ...route, auth: 'required',
        resource: async (request, peer) => {
          if (peer?.principal.kind !== 'owner') return new Response(null, { status: 403 })
          return serveWorkbench(new URL(request.url).pathname, controlBase(connector.snapshot()))
        },
      }), 'AA desktop export')
    }
    scope.connection.fetch.register({ path: PLATFORM, methods: ['POST'], requestBody: 'buffered',
      fetch: request => platformRequest(connector, request, local) })
    scope.connection.fetch.register({ path: PLATFORM + '/local', methods: ['POST'], requestBody: 'buffered', fetch: local.fetch })
    scope.connection.fetch.register({ path: CLOUD, methods: ['POST'], requestBody: 'buffered', fetch: cloud.fetch })
    scope.connection.fetch.register({ path: CONTROL, methods: ['POST'], requestBody: 'buffered',
      fetch: request => controlRequest(connector, request, cloud) })
  })
}
