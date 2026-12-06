import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { findRouterBinary, LocalRouter, Mesh, query, Router, service, z } from 'meshcall'
import { generateApiKey } from '../../src/aap/local-router.js'
import { writeConnectorSettings } from '../../src/connector-settings.js'
import { ConnectorSupervisor } from '../../src/connector-supervisor.js'
import { processAlive } from '../../src/endpoint.js'

const LOCAL_ADMIN_SERVICE = 'aa.v3.LocalAdmin'

@service(LOCAL_ADMIN_SERVICE, { targeted: false, description: 'Mock LocalAdmin service for delegation tests.' })
class MockLocalAdminService {
  readonly dataDir: string
  constructor(dataDir: string) {
    this.dataDir = dataDir
  }

  @query({
    description: 'Return mock LocalAdmin status.',
    request: z.object({}),
    response: z.any(),
  })
  async status() {
    return {
      pid: process.pid,
      instance_nonce: 'mock-desktop-nonce',
      host_mode: 'rpc',
      connector_version: '3.0.0-alpha.1',
      data_dir: this.dataDir,
      started_at: new Date().toISOString(),
      router_url: 'ws://127.0.0.1:0',
      http_url: null,
      logged_in: true,
      online: true,
      mode: 'encrypted',
      needs_enrollment_choice: false,
      active_profile_id: 'prof_1',
      server_url: 'https://web.agents-anywhere.com',
      user: { id: 'usr_1', email: 'dev@example.com', name: 'Dev' },
      device_id: 'dev_1',
      device_name: 'Workstation',
      allow_mcp: false,
      mcp_url: null,
      e2e_public_key: 'SECRET_E2E_KEY',
      connection: 'online',
      last_error: null,
    }
  }
}

test('ConnectorSupervisor yields (delegated) to a live external Desktop Connector and never stops it', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-delegated-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const serverKey = generateApiKey('server')
  const adminKey = generateApiKey('admin')
  const authPath = join(dir, 'mock-auth.json')
  await writeFile(
    authPath,
    JSON.stringify({
      api_keys: [
        { id: serverKey.id, key_hash: serverKey.keyHash, roles: ['server'], register: [LOCAL_ADMIN_SERVICE] },
        { id: adminKey.id, key_hash: adminKey.keyHash, roles: ['client'], call: [`${LOCAL_ADMIN_SERVICE}/*`] },
      ],
    }),
  )

  const router = await LocalRouter.start({
    binaryPath: findRouterBinary(),
    host: '127.0.0.1',
    port: 0,
    authFile: authPath,
  })
  const serverMesh = new Mesh(new Router(router.url), { token: serverKey.key })
  serverMesh.mount(new MockLocalAdminService(dataDir), { accessLog: false })
  const runningServer = await serverMesh.startServing({ accessLog: false })

  try {
    await writeFile(
      join(dataDir, 'local-admin.json'),
      JSON.stringify({
        v: 1,
        pid: process.pid,
        instance_nonce: 'mock-desktop-nonce',
        mode: 'rpc',
        connector_version: '3.0.0-alpha.1',
        router_url: router.url,
        admin_token: adminKey.key,
        data_dir: dataDir,
      }),
    )

    const supervisor = new ConnectorSupervisor({
      dataDir,
      bridgeHome,
      entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    })

    const state = await supervisor.start()
    assert.equal(state.ownership, 'delegated')
    assert.equal(state.delegatedKind, 'desktop')
    assert.equal(state.status?.online, true)
    assert.equal(state.status?.user?.email, 'dev@example.com')
    assert.equal(JSON.stringify(state).includes(adminKey.key), false)
    assert.equal(JSON.stringify(state).includes('SECRET_E2E_KEY'), false)

    await assert.rejects(() => supervisor.loginStart(), /managed by Agents Anywhere Desktop/u)
    await assert.rejects(() => supervisor.goOnline(), /managed by Agents Anywhere Desktop/u)

    // Disabling plugin auto-start or closing supervisor must leave external Desktop Connector untouched.
    const afterDisable = await supervisor.setEnabled(false)
    assert.equal(afterDisable.ownership, 'delegated')
    await supervisor.close()

    const checkMesh = await Mesh.connect(new Router(router.url), { token: adminKey.key, retry: false })
    try {
      const stillAlive = await checkMesh.unary<Record<string, never>, { pid: number }>(
        LOCAL_ADMIN_SERVICE,
        'status',
        {},
        { timeoutMs: 2_000 },
      )
      assert.equal(stillAlive.pid, process.pid)
    } finally {
      await checkMesh.close()
    }
  } finally {
    await runningServer.close({ drain: false }).catch(() => undefined)
    await serverMesh.close().catch(() => undefined)
    await router.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor detects wedged connector.lock conflict without spawning or killing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-conflict-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  try {
    await writeFile(
      join(dataDir, 'connector.lock'),
      JSON.stringify({ v: 1, pid: process.pid, started_at: new Date().toISOString(), instance_nonce: 'live-lock' }),
    )
    const supervisor = new ConnectorSupervisor({
      dataDir,
      bridgeHome,
      entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    })
    const state = await supervisor.start()
    assert.equal(state.ownership, 'conflict')
    assert.match(state.lastError ?? '', new RegExp(`PID ${process.pid}`))
    await supervisor.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor stays disabled with zero spawn when connector.json disables it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-disabled-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  try {
    await writeConnectorSettings(bridgeHome, { enabled: false, serverUrl: '' })
    const supervisor = new ConnectorSupervisor({
      dataDir,
      bridgeHome,
      entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    })
    const state = await supervisor.start()
    assert.equal(state.ownership, 'disabled')
    assert.equal(state.settings.enabled, false)
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false)
    await supervisor.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor spawns real lib/connector.js, exposes token-free status, and shuts down cleanly', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-managed-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
  })

  try {
    const started = await supervisor.start()
    assert.equal(started.ownership, 'managed')
    assert.ok(started.status)
    const childPid = started.status.pid
    assert.ok(childPid > 0)
    assert.equal(started.status.connectorVersion, '3.0.0-alpha.1')
    assert.equal(started.status.loggedIn, false)
    assert.equal(started.status.connection, 'offline')

    const discovery = JSON.parse(await readFile(join(dataDir, 'local-admin.json'), 'utf8')) as { admin_token?: string }
    assert.ok(discovery.admin_token)
    assert.equal(JSON.stringify(started).includes(discovery.admin_token), false)

    const refreshed = await supervisor.refresh()
    assert.equal(refreshed.ownership, 'managed')
    assert.equal(refreshed.status?.pid, childPid)

    await supervisor.close()
    assert.equal(processAlive(childPid), false)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor automatically starts embedded Connector once an external Connector exits', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-takeover-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const serverKey = generateApiKey('server')
  const adminKey = generateApiKey('admin')
  const authPath = join(dir, 'mock-auth.json')
  await writeFile(
    authPath,
    JSON.stringify({
      api_keys: [
        { id: serverKey.id, key_hash: serverKey.keyHash, roles: ['server'], register: [LOCAL_ADMIN_SERVICE] },
        { id: adminKey.id, key_hash: adminKey.keyHash, roles: ['client'], call: [`${LOCAL_ADMIN_SERVICE}/*`] },
      ],
    }),
  )

  const router = await LocalRouter.start({
    binaryPath: findRouterBinary(),
    host: '127.0.0.1',
    port: 0,
    authFile: authPath,
  })
  const serverMesh = new Mesh(new Router(router.url), { token: serverKey.key })
  serverMesh.mount(new MockLocalAdminService(dataDir), { accessLog: false })
  const runningServer = await serverMesh.startServing({ accessLog: false })

  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    delegatedPollMs: 60_000,
  })

  try {
    await writeFile(
      join(dataDir, 'local-admin.json'),
      JSON.stringify({
        v: 1,
        pid: process.pid,
        instance_nonce: 'mock-cli-nonce',
        mode: 'cli',
        connector_version: '3.0.0-alpha.1',
        router_url: router.url,
        admin_token: adminKey.key,
        data_dir: dataDir,
      }),
    )

    const delegated = await supervisor.start()
    assert.equal(delegated.ownership, 'delegated')

    // Simulate external Connector exiting cleanly.
    await runningServer.close({ drain: false }).catch(() => undefined)
    await serverMesh.close().catch(() => undefined)
    await router.close().catch(() => undefined)
    await rm(join(dataDir, 'local-admin.json'), { force: true })

    const takenOver = await supervisor.refresh()
    assert.equal(takenOver.ownership, 'managed')
    assert.equal(takenOver.lastError, undefined)
    assert.ok(takenOver.status)
    const childPid = takenOver.status.pid
    assert.ok(childPid > 0 && childPid !== process.pid)

    await supervisor.close()
    assert.equal(processAlive(childPid), false)
  } finally {
    await supervisor.close().catch(() => undefined)
    await runningServer.close({ drain: false }).catch(() => undefined)
    await serverMesh.close().catch(() => undefined)
    await router.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})
