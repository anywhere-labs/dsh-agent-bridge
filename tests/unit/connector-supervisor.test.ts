import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { findRouterBinary, LocalRouter, Mesh, mutates, query, Router, service, z } from 'meshcall'
import { connectConnector } from '../../src/client.js'
import { generateApiKey } from '../../src/aap/local-router.js'
import { writeConnectorSettings } from '../../src/connector-settings.js'
import { BUNDLED_CONNECTOR_META } from '../../src/connector-bundled-meta.js'
import { ConnectorSupervisor, resolveLoginServerUrl, sanitizeAvatarUrl, valueWithTimeout, type RemoteUserProfile } from '../../src/connector-supervisor.js'
import type { DesktopDetection, DesktopLaunchTarget } from '../../src/desktop/detect.js'
import { V3_DESKTOP_PROTOCOL } from '../../src/desktop/launch.js'
import { localTransport } from '../../src/workbench/local.js'
import { platformRequest } from '../../src/workbench/host.js'
import { processAlive } from '../../src/endpoint.js'

const LOCAL_ADMIN_SERVICE = 'aa.v3.LocalAdmin'
const AGENTS_SERVICE = 'aa.v3.Agents'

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

  @mutates({
    description: 'Return a mock local tunnel.',
    request: z.any(),
    output: z.any(),
  })
  async open_local_tunnel() {
    return { device_id: 'dev_1' }
  }
}

@service(AGENTS_SERVICE, { targeted: true, description: 'Slow mock Agents service for delegated probe regression tests.' })
class SlowMockAgentsService {
  calls = 0

  @query({ description: 'List agents slowly.', request: z.object({}), response: z.any() })
  async list() {
    this.calls++
    await delay(2_000)
    return {
      agents: [{
        agent_id: 'slow-agent', name: 'Slow Agent', kind: 'builtin', protocol: 'aap', enabled: true,
        status: 'running', sleeping: false, installed: true, program: null, version: '1.0.0',
        last_error: null, session_count: 0,
      }],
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

test('delegated probe keeps Connector ready when optional agent discovery is slow', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-slow-agents-'))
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
        { id: serverKey.id, key_hash: serverKey.keyHash, roles: ['server'], register: [LOCAL_ADMIN_SERVICE, AGENTS_SERVICE] },
        { id: adminKey.id, key_hash: adminKey.keyHash, roles: ['client'], call: [`${LOCAL_ADMIN_SERVICE}/*`, `${AGENTS_SERVICE}/*`] },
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
  const slowAgents = new SlowMockAgentsService()
  const runningServer = await serverMesh.startServing({ accessLog: false })
  const agentsMesh = new Mesh(new Router(router.url), { token: serverKey.key })
  agentsMesh.mount(slowAgents, { accessLog: false })
  const runningAgents = await agentsMesh.startServing({ instanceId: 'dev_1', accessLog: false })

  try {
    await writeFile(
      join(dataDir, 'local-admin.json'),
      JSON.stringify({
        v: 1,
        pid: process.pid,
        instance_nonce: 'slow-agents-nonce',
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
      enableDesktopHandoff: true,
      desktopPollMs: 0,
      detectDesktop: async () => ({
        status: 'running', message: 'mock desktop', scheme: V3_DESKTOP_PROTOCOL,
        executablePath: '/tmp/agents-anywhere', launchArgs: [], packaged: false,
      }),
      enableAutoUpdate: false,
    })

    try {
      const state = await supervisor.start()
      assert.equal(state.ownership, 'delegated')
      assert.equal(state.desktop?.status, 'running')
      assert.ok(state.status)
      assert.equal(state.status?.deviceId, 'dev_1')
      assert.deepEqual(state.agents ?? [], [])
      assert.ok(slowAgents.calls > 0)
      const local = localTransport(supervisor)
      try {
        assert.equal((await platformRequest(supervisor, new Request('http://localhost', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'state' }),
        }), local)).status, 200)
      } finally {
        await local.dispose()
      }
    } finally {
      await supervisor.close()
    }
  } finally {
    await runningServer.close({ drain: false }).catch(() => undefined)
    await runningAgents.close({ drain: false }).catch(() => undefined)
    await serverMesh.close().catch(() => undefined)
    await agentsMesh.close().catch(() => undefined)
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
    assert.equal(started.status.connectorVersion, BUNDLED_CONNECTOR_META.version)
    assert.equal(started.status.loggedIn, false)
    assert.equal(started.status.connection, 'offline')

    const local = localTransport(supervisor)
    try {
      const request = (body: object) => new Request('http://localhost/api/agent-bridge', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      const response = await platformRequest(supervisor, request({ action: 'tunnel' }), local)
      const tunnel = await response.json() as { deviceId: string }
      assert.deepEqual(Object.keys(tunnel).sort(), ['deviceId', 'expiresAt'])
      const list = { kind: 'unary', device: tunnel.deviceId, service: 'aa.v3.Agents', method: 'list', params: {} }
      const agents = await (await local.fetch(request(list))).json() as { value: { agents: unknown[] } }
      assert.ok(agents.value.agents.length > 0)
      assert.equal((await local.fetch(request({ ...list, device: 'other' }))).status, 403)
      assert.equal((await local.fetch(request({ ...list, service: LOCAL_ADMIN_SERVICE }))).status, 400)
      assert.equal((await platformRequest(supervisor, request({ action: 'restart' }), local)).status, 400)
      assert.equal(supervisor.snapshot().status?.pid, childPid)
    } finally {
      await local.dispose()
    }

    const discovery = JSON.parse(await readFile(join(dataDir, 'local-admin.json'), 'utf8')) as { admin_token?: string }
    assert.ok(discovery.admin_token)
    assert.equal(JSON.stringify(started).includes(discovery.admin_token), false)

    const refreshed = await supervisor.refresh()
    assert.equal(refreshed.ownership, 'managed')
    assert.equal(refreshed.status?.pid, childPid)
    assert.ok(Array.isArray(started.agents) && started.agents.some(agent => agent.agentId === 'pi'))
    assert.ok(started.agents.some(agent => agent.agentId === 'dsh'))

    const rescanned = await supervisor.refreshAgents()
    assert.ok(Array.isArray(rescanned.agents) && rescanned.agents.some(agent => agent.agentId === 'pi'))

    const clientConn = await connectConnector({ dataDir })
    try {
      const agents = await clientConn.listAgents()
      assert.ok(agents.some(agent => agent.agentId === 'pi'))
      assert.ok(clientConn.instanceId.length > 0)
    } finally {
      await clientConn.close()
    }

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

async function untilCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(50)
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

test('ConnectorSupervisor immediately yields on startup when Desktop is detected even without local-admin.json, and opens Desktop on demand', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-start-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const launched: Array<{ target: DesktopLaunchTarget; url: string }> = []
  const desktopDetection: DesktopDetection = {
    status: 'running',
    message: 'Agents Anywhere 桌面端正在运行，已交由桌面端管理本机设备。',
    executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
    launchArgs: [],
    packaged: true,
    scheme: V3_DESKTOP_PROTOCOL,
  }

  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    desktopPollMs: 0,
    detectDesktop: async () => desktopDetection,
    launchDesktop: async (target, url) => { launched.push({ target, url }) },
  })

  try {
    const state = await supervisor.start()
    assert.equal(state.ownership, 'delegated')
    assert.equal(state.delegatedKind, 'desktop')
    assert.equal(state.desktop?.status, 'running')
    assert.equal(state.desktop?.canOpen, true)
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false, 'must not spawn embedded connector')

    const opened = await supervisor.openDesktop()
    assert.equal(opened.url, `${V3_DESKTOP_PROTOCOL}://`)
    assert.equal(launched.length, 1)
    assert.equal(launched[0]?.target.executablePath, desktopDetection.executablePath)

    await assert.rejects(() => supervisor.loginStart(), /managed by Agents Anywhere Desktop/u)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor automatically hands off running embedded Connector when Desktop starts, and recovers when Desktop exits', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-handoff-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  let desktopRunning = false
  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    desktopPollMs: 100,
    detectDesktop: async () => desktopRunning
      ? {
          status: 'running',
          message: 'Agents Anywhere 桌面端正在运行，已交由桌面端管理本机设备。',
          executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
          launchArgs: [],
          packaged: true,
          scheme: V3_DESKTOP_PROTOCOL,
        }
      : { status: 'absent', message: 'Agents Anywhere 桌面端未运行' },
  })

  try {
    const started = await supervisor.start()
    assert.equal(started.ownership, 'managed')
    const firstPid = started.status!.pid
    assert.equal(processAlive(firstPid), true)

    // Desktop launches -> background role timer detects it and gracefully yields.
    desktopRunning = true
    await untilCondition(() => supervisor.snapshot().ownership === 'delegated')
    const delegated = supervisor.snapshot()
    assert.equal(delegated.delegatedKind, 'desktop')
    assert.equal(delegated.desktop?.canOpen, true)
    assert.equal(processAlive(firstPid), false, 'embedded Connector must exit cleanly on handoff')

    // Desktop exits -> background role timer automatically recovers embedded Connector.
    desktopRunning = false
    await untilCondition(() => supervisor.snapshot().ownership === 'managed')
    const recovered = supervisor.snapshot()
    assert.equal(recovered.desktop?.status, 'absent')
    assert.ok(recovered.status && recovered.status.pid > 0 && recovered.status.pid !== firstPid)
    assert.equal(processAlive(recovered.status.pid), true)

    await supervisor.close()
    assert.equal(processAlive(recovered.status.pid), false)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor stops embedded Connector and surfaces error when Desktop detection fails', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-err-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  let detection: DesktopDetection = { status: 'absent', message: 'absent' }
  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    desktopPollMs: 0,
    detectDesktop: async () => detection,
  })

  try {
    const started = await supervisor.start()
    assert.equal(started.ownership, 'managed')
    const childPid = started.status!.pid

    detection = { status: 'error', message: '无法确认 Agents Anywhere 桌面端是否正在运行' }
    const errored = await supervisor.refresh()
    assert.equal(errored.ownership, 'error')
    assert.equal(errored.desktop?.status, 'error')
    assert.match(errored.lastError ?? '', /无法确认/u)
    assert.equal(processAlive(childPid), false)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveLoginServerUrl switches back to default Cloud URL when an empty serverUrl is explicitly passed', () => {
  const cloud = 'https://v3.agents-anywhere.com/api/control'
  assert.equal(
    resolveLoginServerUrl({
      requested: '',
      hasExplicitServerUrl: true,
      savedServerUrl: 'http://127.0.0.1:8080',
      statusServerUrl: 'http://127.0.0.1:8080',
      defaultServerUrl: cloud,
    }),
    cloud,
  )
  assert.equal(
    resolveLoginServerUrl({
      requested: 'https://self.example.com',
      hasExplicitServerUrl: true,
      savedServerUrl: '',
      statusServerUrl: cloud,
      defaultServerUrl: cloud,
    }),
    'https://self.example.com',
  )
  assert.equal(
    resolveLoginServerUrl({
      hasExplicitServerUrl: false,
      savedServerUrl: 'https://saved.example.com',
      statusServerUrl: 'http://127.0.0.1:8080',
      defaultServerUrl: cloud,
    }),
    'https://saved.example.com',
  )
  assert.equal(
    resolveLoginServerUrl({
      hasExplicitServerUrl: false,
      savedServerUrl: '',
      statusServerUrl: 'http://127.0.0.1:8080',
      defaultServerUrl: cloud,
    }),
    'http://127.0.0.1:8080',
  )
  assert.equal(
    resolveLoginServerUrl({
      hasExplicitServerUrl: false,
      savedServerUrl: '',
      statusServerUrl: null,
      defaultServerUrl: cloud,
    }),
    cloud,
  )
})

test('ConnectorSupervisor classifies an external rpc Connector as external rather than desktop when desktopHandoffEnabled is true', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-external-rpc-'))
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
    desktopPollMs: 0,
    enableDesktopHandoff: true,
    detectDesktop: async () => ({ status: 'absent', message: 'absent' }),
  })

  try {
    await writeFile(
      join(dataDir, 'local-admin.json'),
      JSON.stringify({
        v: 1,
        pid: process.pid,
        instance_nonce: 'mock-other-dsh-nonce',
        mode: 'rpc',
        connector_version: '3.0.0-alpha.1',
        router_url: router.url,
        admin_token: adminKey.key,
        data_dir: dataDir,
      }),
    )

    const state = await supervisor.start()
    assert.equal(state.ownership, 'delegated')
    assert.equal(state.delegatedKind, 'external')
    assert.equal(state.desktop?.status, 'absent')
    await assert.rejects(() => supervisor.loginStart(), /another local instance/u)
  } finally {
    await supervisor.close().catch(() => undefined)
    await runningServer.close({ drain: false }).catch(() => undefined)
    await serverMesh.close().catch(() => undefined)
    await router.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizeAvatarUrl accepts only clean HTTP(S) URLs', () => {
  assert.equal(sanitizeAvatarUrl(' https://cdn.example.com/avatar.png '), 'https://cdn.example.com/avatar.png')
  assert.equal(sanitizeAvatarUrl('http://localhost:8080/a.png'), 'http://localhost:8080/a.png')
  assert.equal(sanitizeAvatarUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeAvatarUrl('data:image/png;base64,abc'), null)
  assert.equal(sanitizeAvatarUrl('https://cdn.example.com/a b.png'), null)
  assert.equal(sanitizeAvatarUrl('   '), null)
  assert.equal(sanitizeAvatarUrl(null), null)
})

@service(LOCAL_ADMIN_SERVICE, { targeted: false, description: 'Mock LocalAdmin with token for profile sync tests.' })
class MockLocalAdminWithTokenService {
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

  @mutates({
    description: 'Return mock access token.',
    idempotent: true,
    input: z.object({ min_validity_seconds: z.number().optional() }),
    output: z.any(),
  })
  async get_access_token() {
    return {
      access_token: 'SECRET_USER_ACCESS_TOKEN',
      access_level: 'full',
      expires_at: null,
      server_url: 'https://web.agents-anywhere.com',
      user_id: 'usr_1',
    }
  }
}

test('ConnectorSupervisor syncs Web user avatar & name via LocalAdmin get_access_token without leaking tokens', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-avatar-'))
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
  serverMesh.mount(new MockLocalAdminWithTokenService(dataDir), { accessLog: false })
  const runningServer = await serverMesh.startServing({ accessLog: false })
  let supervisor: ConnectorSupervisor | undefined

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

    let remoteProfile: RemoteUserProfile | null = {
      id: 'usr_1',
      name: 'Web Display Name',
      email: 'dev@example.com',
      avatar: 'https://cdn.example.com/avatar-1.png',
    }
    const fetchCalls: { serverUrl: string; token: string; force: boolean }[] = []

    supervisor = new ConnectorSupervisor({
      dataDir,
      bridgeHome,
      entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
      profileRefreshTtlMs: 60_000,
      fetchProfile: async (serverUrl, token, force) => {
        fetchCalls.push({ serverUrl, token, force })
        return remoteProfile
      },
    })

    const initial = await supervisor.start()
    assert.equal(initial.status?.user?.name, 'Web Display Name')
    assert.equal(initial.status?.user?.avatar, 'https://cdn.example.com/avatar-1.png')
    assert.equal(fetchCalls.length, 1)
    assert.equal(fetchCalls[0]?.token, 'SECRET_USER_ACCESS_TOKEN')
    assert.equal(JSON.stringify(initial).includes('SECRET_USER_ACCESS_TOKEN'), false)

    // Within TTL, background/regular refresh keeps cached profile without re-querying.
    remoteProfile = {
      id: 'usr_1',
      name: 'Updated Web Name',
      email: 'dev@example.com',
      avatar: 'https://cdn.example.com/avatar-2.png',
    }
    const cached = await supervisor.refresh()
    assert.equal(fetchCalls.length, 1)
    assert.equal(cached.status?.user?.avatar, 'https://cdn.example.com/avatar-1.png')

    // Manual forced refresh fetches immediately and syncs updated Web avatar.
    const forced = await supervisor.refresh({ forceProfile: true })
    assert.equal(fetchCalls.length, 2)
    assert.equal(fetchCalls[1]?.force, true)
    assert.equal(forced.status?.user?.name, 'Updated Web Name')
    assert.equal(forced.status?.user?.avatar, 'https://cdn.example.com/avatar-2.png')

    // Clearing avatar on Web clears avatar cleanly in snapshot.
    remoteProfile = { id: 'usr_1', name: 'Updated Web Name', email: 'dev@example.com', avatar: null }
    const cleared = await supervisor.refresh({ forceProfile: true })
    assert.equal(fetchCalls.length, 3)
    assert.equal(cleared.status?.user?.avatar, undefined)
  } finally {
    await supervisor?.close().catch(() => undefined)
    await runningServer.close({ drain: false }).catch(() => undefined)
    await serverMesh.close().catch(() => undefined)
    await router.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor silently auto-launches installed Desktop v3 once, never falls back when user quits it, and opens foreground on demand', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-silent-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  let desktopState: 'installed' | 'running' = 'installed'
  const launchCalls: Array<{ silent: boolean | undefined; args: string[] | undefined; url: string }> = []
  const baseTarget: DesktopLaunchTarget = {
    executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
    appPath: '/Applications/Agents Anywhere.app',
    launchArgs: [],
    silentLaunchArgs: ['--hidden'],
    packaged: true,
    scheme: V3_DESKTOP_PROTOCOL,
    version: '3.0.0-beta.3',
  }

  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    desktopPollMs: 80,
    desktopAutoStartSettleMs: 300,
    openDesktopSettleMs: 300,
    detectDesktop: async () => desktopState === 'running'
      ? { status: 'running', message: 'running', ...baseTarget }
      : { status: 'installed', message: 'installed', ...baseTarget },
    launchDesktop: async (target, url, options) => {
      launchCalls.push({ silent: options?.silent, args: target.silentLaunchArgs, url })
      desktopState = 'running'
    },
  })

  try {
    // 1. Startup sees installed Desktop with silentLaunchArgs -> launches once with silent: true, no embedded Connector.
    const started = await supervisor.start()
    assert.equal(started.ownership, 'delegated')
    assert.equal(started.delegatedKind, 'desktop')
    assert.equal(started.desktop?.status, 'running')
    assert.equal(launchCalls.length, 1)
    assert.equal(launchCalls[0]?.silent, true)
    assert.deepEqual(launchCalls[0]?.args, ['--hidden'])
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false, 'must never spawn embedded connector when Desktop is installed')

    // 2. User manually quits AA Desktop -> roleTimer flips to `installed` without relaunching Desktop or spawning embedded Connector.
    desktopState = 'installed'
    await untilCondition(() => supervisor.snapshot().desktop?.status === 'installed')
    await delay(250)
    const afterQuit = supervisor.snapshot()
    assert.equal(afterQuit.ownership, 'delegated')
    assert.equal(afterQuit.delegatedKind, 'desktop')
    assert.equal(afterQuit.desktop?.status, 'installed')
    assert.equal(afterQuit.desktop?.canOpen, true)
    assert.equal(afterQuit.status, undefined)
    assert.equal(launchCalls.length, 1, 'must NOT zombie-relaunch Desktop after user quits it')
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false, 'must NOT fall back to embedded connector while Desktop stays installed')

    // 3. Explicit user click "Open Agents Anywhere" cold-starts Desktop in foreground (silent: false).
    await supervisor.openDesktop()
    assert.equal(launchCalls.length, 2)
    assert.equal(launchCalls[1]?.silent, false)
    assert.equal(supervisor.snapshot().desktop?.status, 'running')
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor yields without launching when installed Desktop lacks silentLaunchArgs or when connector auto-start is disabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-nosilent-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const launchCalls: number[] = []
  const legacyTarget: DesktopLaunchTarget = {
    executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
    launchArgs: [],
    packaged: true,
    scheme: V3_DESKTOP_PROTOCOL,
  }

  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    desktopPollMs: 0,
    desktopAutoStartSettleMs: 100,
    detectDesktop: async () => ({ status: 'installed', message: 'installed', ...legacyTarget }),
    launchDesktop: async () => { launchCalls.push(1) },
  })

  try {
    const state = await supervisor.start()
    assert.equal(state.ownership, 'delegated')
    assert.equal(state.delegatedKind, 'desktop')
    assert.equal(state.desktop?.status, 'installed')
    assert.equal(state.desktop?.canOpen, true)
    assert.equal(launchCalls.length, 0, 'must not blindly launch a Desktop build without silentLaunchArgs')
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor falls back to installed state (not embedded Connector) when silent Desktop launch throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-launchfail-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const target: DesktopLaunchTarget = {
    executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
    appPath: '/Applications/Agents Anywhere.app',
    launchArgs: [],
    silentLaunchArgs: ['--hidden'],
    packaged: true,
    scheme: V3_DESKTOP_PROTOCOL,
  }

  const supervisor = new ConnectorSupervisor({
    dataDir,
    bridgeHome,
    entryPath: fileURLToPath(new URL('../../lib/connector.js', import.meta.url)),
    desktopPollMs: 0,
    desktopAutoStartSettleMs: 100,
    detectDesktop: async () => ({ status: 'installed', message: 'installed', ...target }),
    launchDesktop: async () => { throw new Error('spawn EACCES') },
  })

  try {
    const state = await supervisor.start()
    assert.equal(state.ownership, 'delegated')
    assert.equal(state.delegatedKind, 'desktop')
    assert.equal(state.desktop?.status, 'installed')
    assert.equal(state.desktop?.canOpen, true)
    assert.match(state.lastError ?? '', /spawn EACCES/u)
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('valueWithTimeout cleans up late-resolved resources and suppresses late rejections after timeout', async () => {
  const closed: string[] = []
  let resolveLate!: (value: { close: () => void }) => void
  const slowResolve = new Promise<{ close: () => void }>(resolve => { resolveLate = resolve })
  const timedOutResult = await valueWithTimeout(slowResolve, 20, late => late.close())
  assert.equal(timedOutResult, undefined)
  resolveLate({ close: () => { closed.push('closed') } })
  await delay(10)
  assert.deepEqual(closed, ['closed'])

  let rejectLate!: (error: Error) => void
  const slowReject = new Promise<string>((_resolve, reject) => { rejectLate = reject })
  const rejectedAfterTimeout = await valueWithTimeout(slowReject, 20)
  assert.equal(rejectedAfterTimeout, undefined)
  rejectLate(new Error('late failure after timeout'))
  await delay(10)

  const fast = await valueWithTimeout(Promise.resolve('ok'), 100, () => { closed.push('unexpected') })
  assert.equal(fast, 'ok')
  assert.deepEqual(closed, ['closed'])
})
