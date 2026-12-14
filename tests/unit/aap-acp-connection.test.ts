import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  client as acpClient, methods, type AnyMessage, type CreateElicitationRequest,
  type CreateElicitationResponse, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionNotification, type Stream,
} from '@agentclientprotocol/sdk'
import {
  AapClient, AapError, AapSessionEngine, cap, dispatchStream, dispatchUnary,
  type AapHandler, type AgentDescriptor, type ContentPart, type Selection, type Session,
} from '@anywhere-labs/aap'
import { AapAcpConnection, SET_SESSION_TITLE } from '../../src/aap-acp/index.js'

function memoryStreamPair(): { clientStream: Stream; serverStream: Stream } {
  const c2s = new TransformStream<AnyMessage, AnyMessage>()
  const s2c = new TransformStream<AnyMessage, AnyMessage>()
  return {
    clientStream: { readable: s2c.readable, writable: c2s.writable },
    serverStream: { readable: c2s.readable, writable: s2c.writable },
  }
}

async function until(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`)
    await delay(15)
  }
}

interface MockHarness {
  engine: AapSessionEngine
  aapClient: AapClient
  interrupts: string[]
  steers: Array<{ sessionId: string; parts: ContentPart[] }>
  interacts: Array<{ sessionId: string; interactionId: string; actionId: string; input?: unknown }>
  uploadedAttachmentPaths: string[]
  setPromptBehavior(fn: (ctx: {
    sessionId: string
    turnId: string
    clientMsgId: string
    parts: ContentPart[]
    cancelSignal: AbortSignal
  }) => Promise<void>): void
}

function createMockAap(agentId = 'pi'): MockHarness {
  const engine = new AapSessionEngine()
  const now = () => new Date().toISOString()

  const descriptor: AgentDescriptor = {
    id: agentId,
    title: 'Pi',
    version: '1.2.3',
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

  const defaultSelections = (): Selection[] => [
    {
      id: 'model',
      kind: 'single',
      role: 'model',
      label: 'Model',
      value: 'pi-default',
      options: [
        { value: 'pi-default', label: 'Pi Default' },
        { value: 'pi-pro', label: 'Pi Pro' },
      ],
    },
    {
      id: 'plan_mode',
      kind: 'toggle',
      role: 'mode',
      label: 'Plan Mode',
      value: false,
    },
  ]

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

  let seq = 0
  const turnAborts = new Map<string, AbortController>()
  const interrupts: string[] = []
  const steers: Array<{ sessionId: string; parts: ContentPart[] }> = []
  const interacts: Array<{ sessionId: string; interactionId: string; actionId: string; input?: unknown }> = []
  const uploadedAttachmentPaths: string[] = []

  let promptBehavior: Parameters<MockHarness['setPromptBehavior']>[0] = async ({ sessionId, turnId }) => {
    const thinkId = `think-${turnId}`
    const msgId = `msg-${turnId}`
    const toolId = `tool-${turnId}`
    engine.upsertItem(sessionId, turnId, {
      id: thinkId,
      seq: engine.allocateItemSeq(sessionId, turnId),
      type: 'thinking',
      text: 'Let ',
    })
    await delay(10)
    engine.upsertItem(sessionId, turnId, {
      id: thinkId,
      seq: engine.getTurn(sessionId, turnId)!.items.find(i => i.id === thinkId)!.seq,
      type: 'thinking',
      text: 'Let me check',
    })
    const toolSeq = engine.allocateItemSeq(sessionId, turnId)
    engine.upsertItem(sessionId, turnId, {
      id: toolId,
      seq: toolSeq,
      type: 'tool',
      title: 'Read README',
      kind: 'read',
      status: 'in_progress',
      locations: [{ path: '/repo/README.md', start_line: 1 }],
    })
    await delay(10)
    engine.upsertItem(sessionId, turnId, {
      id: toolId,
      seq: toolSeq,
      type: 'tool',
      title: 'Read README',
      kind: 'read',
      status: 'completed',
      locations: [{ path: '/repo/README.md', start_line: 1 }],
      output: 'README content',
    })
    const msgSeq = engine.allocateItemSeq(sessionId, turnId)
    engine.upsertItem(sessionId, turnId, {
      id: msgId,
      seq: msgSeq,
      type: 'message',
      parts: [{ type: 'text', text: 'Hel' }],
    })
    await delay(10)
    engine.upsertItem(sessionId, turnId, {
      id: msgId,
      seq: msgSeq,
      type: 'message',
      parts: [{ type: 'text', text: 'Hello!' }],
    })
    engine.updateSession(sessionId, current => ({
      ...current,
      status: 'idle',
      usage: { input_tokens: 15, output_tokens: 7, context_used_tokens: 22, context_limit_tokens: 1000 },
    }))
    const turn = engine.getTurn(sessionId, turnId)!
    engine.upsertTurn(sessionId, { ...turn, status: 'completed', ended_at: now() })
  }

  const handler: AapHandler = {
    async getAgents() {
      return { agents: engine.getAgents() }
    },
    watchAgents(_p, ctx) {
      return engine.watchAgents(ctx.signal)
    },
    async authenticate() {
      return { status: 'authenticated' }
    },
    async inspectContext(params) {
      return {
        agent: { id: agentId, title: 'Pi', version: '1.2.3' },
        ...(params.cwd ? { cwd: params.cwd } : {}),
        capabilities: sessionCaps,
        selections: defaultSelections(),
        commands: [{ id: 'compact', name: '/compact', description: 'Compact history', execution: 'action', args: { mode: 'optional' } }],
      }
    },
    async getSessions(params) {
      const sessions = engine.listSessions({
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      })
      return { sessions }
    },
    watchSessions(params, ctx) {
      return engine.watchSessions({
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
      }, ctx.signal)
    },
    async getSession(params) {
      return { session: engine.getSession(params.session_id) }
    },
    async createSession(params) {
      const id = `${agentId}:sess-${++seq}`
      const createdAt = now()
      const session: Session = {
        id,
        agent: { id: agentId, title: 'Pi', version: '1.2.3' },
        title: params.title ?? 'New Pi Session',
        ...(params.cwd ? { cwd: params.cwd } : {}),
        status: 'idle',
        created_at: createdAt,
        updated_at: createdAt,
        capabilities: sessionCaps,
        selections: defaultSelections(),
        commands: [{ id: 'compact', name: '/compact', description: 'Compact history', execution: 'action', args: { mode: 'optional' } }],
        actions: [],
      }
      engine.registerSession(session)
      return { session }
    },
    async renameSession(params) {
      const updated = engine.updateSession(params.session_id, current => ({ ...current, title: params.title, updated_at: now() }))
      return { session: updated }
    },
    async deleteSession(params) {
      engine.deleteSession(params.session_id)
      return { ok: true }
    },
    async forkSession(params) {
      const orig = engine.getSession(params.session_id)
      const id = `${agentId}:fork-${++seq}`
      const createdAt = now()
      const forked: Session = {
        ...orig,
        id,
        title: params.title ?? `${orig.title} (Fork)`,
        status: 'idle',
        created_at: createdAt,
        updated_at: createdAt,
        forked_from: { session_id: orig.id },
      }
      engine.registerSession(forked)
      return { session: forked }
    },
    async rewindSession() {
      throw new AapError('unsupported_capability', 'Rewind not implemented')
    },
    async runSessionAction() {
      return { notice: 'done' }
    },
    async getSnapshot(params) {
      return engine.getSnapshot(params.session_id, params.max_turns)
    },
    async getTimeline(params) {
      return engine.getTimeline(params)
    },
    watchSession(params, ctx) {
      return engine.watchSession(params.session_id, params.max_turns, ctx.signal)
    },
    async getCommands(params) {
      return { commands: engine.getCommands(params.session_id) }
    },
    async getSlots(params) {
      return { slots: engine.getSlots(params.session_id, params.kinds) }
    },
    watchSlots(params, ctx) {
      return engine.watchSlots(params.session_id, params.kinds, ctx.signal)
    },
    async send(params) {
      for (const part of params.parts) {
        if (part.type === 'attachment') uploadedAttachmentPaths.push(part.path)
      }
      if (params.delivery === 'steer') {
        const sess = engine.getSession(params.session_id)
        if (sess.status !== 'running') {
          throw new AapError('invalid_argument', 'Session is idle / not running')
        }
        steers.push({ sessionId: params.session_id, parts: params.parts })
        const turns = engine.getTurns(params.session_id)
        const activeTurn = turns.at(-1)!
        const itemId = `steer-${++seq}`
        engine.upsertItem(params.session_id, activeTurn.id, {
          id: itemId,
          seq: engine.allocateItemSeq(params.session_id, activeTurn.id),
          type: 'user',
          client_msg_id: params.client_msg_id,
          parts: params.parts,
        })
        return { outcome: 'steered', turn_id: activeTurn.id, item_id: itemId }
      }

      return engine.deduplicateSend(params.session_id, params.client_msg_id, async () => {
        const turnId = `turn-${++seq}`
        const userItemId = `user-${++seq}`
        const abort = new AbortController()
        turnAborts.set(params.session_id, abort)
        engine.setSessionStatus(params.session_id, 'running')
        engine.upsertTurn(params.session_id, {
          id: turnId,
          seq: engine.allocateTurnSeq(params.session_id),
          status: 'running',
          started_at: now(),
          items: [{
            id: userItemId,
            seq: engine.allocateItemSeq(params.session_id, turnId),
            type: 'user',
            client_msg_id: params.client_msg_id,
            parts: params.parts,
          }],
        })
        void promptBehavior({
          sessionId: params.session_id,
          turnId,
          clientMsgId: params.client_msg_id,
          parts: params.parts,
          cancelSignal: abort.signal,
        })
        return { outcome: 'started', turn_id: turnId, item_id: userItemId }
      })
    },
    async cancelQueued() {
      return { ok: true }
    },
    async promoteQueued() {
      throw new AapError('unsupported_capability', 'Not implemented')
    },
    async interrupt(params) {
      interrupts.push(params.session_id)
      turnAborts.get(params.session_id)?.abort()
      return { ok: true }
    },
    async setSelections(params) {
      const updated = engine.updateSession(params.session_id, current => ({
        ...current,
        selections: current.selections.map(sel => (
          params.values[sel.id] !== undefined
            ? { ...sel, value: params.values[sel.id] as string | boolean }
            : sel
        )),
      }))
      return { selections: updated.selections }
    },
    async runCommand(params) {
      return { notice: `Ran /${params.command_id} ${params.args ?? ''}`.trim() }
    },
    async interact(params) {
      interacts.push({
        sessionId: params.session_id,
        interactionId: params.interaction_id,
        actionId: params.action_id,
        input: params.input,
      })
      engine.closeInteraction(params.session_id, params.interaction_id)
      return { resolved: true }
    },
    async getSlot(params) {
      return engine.getSlotSnapshot(params.session_id, params.slot_id, params.max_turns)
    },
    watchSlot(params, ctx) {
      return engine.watchSlot(params.session_id, params.slot_id, params.max_turns, ctx.signal)
    },
  }

  const aapClient = new AapClient({
    unary: <TRes>(method: string, params: Record<string, unknown>, options?: { signal?: AbortSignal }) => (
      dispatchUnary(handler, method, params, options ?? {}) as Promise<TRes>
    ),
    stream: <TEv>(method: string, params: Record<string, unknown>, options?: { signal?: AbortSignal }) => (
      dispatchStream(handler, method, params, options ?? {}) as AsyncIterable<TEv>
    ),
    close: async () => {},
  })

  return {
    engine,
    aapClient,
    interrupts,
    steers,
    interacts,
    uploadedAttachmentPaths,
    setPromptBehavior(fn) { promptBehavior = fn },
  }
}

test('AapAcpConnection translates sessions, streaming chunks, tools, config, plans, steering, and interactions', { timeout: 30_000 }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-aap-acp-conn-'))
  const otherDir = await mkdtemp(join(tmpdir(), 'dsh-aap-acp-other-'))
  const mock = createMockAap('pi')
  const { clientStream, serverStream } = memoryStreamPair()
  const server = new AapAcpConnection(mock.aapClient, { agentId: 'pi', version: '1.0.0' })
  const serverDone = server.serve(serverStream)

  const updates: SessionNotification[] = []
  const permissionRequests: Array<{ params: RequestPermissionRequest; signal: AbortSignal; resolve: (res: RequestPermissionResponse) => void }> = []
  const elicitRequests: Array<{ params: CreateElicitationRequest; signal: AbortSignal; resolve: (res: CreateElicitationResponse) => void }> = []

  const client = acpClient({ name: 'acp-test' })
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params)
    })
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) => new Promise(resolve => {
      permissionRequests.push({ params, signal, resolve })
    }))
    .onRequest(methods.client.elicitation.create, ({ params, signal }) => new Promise(resolve => {
      elicitRequests.push({ params, signal, resolve })
    }))
    .connect(clientStream)

  try {
    const init = await client.agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} }, session: { configOptions: { boolean: true } } } as never,
    })
    assert.equal(init.agentInfo?.title, 'Pi')
    assert.equal(init.agentInfo?.version, '1.2.3')
    assert.equal(init.agentCapabilities?.loadSession, true)
    assert.deepEqual((init._meta as { steering?: unknown })?.steering, { supported: true })

    // Create session & verify configOptions
    const created = await client.agent.request(methods.agent.session.new, { cwd: workspace, mcpServers: [] })
    const sessionId = created.sessionId
    assert.ok(sessionId.startsWith('pi:'))
    assert.equal(created.configOptions?.length, 2)

    await until(() => updates.some(u => u.update.sessionUpdate === 'available_commands_update'), 'initial commands published')

    // Change config option
    const updatedCfg = await client.agent.request(methods.agent.session.setConfigOption, {
      sessionId,
      configId: 'model',
      value: 'pi-pro',
    })
    assert.equal(updatedCfg.configOptions.find(c => c.id === 'model')?.currentValue, 'pi-pro')

    // Send prompt with image attachment + text -> verify streaming chunks, tool call, usage, and no user echo
    const pngBase64 = Buffer.from('tiny-png').toString('base64')
    const promptRes = await client.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: 'text', text: 'Explain this' },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ],
    })
    assert.equal(promptRes.stopReason, 'end_turn')
    assert.equal(promptRes.usage?.inputTokens, 15)
    assert.equal(promptRes.usage?.outputTokens, 7)

    const sessionUpdates = updates.filter(u => u.sessionId === sessionId).map(u => u.update)
    const thoughtText = sessionUpdates.filter(u => u.sessionUpdate === 'agent_thought_chunk')
      .map(u => (u as { content: { text: string } }).content.text).join('')
    const msgText = sessionUpdates.filter(u => u.sessionUpdate === 'agent_message_chunk')
      .map(u => (u as { content: { text: string } }).content.text).join('')
    const userEcho = sessionUpdates.filter(u => u.sessionUpdate === 'user_message_chunk')
    assert.equal(thoughtText, 'Let me check')
    assert.equal(msgText, 'Hello!')
    assert.equal(userEcho.length, 0, 'own prompt must not be echoed back')

    const toolCalls = sessionUpdates.filter(u => u.sessionUpdate === 'tool_call')
    const toolUpdates = sessionUpdates.filter(u => u.sessionUpdate === 'tool_call_update')
    assert.equal(toolCalls.length, 1)
    assert.equal(toolUpdates.length, 1)
    assert.equal((toolUpdates[0] as { status?: string }).status, 'completed')

    // Verify temp image file was written and exists before session close
    assert.equal(mock.uploadedAttachmentPaths.length, 1)
    assert.equal(existsSync(mock.uploadedAttachmentPaths[0]!), true)

    // Remote user message (from another AA client) SHOULD be echoed as user_message_chunk
    const remoteTurnId = 'turn-remote'
    mock.engine.upsertTurn(sessionId, {
      id: remoteTurnId,
      seq: mock.engine.allocateTurnSeq(sessionId),
      status: 'completed',
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      items: [{
        id: 'remote-user-1',
        seq: 1,
        type: 'user',
        client_msg_id: 'other-client-msg',
        parts: [{ type: 'text', text: 'From mobile AA' }],
      }],
    })
    await until(() => updates.some(
      u => u.sessionId === sessionId
        && u.update.sessionUpdate === 'user_message_chunk'
        && (u.update as { content: { text: string } }).content.text === 'From mobile AA',
    ), 'remote user message echoed')

    // Checklist slot -> ACP plan update
    mock.engine.upsertChecklistSlot(sessionId, {
      id: 'todos',
      kind: 'checklist',
      role: 'todos',
      title: 'Todos',
      status: 'running',
      updated_at: new Date().toISOString(),
    }, [
      { id: 't1', text: 'Write tests', status: 'in_progress' },
      { id: 't2', text: 'Run check', status: 'pending' },
    ])
    await until(() => updates.some(
      u => u.sessionId === sessionId && u.update.sessionUpdate === 'plan',
    ), 'checklist slot mapped to ACP plan')

    // Blocking permission interaction + blocking form interaction
    mock.engine.putInteraction(sessionId, {
      id: 'perm-1',
      role: 'permission',
      blocking: true,
      title: 'Allow shell command?',
      summary: 'rm -rf /tmp/test',
      created_at: new Date().toISOString(),
      actions: [
        { id: 'allow', kind: 'button', label: 'Allow' },
        { id: 'deny', kind: 'button', label: 'Deny', tone: 'danger' },
      ],
    })
    await until(() => permissionRequests.length === 1, 'permission request sent to ACP client')
    permissionRequests[0]!.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await until(() => mock.interacts.some(i => i.interactionId === 'perm-1' && i.actionId === 'allow'), 'permission resolved in AAP')

    mock.engine.putInteraction(sessionId, {
      id: 'form-1',
      role: 'question',
      blocking: true,
      title: 'Select mode',
      created_at: new Date().toISOString(),
      actions: [{
        id: 'submit',
        kind: 'form',
        label: 'Submit',
        fields: [{ id: 'target', label: 'Target', required: true, input: { type: 'single_select', options: [{ value: 'local', label: 'Local' }] } }],
      }],
    })
    await until(() => elicitRequests.length === 1, 'elicitation sent to ACP client')
    elicitRequests[0]!.resolve({ action: 'accept', content: { target: 'local' } })
    await until(() => mock.interacts.some(i => i.interactionId === 'form-1' && i.actionId === 'submit'), 'form resolved in AAP')

    // Action slash command
    const cmdRes = await client.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: '/compact quick' }],
    })
    assert.equal(cmdRes.stopReason, 'end_turn')
    await until(() => updates.some(
      u => u.sessionId === sessionId
        && u.update.sessionUpdate === 'agent_message_chunk'
        && (u.update as { content: { text: string } }).content.text.includes('Ran /compact quick'),
    ), 'slash command notice received')

    // Steering when idle returns promptRequired
    const idleSteer = await client.agent.request('_session/steering' as never, {
      sessionId,
      prompt: [{ type: 'text', text: 'steer while idle' }],
    } as never)
    assert.deepEqual(idleSteer, { outcome: 'promptRequired' })

    // Steering while running + cancel
    mock.setPromptBehavior(async ({ sessionId: sid, turnId, cancelSignal }) => {
      await new Promise<void>(resolve => {
        if (cancelSignal.aborted) { resolve(); return }
        cancelSignal.addEventListener('abort', () => resolve(), { once: true })
      })
      mock.engine.setSessionStatus(sid, 'idle')
      const turn = mock.engine.getTurn(sid, turnId)!
      mock.engine.upsertTurn(sid, { ...turn, status: 'interrupted', ended_at: new Date().toISOString() })
    })
    const slowPrompt = client.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'Long running task' }],
    })
    await until(() => mock.engine.getSession(sessionId).status === 'running', 'slow prompt running')
    const activeSteer = await client.agent.request('_session/steering' as never, {
      sessionId,
      prompt: [{ type: 'text', text: 'Focus on tests' }],
    } as never)
    assert.deepEqual(activeSteer, { outcome: 'injected' })
    assert.equal(mock.steers.length, 1)

    await client.agent.notify(methods.agent.session.cancel, { sessionId })
    const cancelledRes = await slowPrompt
    assert.equal(cancelledRes.stopReason, 'cancelled')
    assert.ok(mock.interrupts.includes(sessionId))

    // session/list (cwd filtering) and session/set_title
    const listed = await client.agent.request(methods.agent.session.list, { cwd: workspace })
    assert.deepEqual(listed.sessions.map(s => s.sessionId), [sessionId])
    const listedOther = await client.agent.request(methods.agent.session.list, { cwd: otherDir })
    assert.deepEqual(listedOther.sessions, [])

    const renamed = await client.agent.request(SET_SESSION_TITLE as never, { sessionId, title: 'Renamed Pi' } as never)
    assert.deepEqual(renamed, { title: 'Renamed Pi' })

    // session/fork & session/load replay check
    const forked = await client.agent.request(methods.agent.session.fork, { sessionId, cwd: workspace, mcpServers: [] })
    assert.notEqual(forked.sessionId, sessionId)

    const beforeLoadCount = updates.length
    await client.agent.request(methods.agent.session.load, { sessionId, cwd: workspace, mcpServers: [] })
    const replayedUpdates = updates.slice(beforeLoadCount).filter(u => u.sessionId === sessionId)
    const replayedMsgs = replayedUpdates.filter(u => u.update.sessionUpdate === 'agent_message_chunk')
      .map(u => (u.update as { content: { text: string } }).content.text).join('')
    assert.equal(replayedMsgs, 'Hello!')

    // Closing connection cleans up temp files WITHOUT calling aap.interrupt
    const interruptsBeforeClose = mock.interrupts.length
    client.close()
    await serverDone
    assert.equal(mock.interrupts.length, interruptsBeforeClose, 'disconnecting ACP must not interrupt Connector turns')
    assert.equal(existsSync(mock.uploadedAttachmentPaths[0]!), false, 'temp attachment files are cleaned up on close')
  } finally {
    client.close()
    await server.close().catch(() => undefined)
    await serverDone.catch(() => undefined)
    await rm(workspace, { recursive: true, force: true })
    await rm(otherDir, { recursive: true, force: true })
  }
})

test('aap-acp keeps zero DSH/acp dependencies and stdio imports only from aap-acp/index.js', () => {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const aapAcpDir = resolve(packageRoot, 'src', 'aap-acp')
  for (const name of readdirSync(aapAcpDir)) {
    if (!name.endsWith('.ts')) continue
    const source = readFileSync(resolve(aapAcpDir, name), 'utf8')
    assert.doesNotMatch(source, /@deepseek-ai\//u, `src/aap-acp/${name} must not depend on @deepseek-ai/*`)
    assert.doesNotMatch(source, /from ['"]\.\.\/acp\//u, `src/aap-acp/${name} must not import ../acp/`)
  }

  const stdioSource = readFileSync(resolve(packageRoot, 'src', 'stdio.ts'), 'utf8')
  const aapAcpImports = [...stdioSource.matchAll(/from ['"]\.\/aap-acp\/([^'"]+)['"]/gu)].map(m => m[1])
  assert.deepEqual(aapAcpImports, ['index.js'])
})
