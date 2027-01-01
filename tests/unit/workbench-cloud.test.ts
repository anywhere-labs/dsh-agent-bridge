import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import type { ConnectorSupervisor } from '../../src/connector-supervisor.js'
import { cloudTransport } from '../../src/workbench/cloud.js'
import { controlRequest } from '../../src/workbench/host.js'
import { connectorIdentity } from '../../src/workbench/local.js'
import { MeshSocket } from '../../src/workbench/mesh-socket.js'
import { CLOUD, CONTROL } from '../../src/workbench/paths.js'

function fixture(serverUrl: string) {
  const listeners = new Set<() => void>()
  const state = {
    ownership: 'managed', settings: { enabled: true, serverUrl },
    status: { pid: 32, user: { id: 'test' } },
  }
  const connector = {
    snapshot: () => state,
    onStateChanged(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener) },
  } as unknown as ConnectorSupervisor
  const cloud = cloudTransport(connector)
  const open = (url: string) => cloud.fetch(new Request('http://localhost' + CLOUD, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'open', url }),
  }))
  return { connector, cloud, state, open, notify: () => { for (const listener of listeners) listener() } }
}

test('AA cloud sockets reject unannounced addresses, host changes and TLS downgrades', async () => {
  const { connector, cloud, open, state } = fixture('https://control.example/control')
  try {
    const urls = ['ws://control.example/mesh', 'wss://other.example/mesh', 'wss://user@control.example/mesh']
    cloud.discover(connector.snapshot(), { tokens: urls.map(router_url => ({ router_url })) })
    for (const url of [...urls, 'wss://control.example/mesh']) assert.equal((await open(url)).status, 403)
    state.settings.enabled = false
    assert.equal((await open(urls[0]!)).status, 503)
  } finally { cloud.dispose() }
})

test('AA Web Mesh carries ordered text frames through a discovered router and closes on account change',
  { timeout: 10_000 }, async t => {
    let url = ''
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ tokens: [{ router_url: url }] }))
    })
    const ws = new WebSocketServer({ server, path: '/mesh' })
    ws.on('connection', socket => socket.on('message', data => socket.send(data.toString())))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const host = '127.0.0.1:' + address.port
    const base = 'http://' + host + '/control'
    url = 'ws://' + host + '/mesh'
    const { cloud, connector, state, open, notify } = fixture(base)
    try {
      const issue = (path: string) => controlRequest(connector, new Request('http://localhost' + CONTROL, {
        method: 'POST', headers: { 'x-aa-target': base + path, 'x-aa-method': 'POST' },
      }), cloud)
      await (await issue('/other')).text()
      assert.equal((await open(url)).status, 403)
      await (await issue('/auth/router-token')).text()
      assert.equal((await open(url + '/other')).status, 403)
      const sendStatuses: number[] = []
      t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
        assert.equal(path, CLOUD)
        const res = await cloud.fetch(new Request('http://localhost' + path, init))
        const body = typeof init.body === 'string' ? JSON.parse(init.body) as { kind?: string } : null
        if (body?.kind === 'send') sendStatuses.push(res.status)
        return res
      })
      const client = new MeshSocket(url)
      const closed = new Promise<void>(resolve => { client.onclose = () => resolve() })
      const messages = ['hello', '第一行\n第二行', 'x'.repeat(128 * 1024)]
      const seen: string[] = []
      await new Promise<void>(resolve => {
        client.onopen = () => { for (const data of messages) client.send(data) }
        client.onmessage = e => { seen.push(e.data); if (seen.length === messages.length) resolve() }
      })
      assert.deepEqual(seen, messages)
      assert.deepEqual(sendStatuses, [200, 200, 200])
      state.status.user.id = 'other'
      notify()
      await closed
      assert.equal(client.readyState, WebSocket.CLOSED)
      assert.equal((await open(url)).status, 403)
    } finally {
      cloud.dispose()
      ws.close()
      server.close()
    }
  })

test('connectorIdentity tracks serverUrl, ownership, pid, deviceId, and userId consistently', () => {
  const base = {
    ownership: 'managed',
    defaultServerUrl: 'https://v3.agents-anywhere.com/api/control',
    settings: { enabled: true, serverUrl: '' },
    status: { pid: 10, deviceId: 'dev-1', serverUrl: 'https://v3.agents-anywhere.com/api/control', user: { id: 'u-1' } },
  }
  const id0 = connectorIdentity(base as never)
  assert.ok(id0.length > 0)
  assert.notEqual(id0, connectorIdentity({ ...base, status: { ...base.status, serverUrl: 'https://other.example/api/control' } } as never))
  assert.notEqual(id0, connectorIdentity({ ...base, ownership: 'delegated' } as never))
  assert.notEqual(id0, connectorIdentity({ ...base, status: { ...base.status, pid: 11 } } as never))
  assert.notEqual(id0, connectorIdentity({ ...base, status: { ...base.status, startedAt: '2027-01-01T00:00:00Z' } } as never))
  assert.notEqual(id0, connectorIdentity({ ...base, status: { ...base.status, deviceId: 'dev-2' } } as never))
  assert.notEqual(id0, connectorIdentity({ ...base, status: { ...base.status, user: { id: 'u-2' } } } as never))
  assert.equal(connectorIdentity({ ...base, settings: { ...base.settings, enabled: false } } as never), '')
})
