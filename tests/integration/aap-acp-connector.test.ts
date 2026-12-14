import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { client as acpClient, methods, ndJsonStream, type SessionNotification } from '@agentclientprotocol/sdk'
import {
  AapSessionEngine, cap, type AapHandler, type AgentDescriptor, type Session,
} from '@anywhere-labs/aap'
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, createAapMeshServices } from '@anywhere-labs/aap/meshcall'
import { findRouterBinary, LocalRouter, Mesh, mutates, query, Router, service, z } from 'meshcall'
import { generateApiKey } from '../../src/aap/local-router.js'
import { stdioScript } from '../fixtures/client.js'

const execFileAsync = promisify(execFile)

const LOCAL_ADMIN_SERVICE = 'aa.v3.LocalAdmin'
const AGENTS_SERVICE = 'aa.v3.Agents'
const INSTANCE_ID = 'dev_connector_mock_1'

interface MutableAgentState {
  agent_id: string
  name: string
  kind: 'builtin' | 'custom'
  protocol: 'acp' | 'aap'
  enabled: boolean
  status: 'disabled' | 'starting' | 'running' | 'error'
  sleeping: boolean
  restart_required: boolean
  last_error: string | null
  protocol_version: number | null
  started_at: string | null
  provider_id: string | null
  session_count: number
  installed: boolean
  program: string | null
  version: string | null
}

@service(LOCAL_ADMIN_SERVICE, { targeted: false, description: 'Mock LocalAdmin for connector ACP bridge integration test.' })
class MockLocalAdmin {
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
      instance_nonce: 'mock-connector-nonce',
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
      device_name: 'TestHost',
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
      tunnel_id: 'tun_1',
      principal: req.principal ?? 'local_client',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    }
  }

  @mutates({ description: 'Issue scoped local token', request: z.any(), response: z.any() })
  async issue_local_token(req: { scopes?: string[]; principal?: string }) {
    return {
      token: this.businessToken,
      token_id: this.businessTokenId,
      principal: req.principal ?? 'local_client',
      router_url: this.routerUrl,
      scopes: req.scopes ?? [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, AGENTS_SERVICE],
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }
  }
}

@service(AGENTS_SERVICE, { targeted: true, description: 'Mock Agents service for connector ACP bridge integration test.' })
class MockConnectorAgents {
  constructor(readonly agents: MutableAgentState[]) {}

  private find(agentId: string): MutableAgentState {
    const found = this.agents.find(a => a.agent_id === agentId)
    if (!found) throw new Error(`Unknown agent: ${agentId}`)
    return found
  }

  @query({ description: 'List agents', request: z.object({}), response: z.any() })
  async list() {
    return { agents: this.agents }
  }

  @query({ description: 'Rescan agents', request: z.object({}), response: z.any() })
  async refresh_scan() {
    return { agents: this.agents }
  }

  @mutates({ description: 'Enable agent', request: z.object({ agent_id: z.string() }), response: z.any() })
  async enable(req: { agent_id: string }) {
    const agent = this.find(req.agent_id)
    agent.enabled = true
    agent.status = 'starting'
    setTimeout(() => {
      agent.status = 'running'
      agent.started_at = new Date().toISOString()
    }, 60).unref()
    return agent
  }

  @mutates({ description: 'Disable agent', request: z.object({ agent_id: z.string() }), response: z.any() })
  async disable(req: { agent_id: string }) {
    const agent = this.find(req.agent_id)
    agent.enabled = false
    agent.status = 'disabled'
    return agent
  }
}

function createMockPiHandler(workspace: string): AapHandler {
  const engine = new AapSessionEngine()
  const now = () => new Date().toISOString()
  let seq = 0

  const descriptor: AgentDescriptor = {
    id: 'pi',
    title: 'Pi',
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
  engine.upsertAgent(descriptor)

  const sessionCaps = {
    send: cap(true, true),
    steer: cap(true, true),
    queue: cap(true, true),
    interrupt: cap(true, true),
    rename: cap(true, true),
    delete: cap(true, true),
    fork: cap(true, true),
    rewind: cap(false, false),
    set_selections: cap(true, true),
    run_command: cap(true, true),
    input_image: cap(true, true),
    input_audio: cap(false, false),
    input_file: cap(true, true),
  }

  return {
    async getAgents() { return { agents: engine.getAgents() } },
    watchAgents(_p, ctx) { return engine.watchAgents(ctx.signal) },
    async authenticate() { return { status: 'authenticated' } },
    async inspectContext(params) {
      return {
        agent: { id: 'pi', title: 'Pi', version: '0.9.0' },
        ...(params.cwd ? { cwd: params.cwd } : {}),
        capabilities: sessionCaps,
        selections: [{
          id: 'model',
          kind: 'single',
          role: 'model',
          label: 'Model',
          value: 'pi-sonnet',
          options: [{ value: 'pi-sonnet', label: 'Pi Sonnet' }],
        }],
        commands: [],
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
      const id = `pi:sess-${++seq}`
      const session: Session = {
        id,
        agent: { id: 'pi', title: 'Pi', version: '0.9.0' },
        title: params.title ?? 'Pi Session',
        cwd: params.cwd ?? workspace,
        status: 'idle',
        created_at: now(),
        updated_at: now(),
        capabilities: sessionCaps,
        selections: [{
          id: 'model',
          kind: 'single',
          role: 'model',
          label: 'Model',
          value: 'pi-sonnet',
          options: [{ value: 'pi-sonnet', label: 'Pi Sonnet' }],
        }],
        commands: [],
        actions: [],
      }
      engine.registerSession(session)
      return { session }
    },
    async renameSession(params) {
      return { session: engine.updateSession(params.session_id, cur => ({ ...cur, title: params.title })) }
    },
    async deleteSession(params) {
      engine.deleteSession(params.session_id)
      return { ok: true }
    },
    async forkSession(params) {
      const orig = engine.getSession(params.session_id)
      const forked: Session = { ...orig, id: `pi:fork-${++seq}`, title: `${orig.title} Fork` }
      engine.registerSession(forked)
      return { session: forked }
    },
    async rewindSession() { throw new Error('unsupported') },
    async runSessionAction() { return { notice: 'ok' } },
    async getSnapshot(params) { return engine.getSnapshot(params.session_id, params.max_turns) },
    async getTimeline(params) { return engine.getTimeline(params) },
    watchSession(params, ctx) { return engine.watchSession(params.session_id, params.max_turns, ctx.signal) },
    async getCommands(params) { return { commands: engine.getCommands(params.session_id) } },
    async getSlots(params) { return { slots: engine.getSlots(params.session_id, params.kinds) } },
    watchSlots(params, ctx) { return engine.watchSlots(params.session_id, params.kinds, ctx.signal) },
    async send(params) {
      return engine.deduplicateSend(params.session_id, params.client_msg_id, async () => {
        const turnId = `turn-${++seq}`
        const userId = `user-${++seq}`
        engine.setSessionStatus(params.session_id, 'running')
        engine.upsertTurn(params.session_id, {
          id: turnId,
          seq: engine.allocateTurnSeq(params.session_id),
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
          const toolId = `tool-${turnId}`
          const toolSeq = engine.allocateItemSeq(params.session_id, turnId)
          engine.upsertItem(params.session_id, turnId, {
            id: toolId,
            seq: toolSeq,
            type: 'tool',
            title: 'Check git status',
            kind: 'execute',
            status: 'in_progress',
          })
          await delay(20)
          engine.upsertItem(params.session_id, turnId, {
            id: toolId,
            seq: toolSeq,
            type: 'tool',
            title: 'Check git status',
            kind: 'execute',
            status: 'completed',
            output: 'clean',
          })
          const msgId = `msg-${turnId}`
          const msgSeq = engine.allocateItemSeq(params.session_id, turnId)
          engine.upsertItem(params.session_id, turnId, {
            id: msgId,
            seq: msgSeq,
            type: 'message',
            parts: [{ type: 'text', text: 'Pi says ' }],
          })
          await delay(15)
          engine.upsertItem(params.session_id, turnId, {
            id: msgId,
            seq: msgSeq,
            type: 'message',
            parts: [{ type: 'text', text: 'Pi says hello from Connector!' }],
          })
          engine.setSessionStatus(params.session_id, 'idle')
          const turn = engine.getTurn(params.session_id, turnId)!
          engine.upsertTurn(params.session_id, { ...turn, status: 'completed', ended_at: now() })
        })()
        return { outcome: 'started', turn_id: turnId, item_id: userId }
      })
    },
    async cancelQueued() { return { ok: true } },
    async promoteQueued() { throw new Error('unsupported') },
    async interrupt() { return { ok: true } },
    async setSelections(params) {
      const updated = engine.updateSession(params.session_id, cur => ({
        ...cur,
        selections: cur.selections.map(s => (params.values[s.id] !== undefined ? { ...s, value: params.values[s.id] as string } : s)),
      }))
      return { selections: updated.selections }
    },
    async runCommand() { return {} },
    async interact() { return { resolved: true } },
    async getSlot(params) { return engine.getSlotSnapshot(params.session_id, params.slot_id, params.max_turns) },
    watchSlot(params, ctx) { return engine.watchSlot(params.session_id, params.slot_id, params.max_turns, ctx.signal) },
  }
}

test('stdio --list-agents, --check, and --agent pi speak ACP over local Connector MeshCall', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-aap-acp-int-'))
  const dataDir = join(dir, 'connector-v3')
  const workspace = join(dir, 'workspace')
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspace, { recursive: true })

  const serverKey = generateApiKey('server')
  const adminKey = generateApiKey('admin')
  const businessKey = generateApiKey('client')
  const authPath = join(dir, 'auth.json')
  await writeFile(authPath, JSON.stringify({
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
  }), { mode: 0o600 })

  const router = await LocalRouter.start({
    binaryPath: findRouterBinary(),
    host: '127.0.0.1',
    port: 0,
    authFile: authPath,
  })

  const agentsState: MutableAgentState[] = [{
    agent_id: 'pi',
    name: 'Pi',
    kind: 'builtin',
    protocol: 'acp',
    enabled: false,
    status: 'disabled',
    sleeping: false,
    restart_required: false,
    last_error: null,
    protocol_version: 1,
    started_at: null,
    provider_id: null,
    session_count: 0,
    installed: true,
    program: '/usr/local/bin/pi',
    version: '0.9.0',
  }]

  const adminMesh = new Mesh(new Router(router.url), { token: serverKey.key })
  adminMesh.mount(new MockLocalAdmin(dataDir, router.url, businessKey.key, businessKey.id), { accessLog: false })
  const adminServing = await adminMesh.startServing({ accessLog: false })

  const businessMesh = new Mesh(new Router(router.url), { token: serverKey.key })
  businessMesh.mount(
    new MockConnectorAgents(agentsState),
    ...createAapMeshServices(createMockPiHandler(workspace)),
    { instanceId: INSTANCE_ID, accessLog: false },
  )
  const businessServing = await businessMesh.startServing({ instanceId: INSTANCE_ID, accessLog: false })

  try {
    await writeFile(join(dataDir, 'local-admin.json'), JSON.stringify({
      v: 1,
      pid: process.pid,
      instance_nonce: 'mock-connector-nonce',
      mode: 'rpc',
      connector_version: '3.0.0-alpha.1',
      router_url: router.url,
      admin_token: adminKey.key,
    }))

    // 1. --list-agents
    const listOut = await execFileAsync(process.execPath, [stdioScript, '--list-agents', '--connector-data-dir', dataDir, '--no-start'])
    assert.match(listOut.stdout, /\bpi\tPi\t已安装\tdisabled\tacp v0\.9\.0/u)

    // 2. --agent pi --check
    const checkOut = await execFileAsync(process.execPath, [stdioScript, '--agent', 'pi', '--check', '--connector-data-dir', dataDir, '--no-start'])
    const checked = JSON.parse(checkOut.stdout) as { instanceId: string; agent: { agentId: string; installed: boolean } }
    assert.equal(checked.instanceId, INSTANCE_ID)
    assert.equal(checked.agent.agentId, 'pi')
    assert.equal(checked.agent.installed, true)

    // 3. Real stdio ACP client driving lib/stdio.js --agent pi (auto-enables disabled pi!)
    const child = spawn(process.execPath, [stdioScript, '--agent', 'pi', '--connector-data-dir', dataDir, '--no-start'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>)

    const updates: SessionNotification[] = []
    const client = acpClient({ name: 'acp-e2e' })
      .onNotification(methods.client.session.update, ({ params }) => {
        updates.push(params)
      })
      .connect(stream)

    try {
      const init = await client.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} })
      assert.equal(init.agentInfo?.title, 'Pi')
      assert.equal(agentsState[0]?.enabled, true, 'pi should be auto-enabled')
      assert.equal(agentsState[0]?.status, 'running')

      const created = await client.agent.request(methods.agent.session.new, { cwd: workspace, mcpServers: [] })
      const promptRes = await client.agent.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hi pi' }],
      })
      assert.equal(promptRes.stopReason, 'end_turn')

      const msgText = updates
        .filter(u => u.sessionId === created.sessionId && u.update.sessionUpdate === 'agent_message_chunk')
        .map(u => (u.update as { content: { text: string } }).content.text)
        .join('')
      assert.equal(msgText, 'Pi says hello from Connector!')
      assert.ok(updates.some(u => u.sessionId === created.sessionId && u.update.sessionUpdate === 'tool_call'))
      assert.ok(updates.some(u => u.sessionId === created.sessionId && u.update.sessionUpdate === 'tool_call_update'))

      const listed = await client.agent.request(methods.agent.session.list, { cwd: workspace })
      assert.deepEqual(listed.sessions.map(s => s.sessionId), [created.sessionId])

      const beforeLoad = updates.length
      await client.agent.request(methods.agent.session.load, { sessionId: created.sessionId, cwd: workspace, mcpServers: [] })
      const replayed = updates.slice(beforeLoad)
        .filter(u => u.sessionId === created.sessionId && u.update.sessionUpdate === 'agent_message_chunk')
        .map(u => (u.update as { content: { text: string } }).content.text)
        .join('')
      assert.equal(replayed, 'Pi says hello from Connector!')
    } finally {
      client.close()
      child.stdin.end()
      await Promise.race([exited, delay(3_000)])
      if (child.exitCode === null) child.kill('SIGTERM')
      assert.equal(stderr.includes('Unhandled'), false)
    }
  } finally {
    await businessServing.close({ drain: false }).catch(() => undefined)
    await businessMesh.close().catch(() => undefined)
    await adminServing.close({ drain: false }).catch(() => undefined)
    await adminMesh.close().catch(() => undefined)
    await router.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})
