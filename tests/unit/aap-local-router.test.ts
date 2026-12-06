import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import test from 'node:test'
import { Mesh, query, Router, service, z } from 'meshcall'
import { generateApiKey, startBridgeLocalRouter } from '../../src/aap/local-router.js'

const TEST_SERVICE = 'test.v1.Echo'

@service(TEST_SERVICE, { targeted: true, description: 'Test echo service for local Router.' })
class EchoService {
  @query({
    description: 'Echo input string.',
    request: z.object({ message: z.string() }),
    response: z.object({ reply: z.string() }),
  })
  async ping(req: { message: string }): Promise<{ reply: string }> {
    return { reply: `pong:${req.message}` }
  }
}

test('generateApiKey produces valid mk_<id>_<64-hex> format and SHA-256 hash', () => {
  const generated = generateApiKey('client')
  assert.equal(generated.id, 'client')
  assert.match(generated.key, /^mk_client_[0-9a-f]{64}$/u)
  const expectedHash = createHash('sha256').update(generated.key, 'utf8').digest('hex')
  assert.equal(generated.keyHash, expectedHash)

  for (const bad of ['', 'bad_id', 'bad:id', 'bad id', 'bad\nid']) {
    assert.throws(() => generateApiKey(bad), /Invalid API key id/u)
  }
})

test('startBridgeLocalRouter enforces 0600 dual API-key auth, no anonymous access, and clean idempotent shutdown', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-router-'))
  const authFilePath = join(dir, 'router-auth', 'inst.json')
  const instanceId = randomUUID()
  const handle = await startBridgeLocalRouter({
    authFilePath,
    instanceId,
    services: [new EchoService()],
    serviceNames: [TEST_SERVICE],
  })

  try {
    assert.equal(handle.host, '127.0.0.1')
    assert.ok(handle.port > 0)
    assert.equal(handle.url, `ws://127.0.0.1:${handle.port}`)
    assert.equal(handle.httpUrl, `http://127.0.0.1:${handle.port}`)
    assert.equal(handle.instanceId, instanceId)
    assert.match(handle.clientToken, /^mk_client_[0-9a-f]{64}$/u)

    if (process.platform !== 'win32') {
      assert.equal((await stat(authFilePath)).mode & 0o777, 0o600)
    }

    const authDoc = JSON.parse(await readFile(authFilePath, 'utf8')) as {
      users?: unknown
      api_keys?: Array<{ id: string, key_hash: string, roles: string[], register?: string[], call?: string[], instance_ids?: string[] }>
    }
    assert.equal(authDoc.users, undefined)
    assert.equal(authDoc.api_keys?.length, 2)
    const serverEntry = authDoc.api_keys?.find(k => k.id === 'server')
    const clientEntry = authDoc.api_keys?.find(k => k.id === 'client')
    assert.deepEqual(serverEntry?.roles, ['server'])
    assert.deepEqual(serverEntry?.register, [TEST_SERVICE])
    assert.deepEqual(serverEntry?.instance_ids, [instanceId])
    assert.deepEqual(clientEntry?.roles, ['client'])
    assert.deepEqual(clientEntry?.call, [`${TEST_SERVICE}/*`, 'meshcall.router.v1.Registry/*'])

    // 1. Valid client token calls service and Registry
    const clientMesh = await Mesh.connect(new Router(handle.url), { token: handle.clientToken, retry: false })
    try {
      const res = await clientMesh.unary<{ message: string }, { reply: string }>(
        TEST_SERVICE,
        'ping',
        { message: 'hello' },
        { instance: instanceId, timeoutMs: 5_000 },
      )
      assert.deepEqual(res, { reply: 'pong:hello' })

      const listed = await clientMesh.registry.list()
      assert.ok(listed.some(item => item.name === TEST_SERVICE))
    } finally {
      await clientMesh.close()
    }

    // 2. Client token CANNOT register a service (server role denied)
    const rogueServerMesh = new Mesh(new Router(handle.url), { token: handle.clientToken, retry: false })
    rogueServerMesh.mount(new EchoService(), { instanceId: randomUUID(), accessLog: false })
    await assert.rejects(() => rogueServerMesh.startServing({ accessLog: false }))
    await rogueServerMesh.close().catch(() => undefined)

    // 3. Unauthenticated caller is refused on service calls
    const anonMesh = await Mesh.connect(new Router(handle.url), { retry: false })
    try {
      await assert.rejects(
        () => anonMesh.unary(TEST_SERVICE, 'ping', { message: 'nope' }, { instance: instanceId, timeoutMs: 3_000 }),
      )
    } finally {
      await anonMesh.close()
    }

    // 4. Wrong Bearer token is refused at connect
    const badToken = generateApiKey('client').key
    const badMesh = new Mesh(new Router(handle.url), { token: badToken, retry: false })
    await assert.rejects(
      () => badMesh.connect(),
    )
    await badMesh.close().catch(() => undefined)

    // 5. Idempotent close stops router and unlinks auth file
    const pid = handle.pid
    await handle.close()
    await handle.close()
    assert.equal(existsSync(authFilePath), false)
    if (pid !== undefined) {
      let alive = true
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(pid, 0)
          await new Promise(resolve => setTimeout(resolve, 50))
        } catch {
          alive = false
          break
        }
      }
      assert.equal(alive, false, 'meshcall-router process must exit after close()')
    }
  } finally {
    await handle.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('startBridgeLocalRouter falls back to ephemeral port 0 when configured fixed port is already occupied', { timeout: 30_000 }, async () => {
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', () => resolve())
  })
  const address = blocker.address()
  assert.ok(address && typeof address === 'object')
  const occupiedPort = address.port

  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-router-fallback-'))
  const authFilePath = join(dir, 'router-auth', 'inst.json')
  const instanceId = randomUUID()
  let handle: Awaited<ReturnType<typeof startBridgeLocalRouter>> | undefined
  try {
    handle = await startBridgeLocalRouter({
      authFilePath,
      instanceId,
      services: [new EchoService()],
      serviceNames: [TEST_SERVICE],
      port: occupiedPort,
    })
    assert.equal(handle.requestedPort, occupiedPort)
    assert.notEqual(handle.port, occupiedPort)
    assert.ok(handle.port > 0)
    assert.ok(handle.portFallbackReason && handle.portFallbackReason.length > 0)
  } finally {
    await handle?.close().catch(() => undefined)
    await new Promise<void>(resolve => blocker.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
