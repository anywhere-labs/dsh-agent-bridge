import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { findRouterBinary, LocalRouter, Mesh, mutates, query, Router, service, z } from 'meshcall'
import { generateApiKey } from '../../src/aap/local-router.js'
import { writeConnectorSettings } from '../../src/connector-settings.js'
import { BUNDLED_CONNECTOR_META } from '../../src/connector-bundled-meta.js'
import { ConnectorSupervisor, resolveLoginServerUrl, sanitizeAvatarUrl, type RemoteUserProfile } from '../../src/connector-supervisor.js'
import type { DesktopDetection, DesktopLaunchTarget } from '../../src/desktop/detect.js'
import { V3_DESKTOP_PROTOCOL } from '../../src/desktop/launch.js'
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
    assert.equal(started.status.connectorVersion, BUNDLED_CONNECTOR_META.version)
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

test('ConnectorSupervisor yields cleanly when Desktop is installed but not running, and launches Desktop on demand', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-installed-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const launched: Array<{ target: DesktopLaunchTarget; url: string }> = []
  let detection: DesktopDetection = {
    status: 'installed',
    message: '检测到已安装 Agents Anywhere 桌面端（未启动），已交由桌面端管理；请启动桌面端。',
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
    detectDesktop: async () => detection,
    launchDesktop: async (target, url) => { launched.push({ target, url }) },
  })

  try {
    const state = await supervisor.start()
    assert.equal(state.ownership, 'delegated')
    assert.equal(state.delegatedKind, 'desktop')
    assert.equal(state.desktop?.status, 'installed')
    assert.equal(state.desktop?.canOpen, true)
    assert.equal(state.status, undefined)
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false, 'must not spawn embedded connector when Desktop is installed')

    const enabledState = await supervisor.setEnabled(true)
    assert.equal(enabledState.ownership, 'delegated')
    assert.equal(enabledState.desktop?.status, 'installed')
    assert.equal(existsSync(join(dataDir, 'local-admin.json')), false)

    await assert.rejects(() => supervisor.loginStart(), /managed by Agents Anywhere Desktop/u)

    const opened = await supervisor.openDesktop()
    assert.equal(opened.url, `${V3_DESKTOP_PROTOCOL}://`)
    assert.equal(launched.length, 1)
    assert.equal(launched[0]?.target.executablePath, '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere')

    // Once Desktop starts running, status transitions to running.
    detection = {
      status: 'running',
      message: 'Agents Anywhere 桌面端正在运行，已交由桌面端管理本机设备。',
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
      scheme: V3_DESKTOP_PROTOCOL,
    }
    const running = await supervisor.refresh()
    assert.equal(running.ownership, 'delegated')
    assert.equal(running.desktop?.status, 'running')
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ConnectorSupervisor stops embedded Connector when Desktop becomes installed and recovers only when absent', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-installed-transition-'))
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
    const firstPid = started.status!.pid
    assert.equal(processAlive(firstPid), true)

    detection = {
      status: 'installed',
      message: 'installed',
      executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
      launchArgs: [],
      packaged: true,
      scheme: V3_DESKTOP_PROTOCOL,
    }
    const yielded = await supervisor.refresh()
    assert.equal(yielded.ownership, 'delegated')
    assert.equal(yielded.delegatedKind, 'desktop')
    assert.equal(yielded.desktop?.status, 'installed')
    assert.equal(yielded.status, undefined)
    assert.equal(processAlive(firstPid), false)

    // If Desktop is uninstalled (absent), embedded Connector starts again.
    detection = { status: 'absent', message: 'absent' }
    const recovered = await supervisor.refresh()
    assert.equal(recovered.ownership, 'managed')
    assert.equal(recovered.desktop?.status, 'absent')
    assert.ok(recovered.status && recovered.status.pid > 0 && recovered.status.pid !== firstPid)
    assert.equal(processAlive(recovered.status.pid), true)
  } finally {
    await supervisor.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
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

test('ConnectorSupervisor openDesktop waits for installed Desktop cold-start to settle into running state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conn-desktop-settle-'))
  const bridgeHome = join(dir, 'bridge')
  const dataDir = join(dir, 'connector-v3')
  await mkdir(bridgeHome, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  let detection: DesktopDetection = {
    status: 'installed',
    message: 'installed',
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
    openDesktopSettleMs: 1_000,
    detectDesktop: async () => detection,
    launchDesktop: async () => {
      setTimeout(() => {
        detection = {
          status: 'running',
          message: 'running',
          executablePath: '/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere',
          launchArgs: [],
          packaged: true,
          scheme: V3_DESKTOP_PROTOCOL,
        }
      }, 60)
    },
  })

  try {
    const initial = await supervisor.start()
    assert.equal(initial.desktop?.status, 'installed')
    await supervisor.openDesktop()
    const settled = supervisor.snapshot()
    assert.equal(settled.ownership, 'delegated')
    assert.equal(settled.desktop?.status, 'running')
  } finally {
    await supervisor.close().catch(() => undefined)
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
