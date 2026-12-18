import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import {
  AapSessionEngine, cap, type AapHandler, type AgentDescriptor, type Session,
} from '@anywhere-labs/aap'
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, createAapMeshServices } from '@anywhere-labs/aap/meshcall'
import { ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { findRouterBinary, LocalRouter, Mesh, mutates, query, Router, service, z } from 'meshcall'
import { generateApiKey } from '../../src/aap/local-router.js'
import { interactionPeer } from '../../src/host/interaction-stream.js'
import { MANAGEMENT_PATH, type ManagementState } from '../../src/management-contract.js'
import { ConnectorProxyStore } from '../../src/proxy/store.js'
import { CONNECTOR_TOOL_MIRROR_NAME } from '../../src/proxy/tool-mirror.js'
import { startHost } from '../fixtures/host.js'

const LOCAL_ADMIN_SERVICE = 'aa.v3.LocalAdmin'
const AGENTS_SERVICE = 'aa.v3.Agents'
const INSTANCE_ID = 'dev_connector_proxy_mock_1'

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(25)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

@service(LOCAL_ADMIN_SERVICE, { targeted: false, description: 'Mock LocalAdmin for connector proxy integration test.' })
class ProxyMockLocalAdmin {
  constructor(
    private readonly dataDir: string,
    private readonly routerUrl: string,
    private readonly businessToken: string,
    private readonly businessTokenId: string,
  ) {}

  @query({ description: 'Status', request: z.object({}), response: z.any() })
  async status() {
    return {
      pid: process.pid,
      instance_nonce: 'mock-proxy-nonce',
      host_mode: 'rpc',
      connector_version: '3.0.0-alpha.1',
      data_dir: this.dataDir,
      started_at: new Date().toISOString(),
      router_url: this.routerUrl,
      http_url: null,
      logged_in: false,
      online: false,
      mode: null,
      needs_enrollment_choice: false,
      server_url: null,
      user: null,
      device_id: INSTANCE_ID,
      device_name: 'ProxyTestHost',
      connection: 'offline',
      last_error: null,
    }
  }

  @mutates({ description: 'Open local tunnel', request: z.any(), response: z.any() })
  async open_local_tunnel(req: { scopes?: string[]; principal?: string }) {
    return {
      router_url: this.routerUrl,
      http_url: null,
      credential: 'mtun_mock',
      device_id: INSTANCE_ID,
      tunnel_id: 'tun_proxy',
      principal: req.principal ?? 'dsh-agent-bridge-client',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    }
  }

  @mutates({ description: 'Issue scoped local token', request: z.any(), response: z.any() })
  async issue_local_token(req: { scopes?: string[]; principal?: string }) {
    return {
      token: this.businessToken,
      token_id: this.businessTokenId,
      principal: req.principal ?? 'dsh-agent-bridge-client',
      router_url: this.routerUrl,
      scopes: req.scopes ?? [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, AGENTS_SERVICE],
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }
  }
}

@service(AGENTS_SERVICE, { targeted: true, description: 'Mock Agents service for connector proxy integration test.' })
class ProxyMockAgents {
  constructor(private readonly agents: Array<Record<string, unknown>>) {}

  @query({ description: 'List agents', request: z.object({}), response: z.any() })
  async list() {
    return { agents: this.agents }
  }

  @query({ description: 'Refresh agents', request: z.object({}), response: z.any() })
  async refresh_scan() {
    return { agents: this.agents }
  }

  @mutates({ description: 'Enable agent', request: z.object({ agent_id: z.string() }), response: z.any() })
  async enable(req: { agent_id: string }) {
    const found = this.agents.find(a => a.agent_id === req.agent_id)
    if (!found) throw new Error(`Unknown agent: ${req.agent_id}`)
    found.enabled = true
    found.status = 'running'
    return found
  }

  @mutates({ description: 'Disable agent', request: z.object({ agent_id: z.string() }), response: z.any() })
  async disable(req: { agent_id: string }) {
    const found = this.agents.find(a => a.agent_id === req.agent_id)
    if (!found) throw new Error(`Unknown agent: ${req.agent_id}`)
    found.enabled = false
    found.status = 'disabled'
    return found
  }
}

async function startMockConnectorForProxy(connectorDataDir: string, workspace: string) {
  await mkdir(connectorDataDir, { recursive: true, mode: 0o700 })
  const serverKey = generateApiKey('server')
  const adminKey = generateApiKey('admin')
  const businessKey = generateApiKey('client')
  const authPath = join(connectorDataDir, 'auth.json')
  await writeFile(authPath, `${JSON.stringify({
    api_keys: [
      {
        id: serverKey.id,
        key_hash: serverKey.keyHash,
        roles: ['server'],
        register: [LOCAL_ADMIN_SERVICE, AGENTS_SERVICE, AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      },
      {
        id: adminKey.id,
        key_hash: adminKey.keyHash,
        roles: ['client'],
        call: [`${LOCAL_ADMIN_SERVICE}/*`, 'meshcall.router.v1.Registry/*'],
      },
      {
        id: businessKey.id,
        key_hash: businessKey.keyHash,
        roles: ['client'],
        call: [`${AGENTS_SERVICE}/*`, `${AAP_MESHCALL_AGENTS_SERVICE}/*`, `${AAP_MESHCALL_SESSIONS_SERVICE}/*`, 'meshcall.router.v1.Registry/*'],
      },
    ],
  }, null, 2)}\n`, { mode: 0o600 })

  const router = await LocalRouter.start({
    binaryPath: findRouterBinary(),
    host: '127.0.0.1',
    port: 0,
    authFile: authPath,
  })
  const routerUrl = router.url

  const engine = new AapSessionEngine()
  const now = () => new Date().toISOString()
  let seq = 0

  const agentList = [
    {
      agent_id: 'dsh',
      name: 'DeepSeek Harness',
      kind: 'builtin',
      protocol: 'aap',
      enabled: true,
      status: 'running',
      sleeping: false,
      restart_required: false,
      last_error: null,
      protocol_version: 1,
      started_at: now(),
      provider_id: null,
      session_count: 0,
      installed: true,
      program: null,
      version: '0.2.3',
    },
    {
      agent_id: 'pi',
      name: 'Pi Agent',
      kind: 'builtin',
      protocol: 'acp',
      enabled: true,
      status: 'running',
      sleeping: false,
      restart_required: false,
      last_error: null,
      protocol_version: 1,
      started_at: now(),
      provider_id: 'pi-acp',
      session_count: 0,
      installed: true,
      program: 'pi',
      version: '0.9.0',
    },
  ]

  const piDescriptor: AgentDescriptor = {
    id: 'pi',
    title: 'Pi Agent',
    version: '0.9.0',
    protocol_version: '0.1',
    status: 'ready',
    auth: { status: 'authenticated', methods: [] },
    capabilities: {
      create_session: cap(true, true),
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      inspect_context: cap(true, true),
    },
  }
  engine.upsertAgent(piDescriptor)

  const sessionCaps = {
    send: cap(true, true),
    steer: cap(true, true),
    queue: cap(true, true),
    interrupt: cap(true, true),
    rename: cap(false, false, 'not needed'),
    delete: cap(true, true),
    fork: cap(false, false, 'not needed'),
    rewind: cap(false, false, 'not needed'),
    set_selections: cap(true, true),
    run_command: cap(true, true),
    input_image: cap(true, true),
    input_audio: cap(false, false, 'text only'),
    input_file: cap(true, true),
  }

  const baseSelections = [
    {
      id: 'model',
      kind: 'single' as const,
      role: 'model',
      label: 'Model',
      value: 'pi-fast',
      options: [
        { value: 'pi-fast', label: 'Pi Fast', description: 'Speedy external model' },
        { value: 'pi-pro', label: 'Pi Pro', description: 'Deep external model' },
      ],
    },
    {
      id: 'effort',
      kind: 'single' as const,
      role: 'effort',
      label: 'Reasoning',
      value: 'medium',
      options: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    },
    {
      id: 'mode',
      kind: 'single' as const,
      role: 'mode',
      label: 'Permissions',
      value: 'default',
      options: [
        { value: 'default', label: 'Ask' },
        { value: 'auto', label: 'Auto' },
        { value: 'bypass', label: 'Full access', tone: 'danger' as const },
      ],
    },
  ]

  let createSessionCalls = 0
  let sendCalls = 0
  let interruptCalls = 0
  const createSelectionsLog: Array<Record<string, unknown> | undefined> = []
  const setSelectionsLog: Array<Record<string, unknown>> = []
  const runCommandLog: Array<{ session_id: string; command_id: string; args?: string }> = []
  const interactLog: Array<{ session_id: string; interaction_id: string; action_id: string }> = []
  const mockCommands = [
    { id: 'compact', name: 'compact', description: 'Compact session context', execution: 'action' as const },
  ]
  let activeInteractionWaiter: ((actionId: string) => void) | undefined
  let activeAbortWaiter: (() => void) | undefined

  const handler: AapHandler = {
    async getAgents() { return { agents: engine.getAgents() } },
    watchAgents(_p, ctx) { return engine.watchAgents(ctx.signal) },
    async authenticate() { return { status: 'authenticated' } },
    async inspectContext(params) {
      return {
        agent: { id: 'pi', title: 'Pi Agent', version: '0.9.0' },
        ...(params.cwd ? { cwd: params.cwd } : {}),
        capabilities: sessionCaps,
        selections: structuredClone(baseSelections),
        commands: mockCommands,
      }
    },
    async getSessions(params) {
      return {
        sessions: engine.listSessions({
          ...(params.agent ? { agent: params.agent } : {}),
          ...(params.cwd ? { cwd: params.cwd } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        }),
      }
    },
    watchSessions(params, ctx) {
      return engine.watchSessions({
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
      }, ctx.signal)
    },
    async getSession(params) { return { session: engine.getSession(params.session_id) } },
    async createSession(params) {
      createSessionCalls++
      createSelectionsLog.push(params.selections as Record<string, unknown> | undefined)
      const id = `pi:sess-${createSessionCalls}`
      const initialSelections = structuredClone(baseSelections).map((sel) => {
        const override = params.selections?.[sel.id]
        return typeof override === 'string' ? { ...sel, value: override } : sel
      })
      const session: Session = {
        id,
        agent: { id: 'pi', title: 'Pi Agent', version: '0.9.0' },
        title: params.title ?? 'Pi Session',
        cwd: params.cwd ?? workspace,
        status: 'idle',
        created_at: now(),
        updated_at: now(),
        capabilities: sessionCaps,
        selections: initialSelections,
        commands: mockCommands,
        actions: [],
      }
      engine.registerSession(session)
      return { session }
    },
    async getSnapshot(params) { return engine.getSnapshot(params.session_id, params.max_turns) },
    async getTimeline(params) { return engine.getTimeline(params) },
    watchSession(params, ctx) { return engine.watchSession(params.session_id, params.max_turns, ctx.signal) },
    async getCommands(params) { return { commands: engine.getCommands(params.session_id) } },
    async getSlots(params) { return { slots: engine.getSlots(params.session_id, params.kinds) } },
    watchSlots(params, ctx) { return engine.watchSlots(params.session_id, params.kinds, ctx.signal) },
    async getSlot(params) { return engine.getSlotSnapshot(params.session_id, params.slot_id, params.max_turns) },
    watchSlot(params, ctx) { return engine.watchSlot(params.session_id, params.slot_id, params.max_turns, ctx.signal) },
    async send(params) {
      return engine.deduplicateSend(params.session_id, params.client_msg_id, async () => {
        sendCalls++
        const text = params.parts.map(p => (p.type === 'text' ? p.text : '')).join('')
        const turnId = `turn-${++seq}`
        const turnSeq = engine.allocateTurnSeq(params.session_id)
        const userId = `user-${++seq}`
        engine.setSessionStatus(params.session_id, 'running')
        engine.upsertTurn(params.session_id, {
          id: turnId,
          seq: turnSeq,
          status: 'running',
          started_at: now(),
          items: [{
            id: userId,
            seq: engine.allocateItemSeq(params.session_id, turnId),
            type: 'user',
            client_msg_id: params.client_msg_id,
            parts: params.parts,
          }],
        })

        void (async () => {
          await delay(20)
          if (text.includes('挂起等待取消')) {
            engine.upsertItem(params.session_id, turnId, {
              id: `msg-${turnSeq}`,
              seq: engine.allocateItemSeq(params.session_id, turnId),
              type: 'message',
              parts: [{ type: 'text', text: '正在挂起' }],
            })
            await new Promise<void>(resolve => { activeAbortWaiter = resolve })
            engine.setSessionStatus(params.session_id, 'idle')
            const cur = engine.getTurn(params.session_id, turnId)!
            engine.upsertTurn(params.session_id, { ...cur, status: 'interrupted', ended_at: now() })
            return
          }

          if (text.includes('全权限测试')) {
            const interactionId = `perm-${turnSeq}`
            engine.putInteraction(params.session_id, {
              id: interactionId,
              role: 'permission',
              blocking: true,
              title: 'Allow running deploy',
              actions: [
                { id: 'allow_once', kind: 'button', label: 'Allow once', tone: 'accent' },
                { id: 'reject', kind: 'button', label: 'Reject', tone: 'danger' },
              ],
              created_at: now(),
            })
            const chosen = await new Promise<string>(resolve => { activeInteractionWaiter = resolve })
            engine.closeInteraction(params.session_id, interactionId)
            engine.upsertItem(params.session_id, turnId, {
              id: `msg-${turnSeq}`,
              seq: engine.allocateItemSeq(params.session_id, turnId),
              type: 'message',
              parts: [{ type: 'text', text: `Auto approved with ${chosen}` }],
            })
            engine.setSessionStatus(params.session_id, 'idle')
            const cur = engine.getTurn(params.session_id, turnId)!
            engine.upsertTurn(params.session_id, { ...cur, status: 'completed', ended_at: now() })
            return
          }

          if (text.includes('继续验证')) {
            engine.upsertChecklistSlot(params.session_id, {
              id: 'todo-slot',
              kind: 'checklist',
              role: 'todo',
              title: 'Tasks',
              status: 'completed',
              updated_at: now(),
            }, [{ id: '1', text: 'Verify follow-up checklist', status: 'completed' }])
            engine.upsertItem(params.session_id, turnId, {
              id: `msg-${turnSeq}`,
              seq: engine.allocateItemSeq(params.session_id, turnId),
              type: 'message',
              parts: [{ type: 'text', text: 'Pi follow-up reply' }],
            })
            engine.setSessionStatus(params.session_id, 'idle')
            const cur = engine.getTurn(params.session_id, turnId)!
            engine.upsertTurn(params.session_id, { ...cur, status: 'completed', ended_at: now() })
            return
          }

          engine.upsertItem(params.session_id, turnId, {
            id: `think-${turnSeq}`,
            seq: engine.allocateItemSeq(params.session_id, turnId),
            type: 'thinking',
            text: 'Checking tests first',
          })
          await delay(20)

          const execId = `tool-exec-${turnSeq}`
          const execSeq = engine.allocateItemSeq(params.session_id, turnId)
          engine.upsertItem(params.session_id, turnId, {
            id: execId,
            seq: execSeq,
            type: 'tool',
            kind: 'execute',
            title: 'Run tests',
            status: 'in_progress',
            input: { command: 'npm test', cwd: workspace },
          })

          const interactionId = `perm-${turnSeq}`
          engine.putInteraction(params.session_id, {
            id: interactionId,
            role: 'permission',
            blocking: true,
            title: 'Allow running npm test',
            summary: 'Execute `npm test` in workspace',
            turn_id: turnId,
            item_id: execId,
            actions: [
              { id: 'allow_once', kind: 'button', label: 'Allow once', tone: 'accent' },
              { id: 'reject', kind: 'button', label: 'Reject', tone: 'danger' },
            ],
            created_at: now(),
          })

          const chosen = await new Promise<string>(resolve => { activeInteractionWaiter = resolve })
          engine.closeInteraction(params.session_id, interactionId)
          engine.upsertItem(params.session_id, turnId, {
            id: execId,
            seq: execSeq,
            type: 'tool',
            kind: 'execute',
            title: 'Run tests',
            status: chosen === 'allow_once' ? 'completed' : 'failed',
            input: { command: 'npm test', cwd: workspace },
            output: { output: '3 tests passed', exitCode: 0 },
          })
          await delay(20)

          engine.upsertItem(params.session_id, turnId, {
            id: `tool-edit-${turnSeq}`,
            seq: engine.allocateItemSeq(params.session_id, turnId),
            type: 'tool',
            kind: 'edit',
            title: 'Edit app.ts',
            status: 'completed',
            locations: [{ path: join(workspace, 'app.ts'), start_line: 1 }],
            diffs: [{ path: join(workspace, 'app.ts'), old_text: 'const x = 1', new_text: 'const x = 2' }],
          })
          await delay(20)

          engine.upsertItem(params.session_id, turnId, {
            id: `msg-${turnSeq}`,
            seq: engine.allocateItemSeq(params.session_id, turnId),
            type: 'message',
            parts: [{ type: 'text', text: 'Pi finished fixing app.ts' }],
          })
          engine.setSessionStatus(params.session_id, 'idle')
          const cur = engine.getTurn(params.session_id, turnId)!
          engine.upsertTurn(params.session_id, { ...cur, status: 'completed', ended_at: now() })
        })()

        return { outcome: 'started', turn_id: turnId, item_id: userId }
      })
    },
    async cancelQueued() { return { ok: true } },
    async promoteQueued() { throw new Error('unsupported') },
    async interrupt() {
      interruptCalls++
      activeAbortWaiter?.()
      activeAbortWaiter = undefined
      return { ok: true }
    },
    async setSelections(params) {
      setSelectionsLog.push(params.values as Record<string, unknown>)
      const updated = engine.updateSession(params.session_id, cur => ({
        ...cur,
        selections: cur.selections.map((sel) => {
          const val = params.values[sel.id]
          return typeof val === 'string' ? { ...sel, value: val } : sel
        }),
      }))
      return { selections: updated.selections }
    },
    async runCommand(params) {
      runCommandLog.push({
        session_id: params.session_id,
        command_id: params.command_id,
        ...(params.args !== undefined ? { args: params.args } : {}),
      })
      return { notice: `Compacted ${params.session_id}` }
    },
    async interact(params) {
      interactLog.push({
        session_id: params.session_id,
        interaction_id: params.interaction_id,
        action_id: params.action_id,
      })
      activeInteractionWaiter?.(params.action_id)
      activeInteractionWaiter = undefined
      return { resolved: true }
    },
    async renameSession(params) {
      return { session: engine.updateSession(params.session_id, cur => ({ ...cur, title: params.title })) }
    },
    async deleteSession(params) {
      engine.deleteSession(params.session_id)
      return { ok: true }
    },
    async forkSession() { throw new Error('unsupported') },
    async rewindSession() { throw new Error('unsupported') },
    async runSessionAction() { return { notice: 'ok' } },
  }

  const adminMesh = new Mesh(new Router(routerUrl), { token: serverKey.key })
  adminMesh.mount(new ProxyMockLocalAdmin(connectorDataDir, routerUrl, businessKey.key, businessKey.id), { accessLog: false })
  const adminServing = await adminMesh.startServing({ accessLog: false })

  const businessMesh = new Mesh(new Router(routerUrl), { token: serverKey.key })
  businessMesh.mount(
    new ProxyMockAgents(agentList),
    ...createAapMeshServices(handler),
    { instanceId: INSTANCE_ID, accessLog: false },
  )
  const businessServing = await businessMesh.startServing({ instanceId: INSTANCE_ID, accessLog: false })

  await writeFile(join(connectorDataDir, 'local-admin.json'), `${JSON.stringify({
    v: 1,
    pid: process.pid,
    instance_nonce: 'mock-proxy-nonce',
    mode: 'rpc',
    connector_version: '3.0.0-alpha.1',
    router_url: routerUrl,
    admin_token: adminKey.key,
  }, null, 2)}\n`, { mode: 0o600 })

  return {
    get createSessionCalls() { return createSessionCalls },
    get sendCalls() { return sendCalls },
    get interruptCalls() { return interruptCalls },
    createSelectionsLog,
    setSelectionsLog,
    runCommandLog,
    interactLog,
    async close() {
      await businessServing.close().catch(() => undefined)
      await businessMesh.close().catch(() => undefined)
      await adminServing.close().catch(() => undefined)
      await adminMesh.close().catch(() => undefined)
      await router.close().catch(() => undefined)
    },
  }
}

test('Connector proxy subagent runs pi inside native DSH subagent with tool cards, approval bubbling, reuse, purpose bypass & abort', { timeout: 60_000 }, async () => {
  const preRoot = await mkdtemp(join(tmpdir(), 'connector-proxy-int-'))
  const preWorkspace = join(preRoot, 'work')
  await mkdir(preWorkspace, { recursive: true })
  const connectorDir = join(preRoot, 'connector-v3')
  const connectorMock = await startMockConnectorForProxy(connectorDir, preWorkspace)

  const host = await startHost({
    subagents: true,
    connectorAutoStart: false,
    connectorDataDir: connectorDir,
  })

  try {
    const mgmtHandler = host.ctx.connection.createSharedFetchHandler('/api')
    const enableOrchesRes = await mgmtHandler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'orchesToggle', enabled: true }),
    }), interactionPeer(host.ctx.connection))
    assert.equal(enableOrchesRes.status, 200)

    // 1. Connector adapter registers only `'connector'` (never per-agent `connector:*` routes) and exposes
    //    one entry per enabled external agent showing its current/default model while routing `{ provider: 'connector', model: 'pi' }`.
    assert.ok(host.ctx.llm.listProviders().some(p => p.id === 'connector'))
    assert.ok(!host.ctx.llm.listProviders().some(p => p.id.startsWith('connector:')))
    const initialModels = await host.ctx.llm.listModels('connector')
    assert.deepEqual(initialModels.map(m => m.id), ['pi'])
    const catalogController = (host.ctx as unknown as {
      get(name: string): {
        catalog(): Promise<{
          groups: Array<{ id: string; name: string; models: Array<{ id: string; name: string; badge?: { text: unknown } }> }>
          routableProviders: string[]
        }>
      } | undefined
    }).get('modelController')
    assert.ok(catalogController)
    let connectorGroup: { id: string; name: string; models: Array<{ id: string; name: string; badge?: { text: unknown } }> } | undefined
    await waitFor(async () => {
      const cat = await catalogController.catalog()
      assert.ok(!cat.groups.some(g => g.id.startsWith('connector:')))
      connectorGroup = cat.groups.find(g => g.id === 'connector')
      return connectorGroup?.models.length === 1 && connectorGroup.models[0]?.name === 'Pi Fast'
    })
    assert.equal(connectorGroup?.name, 'Orches')
    assert.equal(connectorGroup?.models[0]?.id, 'pi')
    assert.equal(connectorGroup?.models[0]?.name, 'Pi Fast')
    assert.equal(connectorGroup?.models[0]?.badge?.text, 'Pi Agent')
    const resolvedPi = await host.ctx.llm.resolveModelInfo('connector', 'pi')
    assert.deepEqual(resolvedPi.inputModalities, ['text', 'image'])
    assert.equal(resolvedPi.name, 'Pi Fast')
    const listTool = host.ctx.tools.get('list_connector_agents', undefined)
    assert.ok(listTool)
    const listedAgents = await listTool.execute({}, {} as never) as { agents: Array<Record<string, unknown>> }
    assert.ok(listedAgents.agents.some(a => a.agentId === 'pi'))

    // Script parent test/text model to delegate via `connector_subagent` on trigger phrase
    const origStream = host.adapter.stream.bind(host.adapter)
    host.adapter.stream = async function* (options: GenerateOptions): AsyncIterable<StreamChunk> {
      const lastMsg = options.messages.at(-1)
      const lastUser = options.messages.findLast(
        m => m.role === 'user' && (!('source' in m) || (m.source as { kind?: string } | undefined)?.kind !== 'runtime-context'),
      )
      const userText = (lastUser?.content ?? []).map(b => (b.type === 'text' ? b.text : '')).join('')
      if (lastMsg?.role !== 'tool' && userText.includes('请派pi助手')) {
        // Parent DSH agent MUST NOT have `connector_tool_mirror` in its tool declarations!
        assert.ok(
          !(options.tools ?? []).some(t => t.name === CONNECTOR_TOOL_MIRROR_NAME),
          'Normal DSH parent agent must not see connector_tool_mirror',
        )
        assert.ok(
          (options.tools ?? []).some(t => t.name === 'connector_subagent'),
          'DSH parent agent should see connector_subagent',
        )
        const id = ToolCallId(randomUUID())
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id,
            name: 'connector_subagent',
            arguments: JSON.stringify({ agent: 'pi', name: 'pi-worker', description: 'Fix app with pi', prompt: 'Fix app.ts' }),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield* origStream(options)
    }

    // Track user-questions/request bubbling to the root agent
    const rootQuestionRequests: AskUserQuestionRequest[] = []
    host.ctx.on('user-questions/request', async (req, next) => {
      const approvalQ = req.questions.find(q => q.header === 'pi' && q.intent?.kind === 'approval')
      if (approvalQ && approvalQ.intent?.kind === 'approval') {
        rootQuestionRequests.push(req)
        return {
          answers: [{ id: approvalQ.id, selected: [approvalQ.intent.approve] }],
        }
      }
      return next()
    }, { global: true })

    // Create root DSH user session & prompt it to spawn connector_subagent -> pi
    const created = await host.ctx.sessionController.create({ cwd: host.workspace })
    const rootSessionId = created.sessionId
    const rootAgent = host.ctx.agents.get(rootSessionId)!
    await host.ctx.sessionController.prompt({
      requestId: randomUUID() as never,
      sessionId: rootSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: '请派pi助手' }],
    }, new AbortController().signal)

    // Wait for child subagent to finish and parent to finish its completion turn
    let childSessionId: SessionId | undefined
    await waitFor(async () => {
      const desc = await host.ctx.subagents.listDescendants(rootSessionId)
      const firstChild = desc.find(item => item.kind === 'child')
      if (firstChild) {
        childSessionId = firstChild.id
      }
      const rootEvents = rootAgent.session.snapshotEvents()
      const settledNotices = rootEvents.filter(
        ev => ev.type === 'user/message' && ev.data.source.kind === 'subagent-settled',
      )
      return settledNotices.length === 1 && rootAgent.status === 'idle'
    })

    assert.ok(childSessionId, 'continuable subagent session should be created')
    const childLog = await host.ctx.sessionQuery.readSession(childSessionId)
    assert.equal(childLog.session.origin, 'subagent')
    const childModelSel = childLog.events.findLast(ev => ev.type === 'model/selection')
    assert.equal(childModelSel?.data.provider, 'connector')
    assert.equal(childModelSel?.data.model, 'pi')

    // 4. Verify mid-turn approval bubbled to the ROOT agent!
    assert.equal(rootQuestionRequests.length, 1)
    assert.equal(rootQuestionRequests[0]?.agent, rootAgent)
    assert.equal(connectorMock.interactLog.length, 1)
    assert.equal(connectorMock.interactLog[0]?.action_id, 'allow_once')

    // 5. Verify child recorded native tool/call & tool/result events + presentCall / presentResult views (live & replay)
    const childEvents = childLog.events
    const toolCalls = childEvents.filter(ev => ev.type === 'tool/call')
    const toolResults = childEvents.filter(ev => ev.type === 'tool/result')
    assert.equal(toolCalls.length, 2)
    assert.equal(toolResults.length, 2)
    assert.equal(toolCalls[0]!.data.name, CONNECTOR_TOOL_MIRROR_NAME)

    const mirrorTool = host.ctx.tools.get(CONNECTOR_TOOL_MIRROR_NAME, undefined)
    assert.ok(mirrorTool?.presentCall && mirrorTool.presentResult, 'global tool registry retains presenters for cold replay')
    const termCallView = mirrorTool.presentCall(JSON.parse(toolCalls[0]!.data.arguments))
    assert.equal(termCallView?.card, 'terminal')
    const termResView = mirrorTool.presentResult(JSON.parse(toolCalls[0]!.data.arguments), {
      content: [...toolResults[0]!.data.message.content],
      isError: false,
      ...(toolResults[0]!.data.meta !== undefined ? { meta: toolResults[0]!.data.meta } : {}),
    })
    assert.equal(termResView?.card, 'terminal')
    assert.equal(termResView.exitCode, 0)
    assert.equal(termResView.output, '3 tests passed')

    const diffResView = mirrorTool.presentResult(JSON.parse(toolCalls[1]!.data.arguments), {
      content: [...toolResults[1]!.data.message.content],
      isError: false,
      ...(toolResults[1]!.data.meta !== undefined ? { meta: toolResults[1]!.data.meta } : {}),
    })
    assert.equal(diffResView?.card, 'diff')
    assert.equal(diffResView.diffs.length, 1)

    // 6. Parent received child's completion notice containing pi's final answer
    const settledMsg = rootAgent.session.snapshotEvents().findLast(
      ev => ev.type === 'user/message' && ev.data.source.kind === 'subagent-settled',
    )
    assert.ok(settledMsg && settledMsg.type === 'user/message')
    const settledText = settledMsg.data.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    assert.match(settledText, /Pi finished fixing app\.ts/)

    // 7. Direct follow-up prompt in child session cold-resumes & reuses the exact same Connector session (no 2nd createSession!)
    await host.ctx.subagents.prompt({
      childSessionId,
      requestId: randomUUID() as never,
      delivery: 'queue',
      content: [{ type: 'text', text: '继续验证 follow-up' }],
    }, new AbortController().signal)

    await waitFor(async () => {
      const log = await host.ctx.sessionQuery.readSession(childSessionId!)
      const assistantMsgs = log.events.filter(ev => ev.type === 'assistant/message')
      return assistantMsgs.length >= 3 && host.ctx.agents.get(childSessionId!) === undefined
    })
    const followUpLog = await host.ctx.sessionQuery.readSession(childSessionId)
    const followUpText = followUpLog.events
      .filter(ev => ev.type === 'assistant/message')
      .flatMap(ev => ev.data.message.content)
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    assert.match(followUpText, /Pi follow-up reply/)
    assert.equal(connectorMock.createSessionCalls, 1, 'follow-up must reuse the persisted Connector session')
    assert.equal(connectorMock.sendCalls, 2)
    assert.ok(
      followUpLog.events.some(ev => ev.type === 'todo/write' && ev.data.todos[0]?.content === 'Verify follow-up checklist'),
      'checklist slot updates sync into DSH todo/write events',
    )

    // 7b. Switching root session to danger-full-access syncs mode='bypass' and auto-approves permission prompts without calling userQuestions
    const questionsBeforeFull = rootQuestionRequests.length
    const permService = host.ctx.get('permissionPresets')
    assert.ok(permService)
    permService.set(rootAgent.session, 'danger-full-access')
    await host.ctx.subagents.prompt({
      childSessionId,
      requestId: randomUUID() as never,
      delivery: 'queue',
      content: [{ type: 'text', text: '全权限测试' }],
    }, new AbortController().signal)
    await waitFor(async () => {
      const log = await host.ctx.sessionQuery.readSession(childSessionId!)
      const assistantMsgs = log.events.filter(ev => ev.type === 'assistant/message')
      return assistantMsgs.length >= 4 && host.ctx.agents.get(childSessionId!) === undefined
    })
    assert.equal(rootQuestionRequests.length, questionsBeforeFull, 'full-access root must not ask userQuestions for permissions')
    assert.equal(connectorMock.interactLog.at(-1)?.action_id, 'allow_once')
    assert.ok(
      connectorMock.setSelectionsLog.some(patch => patch.mode === 'bypass'),
      'full-access preset propagates downstream via setSelections',
    )

    // 8. Auxiliary request (request.purpose !== undefined) routes to DSH default LLM without touching pi
    const sendCountBeforeAux = connectorMock.sendCalls
    const auxChunks: StreamChunk[] = []
    for await (const chunk of host.ctx.llm.stream({
      provider: 'connector',
      model: 'pi',
      purpose: 'test-auxiliary' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize title' }] }],
    })) {
      auxChunks.push(chunk)
    }
    assert.equal(connectorMock.sendCalls, sendCountBeforeAux, 'auxiliary request must never send to pi')
    assert.ok(auxChunks.some(c => c.type === 'finish' && c.reason.kind === 'stop'))

    // 9. Interrupting child turn forwards aap.interrupt to Connector
    await host.ctx.subagents.prompt({
      childSessionId,
      requestId: randomUUID() as never,
      delivery: 'queue',
      content: [{ type: 'text', text: '挂起等待取消' }],
    }, new AbortController().signal)
    await waitFor(() => connectorMock.sendCalls === 4 && host.ctx.agents.get(childSessionId!)?.status === 'running')
    host.ctx.subagents.interrupt(childSessionId, { kind: 'user' })
    await waitFor(() => connectorMock.interruptCalls === 1 && host.ctx.agents.get(childSessionId!) === undefined)
  } finally {
    await host.close()
    await connectorMock.close()
    await rm(preRoot, { recursive: true, force: true })
  }
})

test('Orches per-agent model & reasoning policy governs inspect catalog, connector_subagent validation, AAP selections, and store persistence', { timeout: 60_000 }, async () => {
  const preRoot = await mkdtemp(join(tmpdir(), 'connector-policy-int-'))
  const preWorkspace = join(preRoot, 'work')
  await mkdir(preWorkspace, { recursive: true })
  const connectorDir = join(preRoot, 'connector-v3')
  const connectorMock = await startMockConnectorForProxy(connectorDir, preWorkspace)

  const host = await startHost({
    subagents: true,
    connectorAutoStart: false,
    connectorDataDir: connectorDir,
  })

  try {
    const handler = host.ctx.connection.createSharedFetchHandler('/api')
    const mgmtPost = (body: unknown) => handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), interactionPeer(host.ctx.connection))

    assert.equal((await mgmtPost({ action: 'orchesToggle', enabled: true })).status, 200)

    // 1. Inspect pi catalog via management action
    const inspectRes = await mgmtPost({ action: 'orchesInspectAgentCatalog', agentId: 'pi', refresh: true })
    assert.equal(inspectRes.status, 200)
    const inspectState = await inspectRes.json() as ManagementState
    const piCatalog = inspectState.orches?.agentCatalogs?.pi
    assert.ok(piCatalog)
    assert.deepEqual(piCatalog.models.map(m => m.id), ['pi-fast', 'pi-pro'])
    assert.deepEqual(piCatalog.efforts.map(e => e.value), ['low', 'medium', 'high'])

    // 2. When policy disables selection, connector_subagent rejects explicit model / reasoning_effort overrides
    const createdRoot = await host.ctx.sessionController.create({ cwd: host.workspace })
    const rootAgent = host.ctx.agents.get(createdRoot.sessionId)!
    const permService = host.ctx.get('permissionPresets')
    assert.ok(permService)
    permService.set(rootAgent.session, 'danger-full-access')
    const subagentTool = host.ctx.tools.get('connector_subagent', undefined)
    const listTool = host.ctx.tools.get('list_connector_agents', undefined)
    assert.ok(subagentTool && listTool)

    await assert.rejects(
      () => subagentTool.execute({
        agent: 'pi',
        description: 'Blocked model override',
        prompt: 'Inspect app.ts',
        model: 'pi-pro',
      }, { agent: rootAgent, signal: new AbortController().signal } as never),
      /does not allow/i,
    )

    // 3. Save policy allowing selection of pi-pro (but not pi-fast) and defaultReasoningEffort='high'
    const saveRes = await mgmtPost({
      action: 'orchesSaveAgentPolicy',
      agentId: 'pi',
      policy: {
        defaultModel: 'pi-pro',
        defaultReasoningEffort: 'high',
        allowModelSelection: true,
        allowedModels: ['pi-pro'],
      },
    })
    assert.equal(saveRes.status, 200)

    const listed = await listTool.execute({}, {} as never) as { agents: Array<Record<string, unknown>> }
    const listedPi = listed.agents.find(a => a.agentId === 'pi')
    assert.equal(listedPi?.allowModelSelection, true)
    assert.equal(listedPi?.defaultModel, 'pi-pro')
    assert.equal(listedPi?.defaultReasoningEffort, 'high')
    assert.deepEqual(listedPi?.allowedModels, [{ id: 'pi-pro', label: 'Pi Pro' }])

    // Unlisted model must still be rejected
    await assert.rejects(
      () => subagentTool.execute({
        agent: 'pi',
        description: 'Disallowed model',
        prompt: 'Inspect app.ts',
        model: 'pi-fast',
      }, { agent: rootAgent, signal: new AbortController().signal } as never),
      /not authorized/i,
    )

    // Unsupported effort must be rejected
    await assert.rejects(
      () => subagentTool.execute({
        agent: 'pi',
        description: 'Unsupported effort',
        prompt: 'Inspect app.ts',
        model: 'pi-pro',
        reasoning_effort: 'ultra',
      }, { agent: rootAgent, signal: new AbortController().signal } as never),
      /not supported/i,
    )

    // 4. Launch authorized delegation using explicit model & effort -> propagates into AAP session & ConnectorProxyStore
    const started = await subagentTool.execute({
      agent: 'pi',
      name: 'pi-policy-worker',
      description: 'Run with pi-pro high',
      prompt: 'Check policy test',
      model: 'pi-pro',
      reasoning_effort: 'high',
    }, { agent: rootAgent, signal: new AbortController().signal } as never) as { name: string; model?: string; reasoning_effort?: string }
    assert.equal(started.model, 'pi-pro')
    assert.equal(started.reasoning_effort, 'high')

    await waitFor(() => connectorMock.createSelectionsLog.length > 0 && connectorMock.sendCalls > 0)
    assert.equal(connectorMock.createSelectionsLog[0]?.model, 'pi-pro')
    assert.equal(connectorMock.createSelectionsLog[0]?.effort, 'high')

    await waitFor(async () => {
      const bindings = await new ConnectorProxyStore(host.acpHome).list()
      return bindings.some(b => b.agentId === 'pi' && b.modelId === 'pi-pro' && b.reasoningEffort === 'high')
    })

    // Ensure connector catalog shows one entry for pi reflecting policy defaultModel ('Pi Pro'), without expanding internal models or connector:* routes
    const catalogController = (host.ctx as unknown as {
      get(name: string): {
        catalog(): Promise<{
          groups: Array<{ id: string; name: string; models: Array<{ id: string; name: string; badge?: { text: unknown } }> }>
        }>
      } | undefined
    }).get('modelController')
    const globalCatalog = await catalogController!.catalog()
    assert.ok(!globalCatalog.groups.some(g => g.id.startsWith('connector:')))
    const connectorGroup = globalCatalog.groups.find(g => g.id === 'connector')
    assert.ok(connectorGroup)
    assert.equal(connectorGroup.name, 'Orches')
    assert.equal(connectorGroup.models.length, 1)
    assert.equal(connectorGroup.models[0]?.id, 'pi')
    assert.equal(connectorGroup.models[0]?.name, 'Pi Pro')
    assert.equal(connectorGroup.models[0]?.badge?.text, 'Pi Agent')
  } finally {
    await host.close()
    await connectorMock.close()
    await rm(preRoot, { recursive: true, force: true })
  }
})
