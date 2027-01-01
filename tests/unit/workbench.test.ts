import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { Mesh } from 'meshcall'
import type { ConnectorSupervisor } from '../../src/connector-supervisor.js'
import { assetPath, controlRequest, platformRequest } from '../../src/workbench/host.js'
import { localTransport } from '../../src/workbench/local.js'
import { CONTROL, WORKBENCH } from '../../src/workbench/paths.js'

test('AA desktop export maps device, Orches, and session RSC requests to static pages', () => {
  assert.equal(assetPath(WORKBENCH), 'index.html')
  assert.equal(assetPath(WORKBENCH + '.txt'), 'index.txt')
  assert.equal(assetPath(WORKBENCH + '.txt/other'), null)
  assert.equal(assetPath(WORKBENCH + '/sessions/this-machine/session-1.txt'), 'sessions/_/_.txt')
  assert.equal(assetPath(WORKBENCH + '/sessions/device/session/__next._tree.txt'), 'sessions/_/_/__next._tree.txt')
  assert.equal(assetPath(WORKBENCH + '/devices/computer'), 'devices/_.html')
  assert.equal(assetPath(WORKBENCH + '/orches/conv-1'), 'orches/_.html')
  assert.equal(assetPath(WORKBENCH + '/_next/chunks/%5Bid%5D.js'), '_next/chunks/[id].js')
  assert.equal(assetPath(WORKBENCH + '/%2e%2e/index.js'), null)
  assert.equal(assetPath(WORKBENCH + '/a%2fb.js'), null)
  assert.equal(assetPath('/etc/hosts'), null)
})

test('AA session IDs are opaque on initial navigation, Next prefetch and reload', () => {
  for (const id of ['claude%3Ases_mock_1', 'codex:ses_mock_2', 'dsh%3Afoo%2520bar']) {
    const route = WORKBENCH + '/sessions/dev%3A1/' + id
    assert.equal(assetPath(route), 'sessions/_/_.html')
    assert.equal(assetPath(route + '.txt'), 'sessions/_/_.txt')
    assert.equal(assetPath(route + '/__next._full.txt'), 'sessions/_/_/__next._full.txt')
  }
  assert.equal(assetPath(WORKBENCH + '/sessions/one/%2e%2e'), null)
  assert.equal(assetPath(WORKBENCH + '/sessions/one/id/extra%3Adata.txt'), null)
  assert.equal(assetPath(WORKBENCH + '/_next/static/chunks/chunk%3A1.js'), null)
})

test('delegated AA observes the same switch, account and control server without exposing admin state', async () => {
  const state = {
    settings: { enabled: true, serverUrl: '' }, ownership: 'delegated', pairings: [],
    status: { pid: 42, serverUrl: 'https://control.example/api/control', loggedIn: true, user: { id: 'fixture' } },
    dataDir: '/private',
  }
  const supervisor = { snapshot: () => state, onStateChanged: () => () => {} } as unknown as ConnectorSupervisor
  const local = localTransport(supervisor)
  const read = () => platformRequest(supervisor, new Request('http://localhost', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'state' }),
  }), local)
  try {
    const response = await read()
    const snapshot = await response.json() as { ownership: string; status: { logged_in: boolean }; controlUrl: string }
    assert.equal(snapshot.ownership, 'attached')
    assert.equal(snapshot.status.logged_in, true)
    assert.equal(snapshot.controlUrl, state.status.serverUrl)
    assert.equal(JSON.stringify(snapshot).includes('/private'), false)
    state.settings.enabled = false
    assert.equal((await read()).status, 503)
  } finally {
    await local.dispose()
  }
})

test('control transport pins its destination, filters DSH headers and rejects redirects', async () => {
  let calls = 0
  const server = createServer((req, res) => {
    calls++
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.authorization, 'Bearer example')
    assert.equal(req.headers['x-dsh-test'], undefined)
    if (req.url === '/control/drive/transfers/events') {
      assert.equal(req.headers.accept, 'text/event-stream')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end('data: {}\n\n')
      return
    }
    if (req.url === '/control/redirect') res.writeHead(302, { location: '/control/other' })
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = 'http://127.0.0.1:' + address.port + '/control'
    const c = { snapshot: () => ({ ownership: 'managed', settings: { enabled: true, serverUrl: base } }) } as ConnectorSupervisor
    const send = (target: string, accept = 'application/json') => controlRequest(c, new Request('http://localhost' + CONTROL, {
      method: 'POST', headers: {
        accept, 'x-aa-target': target, 'x-aa-method': 'GET', 'x-aa-authorization': 'Bearer example',
        cookie: 'test', authorization: 'Bearer dsh', 'x-dsh-test': 'private',
      },
    }))
    assert.equal((await send(base + '/account')).status, 200)
    assert.equal((await send(base + '/redirect')).status, 502)
    assert.equal((await send(base + '/../../other')).status, 403)
    assert.equal((await send('https://example.com/control/other')).status, 403)
    const stream = await send(base + '/drive/transfers/events', 'text/event-stream')
    assert.equal(stream.headers.get('content-type'), 'text/event-stream')
    assert.equal(await stream.text(), 'data: {}\n\n')
    assert.equal(calls, 3)
  } finally {
    server.close()
  }
})

test('control transport allows read-only HTTPS GET /v1/models on tokens-anywhere.com/.cn and blocks all other methods or paths', async t => {
  const seen: Array<{ href: string; method: string; auth: string | null }> = []
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    seen.push({ href: String(url), method: init?.method ?? 'GET', auth: headers.get('authorization') })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const c = { snapshot: () => ({ ownership: 'managed', settings: { enabled: true, serverUrl: 'https://v3.agents-anywhere.com/api/control' } }) } as ConnectorSupervisor
  const send = (target: string, method = 'GET') => controlRequest(c, new Request('http://localhost' + CONTROL, {
    method: 'POST', headers: {
      'x-aa-target': target, 'x-aa-method': method, 'x-aa-authorization': 'Bearer tok_123',
      cookie: 'dsh-secret', authorization: 'Bearer dsh-secret',
    },
  }))
  assert.equal((await send('https://tokens-anywhere.com/v1/models?protocol=any')).status, 200)
  assert.equal((await send('https://tokens-anywhere.cn/v1/models')).status, 200)
  assert.equal((await send('https://tokens-anywhere.com/v1/models', 'POST')).status, 403)
  assert.equal((await send('https://tokens-anywhere.com/v1/chat/completions')).status, 403)
  assert.equal((await send('http://tokens-anywhere.com/v1/models')).status, 403)
  assert.equal((await send('https://tokens-anywhere.com:8443/v1/models')).status, 403)
  assert.equal((await send('https://evil.tokens-anywhere.com/v1/models')).status, 403)
  assert.deepEqual(seen, [
    { href: 'https://tokens-anywhere.com/v1/models?protocol=any', method: 'GET', auth: 'Bearer tok_123' },
    { href: 'https://tokens-anywhere.cn/v1/models', method: 'GET', auth: 'Bearer tok_123' },
  ])
})

test('localTransport duplex send and end return HTTP 200 instead of 204 for Electron custom protocol compatibility', async t => {
  const sent: unknown[] = []
  let closedSend = false
  let finishStream!: () => void
  const donePromise = new Promise<void>(resolve => { finishStream = resolve })
  const fakeMesh = {
    duplex: () => ({
      async send(item: unknown) { sent.push(item) },
      async closeSend() { closedSend = true; finishStream() },
      async next() { await donePromise; return { done: true as const, value: undefined } },
      async cancel() { finishStream() },
    }),
    close: async () => {},
  }
  t.mock.method(Mesh, 'connect', async () => fakeMesh as unknown as Mesh)
  const supervisor = {
    snapshot: () => ({
      ownership: 'managed',
      defaultServerUrl: 'https://v3.agents-anywhere.com/api/control',
      settings: { enabled: true, serverUrl: '' },
      status: { pid: 9, deviceId: 'dev-1', user: { id: 'u-1' } },
    }),
    onStateChanged: () => () => {},
    workbenchTunnel: async () => ({
      routerUrl: 'ws://127.0.0.1:1',
      credential: 'cred',
      deviceId: 'dev-1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  } as unknown as ConnectorSupervisor
  const local = localTransport(supervisor)
  const id = '11111111-1111-4111-8111-111111111111'
  try {
    const duplexRes = await local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'duplex', id, device: 'dev-1', service: 'aa.v3.Terminals', method: 'attach', params: {} }),
    }))
    assert.equal(duplexRes.status, 200)
    const sendRes = await local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'send', id, item: { data: 'ls\n' } }),
    }))
    assert.equal(sendRes.status, 200)
    const endRes = await local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'end', id }),
    }))
    assert.equal(endRes.status, 200)
    assert.deepEqual(sent, [{ data: 'ls\n' }])
    assert.equal(closedSend, true)
    await duplexRes.body?.cancel()
  } finally {
    await local.dispose()
  }
})

test('localTransport cancels active duplex terminals and rejects stale in-flight calls when connector identity changes', async t => {
  let cancelled = false
  let resolveUnary!: (val: unknown) => void
  const unaryDone = new Promise(resolve => { resolveUnary = resolve })
  const fakeMesh = {
    unary: () => unaryDone,
    duplex: () => ({
      async send() {},
      async closeSend() {},
      async next() { return new Promise<{ done: true; value: undefined }>(() => {}) },
      async cancel() { cancelled = true },
    }),
    close: async () => {},
  }
  t.mock.method(Mesh, 'connect', async () => fakeMesh as unknown as Mesh)
  let onChanged = () => {}
  const state = {
    ownership: 'managed',
    defaultServerUrl: 'https://v3.agents-anywhere.com/api/control',
    settings: { enabled: true, serverUrl: '' },
    status: { pid: 9, startedAt: 't1', deviceId: 'dev-1', user: { id: 'u-1' } },
  }
  const supervisor = {
    snapshot: () => state,
    onStateChanged: (fn: () => void) => { onChanged = fn; return () => {} },
    workbenchTunnel: async () => ({
      routerUrl: 'ws://127.0.0.1:1',
      credential: 'cred',
      deviceId: state.status.deviceId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  } as unknown as ConnectorSupervisor
  const local = localTransport(supervisor)
  const id = '22222222-2222-4222-8222-222222222222'
  try {
    const duplexRes = await local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'duplex', id, device: 'dev-1', service: 'aa.v3.Terminals', method: 'attach', params: {} }),
    }))
    const inFlightUnary = local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'unary', device: 'dev-1', service: 'aa.v3.Agents', method: 'list', params: {} }),
    }))
    await new Promise(r => setTimeout(r, 10))
    // Simulate Connector restart / account switch while terminal + unary call are active.
    state.status = { pid: 9, startedAt: 't2', deviceId: 'dev-1', user: { id: 'u-2' } }
    onChanged()
    resolveUnary({ agents: ['stale'] })
    const unaryPayload = await (await inFlightUnary).json() as { error?: { code: string } }
    assert.equal(cancelled, true)
    assert.equal(unaryPayload.error?.code, 'unavailable')
    await duplexRes.body?.cancel()
  } finally {
    await local.dispose()
  }
})

test('localTransport rejects a duplex write that finishes after Connector identity changes', async t => {
  let cancelled = false
  let resolveSend!: () => void
  const sendDone = new Promise<void>(resolve => { resolveSend = resolve })
  const fakeMesh = {
    duplex: () => ({
      async send() { await sendDone },
      async closeSend() {},
      async next() { return new Promise<{ done: true; value: undefined }>(() => {}) },
      async cancel() { cancelled = true },
    }),
    close: async () => {},
  }
  t.mock.method(Mesh, 'connect', async () => fakeMesh as unknown as Mesh)
  let onChanged = () => {}
  const state = {
    ownership: 'managed',
    defaultServerUrl: 'https://v3.agents-anywhere.com/api/control',
    settings: { enabled: true, serverUrl: '' },
    status: { pid: 9, startedAt: 't1', deviceId: 'dev-1', user: { id: 'u-1' } },
  }
  const supervisor = {
    snapshot: () => state,
    onStateChanged: (fn: () => void) => { onChanged = fn; return () => {} },
    workbenchTunnel: async () => ({
      routerUrl: 'ws://127.0.0.1:1', credential: 'cred', deviceId: state.status.deviceId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  } as unknown as ConnectorSupervisor
  const local = localTransport(supervisor)
  const id = '33333333-3333-4333-8333-333333333333'
  try {
    const duplexRes = await local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'duplex', id, device: 'dev-1', service: 'aa.v3.Terminals', method: 'attach', params: {} }),
    }))
    const send = local.fetch(new Request('http://localhost/local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'send', id, item: { data: 'whoami\n' } }),
    }))
    await new Promise(resolve => setTimeout(resolve, 10))
    state.status = { ...state.status, user: { id: 'u-2' }, startedAt: 't2' }
    onChanged()
    resolveSend()
    assert.equal((await send).status, 409)
    assert.equal(cancelled, true)
    await duplexRes.body?.cancel()
  } finally {
    await local.dispose()
  }
})

test('controlRequest aborts and drops an in-flight request after Connector identity changes', async t => {
  let rejectFetch!: (error: unknown) => void
  t.mock.method(globalThis, 'fetch', async (_url: URL | string, init?: RequestInit) => {
    init?.signal?.addEventListener('abort', () => rejectFetch(new DOMException('Aborted', 'AbortError')), { once: true })
    return await new Promise<Response>((_resolve, reject) => { rejectFetch = reject })
  })
  const listeners = new Set<() => void>()
  const state = {
    ownership: 'managed',
    defaultServerUrl: 'https://v3.agents-anywhere.com/api/control',
    settings: { enabled: true, serverUrl: '' },
    status: { pid: 9, startedAt: 't1', serverUrl: 'https://v3.agents-anywhere.com/api/control', deviceId: 'dev-1', user: { id: 'u-1' } },
  }
  const supervisor = {
    snapshot: () => state,
    onStateChanged: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
  } as unknown as ConnectorSupervisor
  const pending = controlRequest(supervisor, new Request('http://localhost/control', {
    method: 'POST', headers: {
      'x-aa-target': 'https://v3.agents-anywhere.com/api/control/sessions',
      'x-aa-method': 'POST', 'content-type': 'application/json',
    }, body: '{}',
  }))
  await new Promise(resolve => setTimeout(resolve, 10))
  state.status = { ...state.status, startedAt: 't2', user: { id: 'u-2' } }
  for (const listener of listeners) listener()
  assert.equal((await pending).status, 409)
})

test('platformRequest returns structured delegated 409 for managed-only actions without leaking errors', async () => {
  const state = {
    settings: { enabled: true, serverUrl: '' }, ownership: 'delegated', pairings: [],
    status: { pid: 42, serverUrl: 'https://control.example/api/control', loggedIn: true, user: { id: 'u-1' } },
    dataDir: '/secret/path',
  }
  const supervisor = {
    snapshot: () => state,
    onStateChanged: () => () => {},
    logout: async () => { throw new Error('Managed only: /secret/path') },
    workbenchAccess: async () => { throw new Error('Not logged in: /secret/path') },
  } as unknown as ConnectorSupervisor
  const local = localTransport(supervisor)
  const post = (body: object) => platformRequest(supervisor, new Request('http://localhost', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), local)
  try {
    const logoutRes = await post({ action: 'logout' })
    assert.equal(logoutRes.status, 409)
    const logoutBody = await logoutRes.text()
    assert.deepEqual(JSON.parse(logoutBody), { code: 'delegated' })
    assert.equal(logoutBody.includes('/secret/path'), false)

    const accessRes = await post({ action: 'access' })
    assert.equal(accessRes.status, 409)
    assert.deepEqual(await accessRes.json(), { code: 'conflict' })
  } finally {
    await local.dispose()
  }
})

test('controlRequest cancels upstream response body when Connector identity changes after headers resolve', async t => {
  let bodyCancelled = false
  let resolveFetch!: (res: Response) => void
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => { resolveFetch = resolve }))
  const state = {
    ownership: 'managed',
    defaultServerUrl: 'https://v3.agents-anywhere.com/api/control',
    settings: { enabled: true, serverUrl: '' },
    status: { pid: 9, startedAt: 't1', serverUrl: 'https://v3.agents-anywhere.com/api/control', deviceId: 'dev-1', user: { id: 'u-1' } },
  }
  const supervisor = {
    snapshot: () => state,
    onStateChanged: () => () => {},
  } as unknown as ConnectorSupervisor
  const pending = controlRequest(supervisor, new Request('http://localhost/control', {
    method: 'POST', headers: {
      'x-aa-target': 'https://v3.agents-anywhere.com/api/control/account',
      'x-aa-method': 'GET',
    },
  }))
  await new Promise(resolve => setTimeout(resolve, 10))
  state.status = { ...state.status, startedAt: 't2', user: { id: 'u-2' } }
  resolveFetch(new Response(new ReadableStream({
    cancel() { bodyCancelled = true },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  assert.equal((await pending).status, 409)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(bodyCancelled, true)
})
