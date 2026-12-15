import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { methods } from '@agentclientprotocol/sdk'
import { applicationId, registerApplication, type Application } from '../../src/applications.js'
import {
  CONNECTOR_LOGS_PATH, CONNECTIONS_PATH, DEFAULT_PLACEMENT_SETTINGS, MANAGEMENT_PATH, OPEN_LOGS_DIR_PATH,
  PLACEMENT_PATH, RUNTIME_LOGS_PATH, STARTUP_DIAGNOSTICS_PATH,
  type ConnectionState, type ConnectorLogPage, type ManagementState, type PlacementSettings,
  type RuntimeLogPage, type StartupFailureDiagnostic,
} from '../../src/management-contract.js'
import { interactionPeer } from '../../src/host/interaction-stream.js'
import { launcherPath } from '../../src/paths.js'
import { ConnectorProxyStore } from '../../src/proxy/store.js'
import { readRecords } from '../../src/endpoint.js'
import { startHost } from '../fixtures/host.js'
import { connect, until } from '../fixtures/client.js'

test('management reads live status, persists settings, repairs the launcher, and unmounts with the plugin', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: object) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), interactionPeer(host.ctx.connection))
    const forbidden = await handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`),
      { ...interactionPeer(host.ctx.connection), principal: { kind: 'remote' } } as unknown as ReturnType<typeof interactionPeer>)
    assert.equal(forbidden.status, 403, 'only the owner can read management state')
    let response = await request()
    assert.equal(response.status, 200)
    const state = await response.json() as ManagementState
    assert.equal(state.ready, true)
    assert.equal(state.connections, 0)
    assert.equal(state.aap?.protocolVersion, '0.1')
    assert.deepEqual(state.aap?.services, ['aap.v1.Agents', 'aap.v1.Sessions'])
    assert.match(state.aap?.routerUrl ?? '', /^ws:\/\/127\.0\.0\.1:\d+$/u)
    assert.match(state.aap?.httpUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+$/u)
    assert.ok(state.aap?.instanceId)
    assert.ok(state.aap?.stdioCommand.endsWith(' --protocol aap'))
    const [record] = await readRecords(host.acpHome)
    assert.ok(record)
    assert.equal(JSON.stringify(state).includes(record.record.token), false)
    response = await request({ action: 'save', settings: { enabled: false, mode: 'desktop', timeoutSeconds: 25, profile: '' } })
    assert.equal(response.status, 200)
    assert.equal(JSON.parse(await readFile(join(host.acpHome, 'startup.json'), 'utf8')).enabled, false)
    response = await request({ action: 'save', settings: { enabled: true, mode: 'cli', timeoutSeconds: 25, profile: 'desktop' } })
    assert.equal(response.status, 400)
    assert.equal(JSON.parse(await readFile(join(host.acpHome, 'startup.json'), 'utf8')).enabled, false)
    await rm(launcherPath(host.acpHome))
    assert.equal((await (await request()).json() as ManagementState).checks[0]?.ok, false)
    response = await request({ action: 'repair' })
    assert.equal(response.status, 200)
    assert.match(await readFile(launcherPath(host.acpHome), 'utf8'), /--home/u)
    await writeFile(join(host.acpHome, 'startup.json'), '{broken')
    const damaged = await (await request()).json() as ManagementState
    assert.equal(damaged.settings.enabled, false)
    assert.ok(damaged.checks.some(check => check.label === 'Startup settings' && !check.ok))
    response = await request({ action: 'save', settings: { enabled: false, mode: 'desktop', timeoutSeconds: 30, profile: '' } })
    assert.equal(response.status, 200, 'the panel can repair damaged settings')
    await host.unload()
    assert.equal((await request()).status, 404)

    // Request diagnostics immediately after reinstall, before waiting for a launcher or endpoint.
    const plugin = await import(new URL('../../lib/index.js', import.meta.url).href) as typeof import('../../src/index.js')
    await host.ctx.plugin(plugin, { home: host.acpHome }).await()
    const firstRead = await request()
    assert.equal(firstRead.status, 200)
    const reinstalled = await firstRead.json() as ManagementState
    assert.equal(reinstalled.ready, true)
    assert.equal(reinstalled.checks.find(check => check.label === 'Launcher')?.ok, true)
  } finally { await host.close() }
})

test('owner-only connection stream pushes client and session changes and closes on unload', { timeout: 60_000 }, async () => {
  const host = await startHost()
  const handler = host.ctx.connection.createSharedFetchHandler('/api')
  const peer = interactionPeer(host.ctx.connection)
  const request = (path: string, signal?: AbortSignal) => handler.fetch(new Request(`http://localhost${path}`, signal ? { signal } : {}), peer)
  const clients: Awaited<ReturnType<typeof connect>>[] = []
  const controller = new AbortController()
  try {
    const forbidden = await handler.fetch(new Request(`http://localhost${CONNECTIONS_PATH}?watch=1`),
      { ...peer, principal: { kind: 'remote' } } as unknown as typeof peer)
    assert.equal(forbidden.status, 403)
    const response = await request(`${CONNECTIONS_PATH}?watch=1`, controller.signal)
    assert.equal(response.status, 200)
    const reader = response.body!.getReader()
    const snapshots: ConnectionState[] = []
    const consumed = (async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return
        buffer += decoder.decode(chunk.value, { stream: true })
        let end: number
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
          if (line) snapshots.push(JSON.parse(line) as ConnectionState)
        }
      }
    })()
    await until(() => snapshots.length > 0, 'initial connection baseline')
    assert.equal(snapshots.at(-1)!.connections, 0)
    const first = await connect(host.acpHome)
    clients.push(first)
    await until(() => snapshots.at(-1)?.clients[0]?.initialized === true, 'initialized client pushed')
    assert.deepEqual(snapshots.at(-1)!.clients[0]!.client, { name: 'test-client', version: '1.0.0' })
    const { sessionId } = await first.connection.agent.request(methods.agent.session.new, { cwd: host.workspace, mcpServers: [] })
    await until(() => snapshots.at(-1)?.sessions === 1, 'new session pushed before its first prompt')
    assert.deepEqual(snapshots.at(-1)!.clients[0]!.sessions[0], { id: sessionId, cwd: host.workspace })
    await first.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: 'private prompt' }] })
    // The minimal Host has no title service; append the same durable event that an official rename writes.
    host.ctx.agents.get(sessionId as never)!.session.append('session/title', {
      title: 'Connection smoke session', messageSeqs: [], source: { kind: 'user' },
    })
    await until(() => snapshots.at(-1)?.clients[0]?.sessions[0]?.title === 'Connection smoke session', 'session title pushed')
    const second = await connect(host.acpHome)
    clients.push(second)
    await second.connection.agent.request(methods.agent.session.resume, { sessionId, cwd: host.workspace, mcpServers: [] })
    await until(() => snapshots.at(-1)?.clients[1]?.sessions.length === 1, 'second client attaches')
    assert.equal(snapshots.at(-1)!.connections, 2)
    assert.equal(snapshots.at(-1)!.sessions, 1, 'shared sessions count once')
    assert.equal(JSON.stringify(snapshots).includes('private prompt'), false)
    const [record] = await readRecords(host.acpHome)
    assert.equal(JSON.stringify(snapshots).includes(record!.record.token), false)
    await first.connection.agent.request(methods.agent.session.close, { sessionId })
    await until(() => snapshots.at(-1)?.clients[0]?.sessions.length === 0, 'session close pushed')
    await second.close()
    await until(() => snapshots.at(-1)?.connections === 1, 'client disconnect pushed')
    assert.equal(snapshots.at(-1)!.sessions, 0)
    assert.deepEqual(await (await request(CONNECTIONS_PATH)).json(), snapshots.at(-1), 'manual refresh reads the same live registry')
    // Cancelled readers release their subscription without trying to close an already-cancelled stream.
    const cancelled = await request(`${CONNECTIONS_PATH}?watch=1`)
    await cancelled.body!.cancel()
    const aborted = new AbortController()
    const abortResponse = await request(`${CONNECTIONS_PATH}?watch=1`, aborted.signal)
    const abortReader = abortResponse.body!.getReader()
    await abortReader.read()
    aborted.abort()
    assert.equal((await abortReader.read()).done, true)
    await host.unload()
    await consumed
    assert.equal((await request(CONNECTIONS_PATH)).status, 404)
  } finally {
    controller.abort()
    await Promise.all(clients.map(client => client.close()))
    await host.close()
  }
})

test('management exposes connector state and persists connectorToggle cleanly', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: object) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), interactionPeer(host.ctx.connection))

    const initialRes = await request()
    assert.equal(initialRes.status, 200)
    const initialState = await initialRes.json() as ManagementState
    assert.equal(initialState.connector?.ownership, 'disabled')
    assert.equal(initialState.connector?.settings.enabled, true)

    const toggleOffRes = await request({ action: 'connectorToggle', enabled: false })
    assert.equal(toggleOffRes.status, 200)
    const afterToggleOff = await toggleOffRes.json() as ManagementState
    assert.equal(afterToggleOff.connector?.ownership, 'disabled')
    assert.equal(afterToggleOff.connector?.settings.enabled, false)
  } finally { await host.close() }
})

test('management detectApplications and removeApplication prune stale entries, report issues, and update startup settings', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: object) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), interactionPeer(host.ctx.connection))

    const sharedScript = launcherPath(host.acpHome)
    const runtime1 = join(host.root, 'App1.app', 'Contents', 'MacOS', 'Electron')
    const runtime2 = join(host.root, 'App2.app', 'Contents', 'MacOS', 'Electron')
    const profile1 = join(host.root, 'profile-1')
    const profileMissing = join(host.root, 'profile-missing')
    await mkdir(join(runtime1, '..'), { recursive: true })
    await mkdir(join(runtime2, '..'), { recursive: true })
    await mkdir(profile1, { recursive: true })
    await writeFile(runtime1, '')
    await writeFile(runtime2, '')

    const app1: Application = {
      id: applicationId(runtime1, join(host.root, 'dsh1'), profile1),
      kind: 'next',
      bundleId: 'test.next',
      name: 'DSH NEXT',
      version: '1.0.0',
      bridgeVersion: '1.0.0',
      dshHome: join(host.root, 'dsh1'),
      profileDirectory: profile1,
      profile: '1',
      background: true,
      registeredAt: '2026-12-01T00:00:00Z',
      launcher: { runtime: runtime1, script: sharedScript, electron: true, dshHome: join(host.root, 'dsh1') },
    }
    const app2: Application = {
      id: applicationId(runtime2, join(host.root, 'dsh2'), profileMissing),
      kind: 'beta',
      bundleId: 'test.beta',
      name: 'Electron',
      version: '1.0.0',
      bridgeVersion: '1.0.0',
      dshHome: join(host.root, 'dsh2'),
      profileDirectory: profileMissing,
      profile: 'missing',
      background: true,
      registeredAt: '2026-12-01T01:00:00Z',
      launcher: { runtime: runtime2, script: sharedScript, electron: true, dshHome: join(host.root, 'dsh2') },
    }
    await registerApplication(host.acpHome, app1)
    await registerApplication(host.acpHome, app2)
    await writeFile(join(host.acpHome, 'apps', `${'f'.repeat(24)}.json`), '{broken')

    // Invalid removeApplication payload returns 400.
    const badRemove = await request({ action: 'removeApplication', applicationId: 'bad-id' })
    assert.equal(badRemove.status, 400)

    // detectApplications prunes broken registration and flags missing profile on app2.
    const detectRes = await request({ action: 'detectApplications' })
    assert.equal(detectRes.status, 200)
    const detectedState = await detectRes.json() as ManagementState
    assert.equal(detectedState.applicationDetection?.pruned, 1)
    assert.deepEqual(detectedState.applications?.map(a => a.id).sort(), [app1.id, app2.id].sort())
    const check1 = detectedState.applicationDetection?.results.find(r => r.id === app1.id)
    const check2 = detectedState.applicationDetection?.results.find(r => r.id === app2.id)
    assert.equal(check1?.ok, true)
    assert.equal(check2?.ok, false)
    assert.deepEqual(check2?.issues, [{ code: 'missing-profile', path: profileMissing }])

    // Set app2 as default, then remove app2 -> defaultApp falls back to app1.
    const setDefaultRes = await request({ action: 'save', settings: { enabled: true, mode: 'desktop', timeoutSeconds: 90, profile: '', defaultApp: app2.id } })
    assert.equal(setDefaultRes.status, 200)
    const removeRes = await request({ action: 'removeApplication', applicationId: app2.id })
    assert.equal(removeRes.status, 200)
    const afterRemove = await removeRes.json() as ManagementState
    assert.deepEqual(afterRemove.applications?.map(a => a.id), [app1.id])
    assert.equal(afterRemove.settings.defaultApp, app1.id)
    assert.equal(afterRemove.applicationDetection, undefined)
  } finally { await host.close() }
})

test('management reads and persists UI entry placement settings', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: unknown) => handler.fetch(new Request(`http://localhost${PLACEMENT_PATH}`, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    interactionPeer(host.ctx.connection))

    const initial = await request()
    assert.equal(initial.status, 200)
    assert.deepEqual(await initial.json() as PlacementSettings, DEFAULT_PLACEMENT_SETTINGS)

    const updated = await request({ conversation: false })
    assert.equal(updated.status, 200)
    assert.deepEqual(await updated.json() as PlacementSettings, { sidebar: false, conversation: false })
    assert.deepEqual(JSON.parse(await readFile(join(host.acpHome, 'placement.json'), 'utf8')), {
      sidebar: false,
      conversation: false,
    })

    const invalid = await request({ sidebar: 'nope' })
    assert.equal(invalid.status, 400)
  } finally { await host.close() }
})

test('management serves owner-only runtime logs, connector bootstrap logs, and startup diagnostics without leaking secrets', { timeout: 60_000 }, async () => {
  const host = await startHost({
    prepare: async acpHome => {
      await mkdir(join(acpHome, 'connector-v3', 'logs'), { recursive: true })
      await writeFile(
        join(acpHome, 'connector-v3', 'logs', 'connector-000001.ndjson'),
        `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), level: 'info', source: 'connector', message: 'connector.seeded', fields: { api_key: 'seeded-secret' } })}\n`,
      )
      await mkdir(join(acpHome, 'logs'), { recursive: true })
      await writeFile(
        join(acpHome, 'logs', 'connector-output.json'),
        JSON.stringify([{ id: 10, time: new Date().toISOString(), text: '[process] seeded bootstrap line' }]),
      )
    },
  })
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const ownerPeer = interactionPeer(host.ctx.connection)
    const remotePeer = { ...ownerPeer, principal: { kind: 'remote' } } as unknown as typeof ownerPeer
    const get = (path: string, peer = ownerPeer) => handler.fetch(new Request(`http://localhost${path}`), peer)
    const post = (path: string, body: string, peer = ownerPeer) => handler.fetch(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }), peer)

    for (const path of [RUNTIME_LOGS_PATH, CONNECTOR_LOGS_PATH, STARTUP_DIAGNOSTICS_PATH]) {
      const forbidden = await get(path, remotePeer)
      assert.equal(forbidden.status, 403, `remote peer must be forbidden on ${path}`)
    }
    const forbiddenOpen = await post(OPEN_LOGS_DIR_PATH, JSON.stringify({ target: 'bridge' }), remotePeer)
    assert.equal(forbiddenOpen.status, 403, `remote peer must be forbidden on ${OPEN_LOGS_DIR_PATH}`)

    const logsRes = await get(RUNTIME_LOGS_PATH)
    assert.equal(logsRes.status, 200)
    const logsPage = await logsRes.json() as RuntimeLogPage
    assert.equal(logsPage.available, true)
    assert.ok(logsPage.items.some(item => item.source === 'bridge' && item.message === 'bridge.listening'))
    assert.ok(logsPage.items.some(item => item.source === 'connector' && item.message === 'connector.seeded'))

    const [record] = await readRecords(host.acpHome)
    assert.ok(record)
    assert.doesNotMatch(JSON.stringify(logsPage), new RegExp(record.record.token, 'u'))
    assert.doesNotMatch(JSON.stringify(logsPage), /seeded-secret/u)

    const filteredRes = await get(`${RUNTIME_LOGS_PATH}?source=connector&minLevel=info`)
    assert.equal(filteredRes.status, 200)
    const filteredPage = await filteredRes.json() as RuntimeLogPage
    assert.equal(filteredPage.items.length, 1)
    assert.equal(filteredPage.items[0]?.source, 'connector')

    const badLogsRes = await get(`${RUNTIME_LOGS_PATH}?source=invalid`)
    assert.equal(badLogsRes.status, 400)

    const bootRes = await get(CONNECTOR_LOGS_PATH)
    assert.equal(bootRes.status, 200)
    const bootPage = await bootRes.json() as ConnectorLogPage
    assert.equal(bootPage.entries.length, 1)
    assert.equal(bootPage.entries[0]?.text, '[process] seeded bootstrap line')

    const badBootRes = await get(`${CONNECTOR_LOGS_PATH}?before=1&after=2`)
    assert.equal(badBootRes.status, 400)

    const diagRes = await get(STARTUP_DIAGNOSTICS_PATH)
    assert.equal(diagRes.status, 200)
    const diags = await diagRes.json() as StartupFailureDiagnostic[]
    assert.deepEqual(diags, [])

    const badOpenTarget = await post(OPEN_LOGS_DIR_PATH, JSON.stringify({ target: '/etc/passwd' }))
    assert.equal(badOpenTarget.status, 400)
    const badOpenBody = await post(OPEN_LOGS_DIR_PATH, '[]')
    assert.equal(badOpenBody.status, 400)

    await host.unload()
    assert.equal((await get(RUNTIME_LOGS_PATH)).status, 404)
    assert.equal((await get(CONNECTOR_LOGS_PATH)).status, 404)
    assert.equal((await get(STARTUP_DIAGNOSTICS_PATH)).status, 404)
    assert.equal((await post(OPEN_LOGS_DIR_PATH, JSON.stringify({ target: 'bridge' }))).status, 404)
  } finally { await host.close() }
})

test('management exposes orches orchestration state, toggles runtime, and manages session bindings', { timeout: 60_000 }, async () => {
  const host = await startHost({ subagents: true })
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: unknown) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    interactionPeer(host.ctx.connection))

    const store = new ConnectorProxyStore(host.acpHome)
    await store.set('dsh-test-1', {
      agentId: 'pi',
      connectorSessionId: 'pi-ext-1',
      cwd: host.workspace,
      title: 'Inspect local repo',
      name: 'inspector',
    })

    const initialRes = await request()
    assert.equal(initialRes.status, 200)
    const initial = await initialRes.json() as ManagementState
    assert.equal(initial.orches?.enabled, false)
    assert.equal(initial.orches?.active, false)
    assert.equal(initial.orches?.providerId, 'connector')
    assert.deepEqual(initial.orches?.tools, [])
    assert.ok(!host.ctx.llm.listProviders().some(p => p.id === 'connector'))
    assert.equal(initial.orches?.bindings.length, 1)
    assert.equal(initial.orches?.bindings[0]?.agentId, 'pi')
    assert.equal(initial.orches?.bindings[0]?.title, 'Inspect local repo')
    assert.equal(initial.orches?.bindings[0]?.name, 'inspector')

    // Enable experimental Orches -> adapter & tools mount dynamically
    const initialEnableRes = await request({ action: 'orchesToggle', enabled: true })
    assert.equal(initialEnableRes.status, 200)
    const initialEnabled = await initialEnableRes.json() as ManagementState
    assert.equal(initialEnabled.orches?.enabled, true)
    assert.equal(initialEnabled.orches?.active, true)
    assert.ok(initialEnabled.orches?.tools.includes('connector_subagent'))
    assert.ok(host.ctx.llm.listProviders().some(p => p.id === 'connector'))

    // Save per-agent model policy and verify persistence across orchesToggle
    const savePolicyRes = await request({
      action: 'orchesSaveAgentPolicy',
      agentId: 'pi',
      policy: {
        defaultModel: 'pi-pro',
        defaultReasoningEffort: 'high',
        allowModelSelection: true,
        allowedModels: ['pi-fast', 'pi-pro'],
      },
    })
    assert.equal(savePolicyRes.status, 200)
    const afterSavePolicy = await savePolicyRes.json() as ManagementState
    assert.deepEqual(afterSavePolicy.orches?.agentPolicies?.pi, {
      defaultModel: 'pi-pro',
      defaultReasoningEffort: 'high',
      allowModelSelection: true,
      allowedModels: ['pi-fast', 'pi-pro'],
    })

    // Invalid policies must fail cleanly (400)
    assert.equal((await request({
      action: 'orchesSaveAgentPolicy',
      agentId: 'pi',
      policy: { allowModelSelection: true, allowedModels: [] },
    })).status, 400)
    assert.equal((await request({
      action: 'orchesSaveAgentPolicy',
      agentId: 'dsh',
      policy: { allowModelSelection: false, allowedModels: [] },
    })).status, 400)

    // Disable Orches -> adapter & tools unmount immediately AND agentPolicies remain preserved
    const disableRes = await request({ action: 'orchesToggle', enabled: false })
    assert.equal(disableRes.status, 200)
    const disabled = await disableRes.json() as ManagementState
    assert.equal(disabled.orches?.enabled, false)
    assert.equal(disabled.orches?.active, false)
    assert.deepEqual(disabled.orches?.tools, [])
    assert.ok(!host.ctx.llm.listProviders().some(p => p.id === 'connector'))
    assert.equal(disabled.orches?.agentPolicies?.pi?.defaultModel, 'pi-pro')

    // Re-enable Orches -> adapter & tools re-mount dynamically
    const enableRes = await request({ action: 'orchesToggle', enabled: true })
    assert.equal(enableRes.status, 200)
    const enabled = await enableRes.json() as ManagementState
    assert.equal(enabled.orches?.enabled, true)
    assert.equal(enabled.orches?.active, true)
    assert.ok(enabled.orches?.tools.includes('connector_subagent'))
    assert.ok(host.ctx.llm.listProviders().some(p => p.id === 'connector'))

    // Remove & clear session bindings
    const removeRes = await request({ action: 'orchesRemoveBinding', dshSessionId: 'dsh-test-1' })
    assert.equal(removeRes.status, 200)
    const afterRemove = await removeRes.json() as ManagementState
    assert.deepEqual(afterRemove.orches?.bindings, [])
  } finally { await host.close() }
})

test('management persists valid cliWeb settings, prunes non-CLI entries, and rejects invalid hosts/ports', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: object) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), interactionPeer(host.ctx.connection))

    const sharedScript = launcherPath(host.acpHome)
    const nodeRuntime = join(host.root, 'bin', 'node')
    const cliEntry = join(host.root, 'cli', 'lib', 'bin.js')
    const desktopRuntime = join(host.root, 'App.app', 'Contents', 'MacOS', 'DSH')
    const cliProfile = join(host.root, 'dsh', 'profiles', 'web')
    const desktopProfile = join(host.root, 'dsh', 'profiles', 'desktop')
    for (const dir of [join(nodeRuntime, '..'), join(cliEntry, '..'), join(desktopRuntime, '..'), cliProfile, desktopProfile]) {
      await mkdir(dir, { recursive: true })
    }
    await writeFile(nodeRuntime, '')
    await writeFile(cliEntry, '')
    await writeFile(desktopRuntime, '')

    const cliApp: Application = {
      id: applicationId(nodeRuntime, join(host.root, 'dsh'), cliProfile),
      kind: 'cli',
      bundleId: '@deepseek-ai/dsh',
      name: 'DSH CLI',
      version: '0.2.3-alpha.4',
      bridgeVersion: '1.0.3',
      dshHome: join(host.root, 'dsh'),
      profileDirectory: cliProfile,
      profile: 'web',
      background: true,
      registeredAt: '2026-12-11T00:00:00Z',
      launcher: { runtime: nodeRuntime, electron: false, script: sharedScript, dshHome: join(host.root, 'dsh') },
      cliEntry,
    }
    const desktopApp: Application = {
      id: applicationId(desktopRuntime, join(host.root, 'dsh'), desktopProfile),
      kind: 'official',
      bundleId: 'com.deepseek.dsh',
      name: 'DeepSeek Harness',
      version: '0.2.2',
      bridgeVersion: '1.0.3',
      dshHome: join(host.root, 'dsh'),
      profileDirectory: desktopProfile,
      profile: 'desktop',
      background: false,
      registeredAt: '2026-12-11T00:00:00Z',
      launcher: { runtime: desktopRuntime, electron: true, script: sharedScript, dshHome: join(host.root, 'dsh') },
    }
    await registerApplication(host.acpHome, cliApp)
    await registerApplication(host.acpHome, desktopApp)

    const unknownId = 'f'.repeat(24)
    const validRes = await request({
      action: 'save',
      settings: {
        enabled: true,
        mode: 'desktop',
        timeoutSeconds: 90,
        profile: '',
        defaultApp: cliApp.id,
        cliWeb: {
          [cliApp.id]: { host: '10.0.0.7', port: 8080, command: '  dsh --profile work --no-open  ' },
          [desktopApp.id]: { host: '127.0.0.1', port: 8081 },
          [unknownId]: { port: 8082 },
        },
      },
    })
    assert.equal(validRes.status, 200)
    const savedState = await validRes.json() as ManagementState
    assert.deepEqual(savedState.settings.cliWeb, {
      [cliApp.id]: { host: '10.0.0.7', port: 8080, command: 'dsh --profile work --no-open' },
    })
    assert.deepEqual(JSON.parse(await readFile(join(host.acpHome, 'startup.json'), 'utf8')).cliWeb, {
      [cliApp.id]: { host: '10.0.0.7', port: 8080, command: 'dsh --profile work --no-open' },
    })

    for (const badCliWeb of [
      { [cliApp.id]: { host: '0.0.0.0', port: 8080 } },
      { [cliApp.id]: { host: 'localhost', port: 8080 } },
      { [cliApp.id]: { port: 80 } },
      { [cliApp.id]: { command: 'echo a\necho b' } },
    ]) {
      const badRes = await request({
        action: 'save',
        settings: {
          enabled: true,
          mode: 'desktop',
          timeoutSeconds: 90,
          profile: '',
          defaultApp: cliApp.id,
          cliWeb: badCliWeb,
        },
      })
      assert.equal(badRes.status, 400)
    }
  } finally { await host.close() }
})

test('management allows disabling and re-enabling autostart in non-Electron Web hosts and clears stale defaultApp', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: object) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), interactionPeer(host.ctx.connection))

    const initial = await (await request()).json() as ManagementState
    assert.equal(initial.desktopAvailable, false)
    assert.deepEqual(initial.applications, [])

    // 1. Disable autostart in Web host with no registered applications.
    const disableRes = await request({
      action: 'save',
      settings: { enabled: false, mode: 'desktop', timeoutSeconds: 90, profile: '' },
    })
    assert.equal(disableRes.status, 200)
    assert.equal((await disableRes.json() as ManagementState).settings.enabled, false)
    assert.equal(JSON.parse(await readFile(join(host.acpHome, 'startup.json'), 'utf8')).enabled, false)

    // 2. Re-enable autostart in the same Web host without desktopAvailable or registered applications.
    const reenableRes = await request({
      action: 'save',
      settings: { enabled: true, mode: 'desktop', timeoutSeconds: 90, profile: '' },
    })
    assert.equal(reenableRes.status, 200)
    const reenabled = await reenableRes.json() as ManagementState
    assert.equal(reenabled.settings.enabled, true)
    assert.equal(JSON.parse(await readFile(join(host.acpHome, 'startup.json'), 'utf8')).enabled, true)

    // 3. Stale defaultApp already persisted while disabled does not block re-enabling and is pruned.
    const staleId = 'a'.repeat(24)
    await writeFile(join(host.acpHome, 'startup.json'), JSON.stringify({
      enabled: false,
      mode: 'desktop',
      timeoutSeconds: 90,
      profile: '',
      defaultApp: staleId,
    }))
    const recoverRes = await request({
      action: 'save',
      settings: { enabled: true, mode: 'desktop', timeoutSeconds: 90, profile: '', defaultApp: staleId },
    })
    assert.equal(recoverRes.status, 200)
    const recovered = await recoverRes.json() as ManagementState
    assert.equal(recovered.settings.enabled, true)
    assert.equal(recovered.settings.defaultApp, undefined)
    const recoveredDisk = JSON.parse(await readFile(join(host.acpHome, 'startup.json'), 'utf8')) as Record<string, unknown>
    assert.equal(recoveredDisk.enabled, true)
    assert.equal(recoveredDisk.defaultApp, undefined)

    // 4. Explicitly selecting a different unavailable application while enabled still fails with 400.
    const explicitMissingRes = await request({
      action: 'save',
      settings: { enabled: true, mode: 'desktop', timeoutSeconds: 90, profile: '', defaultApp: 'b'.repeat(24) },
    })
    assert.equal(explicitMissingRes.status, 400)
    assert.match(((await explicitMissingRes.json()) as { error?: string }).error ?? '', /no longer available/u)

    // 5. With a registered CLI Web app, toggling off and back on keeps defaultApp resolved.
    const sharedScript = launcherPath(host.acpHome)
    const nodeRuntime = join(host.root, 'bin', 'node')
    const cliEntry = join(host.root, 'cli', 'lib', 'bin.js')
    const cliProfile = join(host.root, 'dsh', 'profiles', 'web')
    for (const dir of [join(nodeRuntime, '..'), join(cliEntry, '..'), cliProfile]) {
      await mkdir(dir, { recursive: true })
    }
    await writeFile(nodeRuntime, '')
    await writeFile(cliEntry, '')
    const cliApp: Application = {
      id: applicationId(nodeRuntime, join(host.root, 'dsh'), cliProfile),
      kind: 'cli',
      bundleId: '@deepseek-ai/dsh',
      name: 'DSH CLI',
      version: '0.2.3-alpha.4',
      bridgeVersion: '1.1.1',
      dshHome: join(host.root, 'dsh'),
      profileDirectory: cliProfile,
      profile: 'web',
      background: true,
      registeredAt: '2026-12-12T00:00:00Z',
      launcher: { runtime: nodeRuntime, electron: false, script: sharedScript, dshHome: join(host.root, 'dsh') },
      cliEntry,
    }
    await registerApplication(host.acpHome, cliApp)

    const offWithApp = await request({
      action: 'save',
      settings: { enabled: false, mode: 'desktop', timeoutSeconds: 90, profile: '' },
    })
    assert.equal(offWithApp.status, 200)
    const onWithApp = await request({
      action: 'save',
      settings: { enabled: true, mode: 'desktop', timeoutSeconds: 90, profile: '' },
    })
    assert.equal(onWithApp.status, 200)
    const finalState = await onWithApp.json() as ManagementState
    assert.equal(finalState.settings.enabled, true)
    assert.equal(finalState.defaultApp, cliApp.id)
  } finally { await host.close() }
})

test('management persists stream optimization preference and applies it live', { timeout: 30_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: unknown) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    interactionPeer(host.ctx.connection))

    const initialRes = await request()
    assert.equal(initialRes.status, 200)
    const initial = await initialRes.json() as ManagementState
    assert.deepEqual(initial.streamSettings, { optimizeLargeOutput: true })

    const disableRes = await request({ action: 'saveStream', streamSettings: { optimizeLargeOutput: false } })
    assert.equal(disableRes.status, 200)
    const disabled = await disableRes.json() as ManagementState
    assert.deepEqual(disabled.streamSettings, { optimizeLargeOutput: false })
    const diskOff = JSON.parse(await readFile(join(host.acpHome, 'stream.json'), 'utf8')) as Record<string, unknown>
    assert.equal(diskOff.optimizeLargeOutput, false)

    const invalidRes = await request({ action: 'saveStream', streamSettings: { optimizeLargeOutput: 'nope' } })
    assert.equal(invalidRes.status, 400)

    const enableRes = await request({ action: 'saveStream', streamSettings: { optimizeLargeOutput: true } })
    assert.equal(enableRes.status, 200)
    const enabled = await enableRes.json() as ManagementState
    assert.deepEqual(enabled.streamSettings, { optimizeLargeOutput: true })
  } finally { await host.close() }
})

test('management defaults uiSettings to simple, persists saveUiSettings, migrates legacy developer, and rejects invalid modes', { timeout: 60_000 }, async () => {
  const host = await startHost()
  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const request = (body?: object) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), interactionPeer(host.ctx.connection))

    const initial = await (await request()).json() as ManagementState
    assert.deepEqual(initial.uiSettings, { mode: 'simple' })

    const detailedRes = await request({ action: 'saveUiSettings', uiSettings: { mode: 'detailed' } })
    assert.equal(detailedRes.status, 200)
    const detailedState = await detailedRes.json() as ManagementState
    assert.deepEqual(detailedState.uiSettings, { mode: 'detailed' })
    assert.deepEqual(JSON.parse(await readFile(join(host.acpHome, 'ui-settings.json'), 'utf8')), { mode: 'detailed' })

    const simpleRes = await request({ action: 'saveUiSettings', uiSettings: { mode: 'simple' } })
    assert.equal(simpleRes.status, 200)
    assert.deepEqual((await simpleRes.json() as ManagementState).uiSettings, { mode: 'simple' })

    const legacyRes = await request({ action: 'saveUiSettings', uiSettings: { mode: 'developer' } })
    assert.equal(legacyRes.status, 200)
    assert.deepEqual((await legacyRes.json() as ManagementState).uiSettings, { mode: 'detailed' })

    const badRes = await request({ action: 'saveUiSettings', uiSettings: { mode: 'pro' } })
    assert.equal(badRes.status, 400)
  } finally { await host.close() }
})
