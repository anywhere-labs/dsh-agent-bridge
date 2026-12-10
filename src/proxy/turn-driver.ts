/**
 * Bridges DSH's multi-step `ReactLoopAgent` loop to a live stateful AAP v0.1
 * turn on a Connector-hosted agent (`watchSession` + `send` + `runCommand` + `interrupt`).
 * Synchronizes permission preset, plan mode, real file/image attachments,
 * slash commands, checklist/todos, and live `connector_tool_mirror` calls.
 */

import {
  AapClient, AapError, applyWatchEvent, createClientSessionView, type ClientSessionView,
  type ContentPart, type Session, type SlotSummary, type TimelineItem, type ToolItem, type Turn, type WatchEvent,
} from '@anywhere-labs/aap'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {
  ContentBlock, GenerateOptions, RequestMessage, StreamChunk, TokenUsage, ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tool-todo'
import { randomUUID } from 'node:crypto'
import type { ConnectorLocalConnection } from '../connector-client.js'
import { ensureAgentReady } from '../connector-client.js'
import { dshBlocksToAapParts } from '../host/dsh-codecs.js'
import type { Log } from '../host/log.js'
import type { OrchesAgentModelPolicy } from '../management-contract.js'
import { aapUsageToTokenCounts, renderAapPartsToText } from '../shared/aap-codecs.js'
import type { ApprovalBridge } from './approval-bridge.js'
import {
  buildAapSelectionPatch, resolveEffectivePermissionPreset, resolvePlanActive,
  type DesiredAapSelections,
} from './selections.js'
import type { ConnectorProxyStore } from './store.js'
import {
  aapToolItemToMirrorArgs, aapToolItemToMirrorResult, CONNECTOR_TOOL_MIRROR_NAME,
  type ToolMirrorCoordinator,
} from './tool-mirror.js'

type PumpEvent =
  | { type: 'thinking-delta'; text: string }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-start'; item: ToolItem; mirrorId: string }
  | {
    type: 'turn-end'
    status: 'completed' | 'interrupted' | 'error'
    errorMessage?: string
    usage?: TokenUsage
  }
  | { type: 'pump-error'; error: unknown }

class AsyncEventQueue<T> {
  private readonly buffer: T[] = []
  private readonly waiters: Array<{
    resolve: (result: { done: false; value: T } | { done: true }) => void
    reject: (error: unknown) => void
  }> = []
  private closed = false
  private failure: unknown

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve({ done: false, value: item })
    } else {
      this.buffer.push(item)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true })
    }
  }

  fail(error: unknown): void {
    if (this.closed) return
    this.closed = true
    this.failure = error
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error)
    }
  }

  tryShiftWhere(predicate: (item: T) => boolean): T | undefined {
    const first = this.buffer[0]
    if (first !== undefined && predicate(first)) {
      return this.buffer.shift()
    }
    return undefined
  }

  async next(signal?: AbortSignal): Promise<{ done: false; value: T } | { done: true }> {
    if (this.buffer.length > 0) {
      return { done: false, value: this.buffer.shift()! }
    }
    if (this.failure !== undefined) throw this.failure
    if (this.closed) return { done: true }
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }

    return await new Promise((resolve, reject) => {
      const waiter = {
        resolve: (res: { done: false; value: T } | { done: true }) => {
          cleanup()
          resolve(res)
        },
        reject: (err: unknown) => {
          cleanup()
          reject(err)
        },
      }
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx !== -1) this.waiters.splice(idx, 1)
        cleanup()
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'))
      }
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }
}

interface EmittedItemMemo {
  type: TimelineItem['type']
  text: string
  mirrorId?: string
  toolSettled?: boolean
}

interface ActiveTurn {
  readonly dshSessionId: string
  readonly agentId: string
  readonly connectorSessionId: string
  readonly aap: AapClient
  readonly watchAbort: AbortController
  readonly queue: AsyncEventQueue<PumpEvent>
  readonly seenUserMsgKeys: Set<string>
  readonly ownClientMsgIds: Set<string>
  readonly emittedItems: Map<string, EmittedItemMemo>
  modelId?: string
  reasoningEffort?: string
  baselineMaxTurnSeq: number
  targetTurnId?: string
  view: ClientSessionView
  settled: boolean
  lastChecklistKey: string
  lastTodosJson: string
  checklistSync: Promise<void>
  pumpDone: Promise<void>
}

export interface ConnectorClientProvider {
  getConnection(signal?: AbortSignal): Promise<ConnectorLocalConnection>
  resetConnection?(conn: ConnectorLocalConnection): void
}

function messagePartsToAapParts(
  content: readonly ContentBlock[],
  attachments?: AttachmentStore,
): ContentPart[] {
  return dshBlocksToAapParts(content, {
    coalesceText: false,
    resolveAttachmentPath: (kind, attachment) => {
      try {
        return kind === 'image'
          ? attachments?.imageHostPath(attachment as never)
          : attachments?.fileHostPath(attachment as never)
      } catch {
        return undefined
      }
    },
    onMissingPath: (kind, attachment) => {
      const name = typeof attachment.name === 'string' ? attachment.name : ''
      const id = typeof attachment.attachmentId === 'string' ? attachment.attachmentId : ''
      if (kind === 'image') {
        return { type: 'text', text: `[Image attachment: ${name || id}]` }
      }
      return { type: 'text', text: `[File attachment: ${name}]` }
    },
  })
}

function userMessageKey(msg: RequestMessage, index: number): string {
  if ('id' in msg && typeof msg.id === 'string' && msg.id.length > 0) {
    return `id:${msg.id}`
  }
  return `idx:${index}`
}

function isForwardableUserMessage(msg: RequestMessage): msg is Extract<RequestMessage, { role: 'user' }> {
  if (msg.role !== 'user') return false
  if ('source' in msg && msg.source && typeof msg.source === 'object' && 'kind' in msg.source) {
    const kind = (msg.source as { kind?: unknown }).kind
    if (kind === 'runtime-context' || kind === 'tool-registry') return false
  }
  return true
}

function collectPendingUserMessages(
  messages: readonly RequestMessage[],
  seenKeys: ReadonlySet<string>,
  attachments?: AttachmentStore,
): Array<{ key: string; parts: ContentPart[] }> {
  let boundary = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (m.role === 'assistant' || m.role === 'tool') {
      boundary = i
      break
    }
  }
  const collected: Array<{ key: string; parts: ContentPart[] }> = []
  for (let i = boundary + 1; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !isForwardableUserMessage(msg)) continue
    const key = userMessageKey(msg, i)
    if (seenKeys.has(key)) continue
    const parts = messagePartsToAapParts(msg.content, attachments)
    if (parts.length > 0) {
      collected.push({ key, parts })
    }
  }
  return collected
}

function matchSlashCommand(
  parts: readonly ContentPart[],
  commands: Session['commands'],
): { id: string; name: string; execution: 'turn' | 'action'; args?: string } | undefined {
  if (parts.length !== 1 || parts[0]?.type !== 'text') return undefined
  const trimmed = parts[0].text.trim()
  if (!trimmed.startsWith('/')) return undefined
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(trimmed)
  if (!match) return undefined
  const rawName = match[1]!.toLowerCase()
  const rawArgs = (match[2] ?? '').trim()
  const cmd = commands.find(c =>
    c.name.replace(/^\//u, '').toLowerCase() === rawName
    || c.id.replace(/^\//u, '').toLowerCase() === rawName,
  )
  if (!cmd) return undefined
  return {
    id: cmd.id,
    name: cmd.name,
    execution: cmd.execution,
    ...(rawArgs ? { args: rawArgs } : {}),
  }
}

function aapTurnText(parts: readonly ContentPart[]): string {
  return renderAapPartsToText(parts, {
    joiner: '',
    lineRangeStyle: 'none',
    fallbackLabelToBasename: false,
    snippetStyle: 'padded-triple-backtick',
    attachmentLabel: part => `[Attachment: ${part.name || part.path}]`,
  })
}

function toTokenUsage(session: Session): TokenUsage | undefined {
  return aapUsageToTokenCounts(session.usage, { fallbackToContextUsed: true })
}

const GENERIC_SESSION_TITLES = new Set(['new session', 'untitled', '新对话'])

export class ConnectorTurnDriver {
  private readonly activeTurns = new Map<string, ActiveTurn>()
  private readonly openAaps = new Set<AapClient>()
  private readonly pendingLaunchSelections = new Map<string, {
    agentId: string
    modelId?: string
    reasoningEffort?: string
    title?: string
    name?: string
  }>()

  constructor(
    private readonly ctx: Context,
    private readonly clientProvider: ConnectorClientProvider,
    private readonly store: ConnectorProxyStore,
    private readonly toolCoordinator: ToolMirrorCoordinator,
    private readonly approvalBridge: ApprovalBridge,
    private readonly log: Log,
    private readonly getAgentPolicy?: (agentId: string) => OrchesAgentModelPolicy | undefined,
  ) {}

  registerLaunchSelection(
    dshSessionId: string,
    selection: { agentId: string; modelId?: string; reasoningEffort?: string; title?: string; name?: string },
  ): void {
    this.pendingLaunchSelections.set(dshSessionId, { ...selection })
  }

  clearLaunchSelection(dshSessionId: string): void {
    this.pendingLaunchSelections.delete(dshSessionId)
  }

  private buildDesiredSelections(
    dshSessionId: string,
    modelId?: string,
    reasoningEffort?: string,
  ): DesiredAapSelections {
    const rootAgent = this.approvalBridge.resolveTargetRootAgent(dshSessionId)
    const dshPermissionPreset = resolveEffectivePermissionPreset(this.ctx, dshSessionId, rootAgent)
    const planActive = resolvePlanActive(this.ctx, dshSessionId, rootAgent)
    return {
      ...(dshPermissionPreset !== undefined ? { dshPermissionPreset } : {}),
      planActive,
      ...(modelId ? { modelId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
  }

  async *streamStep(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const sessionId = options.sessionId
    if (!sessionId) {
      throw new Error('Connector proxy adapter requires options.sessionId')
    }

    const dshSessionId = String(sessionId)
    const agentId = options.model
    const signal = options.signal

    let active = this.activeTurns.get(dshSessionId)
    if (active && active.agentId !== agentId) {
      await this.disposeTurn(dshSessionId, true)
      active = undefined
    }

    if (active && !active.settled) {
      const attachments = this.ctx.get('attachments')
      const extraUserMsgs = collectPendingUserMessages(options.messages, active.seenUserMsgKeys, attachments)
      if (extraUserMsgs.length > 0) {
        const launch = this.pendingLaunchSelections.get(dshSessionId)
        if (launch && launch.agentId === agentId) {
          this.pendingLaunchSelections.delete(dshSessionId)
          if (launch.modelId) active.modelId = launch.modelId
          if (launch.reasoningEffort) active.reasoningEffort = launch.reasoningEffort
        }
        const desired = this.buildDesiredSelections(dshSessionId, active.modelId, active.reasoningEffort)
        const livePatch = buildAapSelectionPatch(active.view.session.selections, desired)
        if (Object.keys(livePatch).length > 0) {
          await active.aap.setSelections(
            active.connectorSessionId,
            livePatch,
            signal ? { signal } : undefined,
          ).catch((err) => {
            this.log.debug('proxy/turn-driver: mid-turn setSelections failed', err)
          })
        }

        const mergedParts = extraUserMsgs.flatMap(m => m.parts)
        for (const m of extraUserMsgs) active.seenUserMsgKeys.add(m.key)
        const clientMsgId = randomUUID()
        active.ownClientMsgIds.add(clientMsgId)
        await active.aap.send({
          session_id: active.connectorSessionId,
          client_msg_id: clientMsgId,
          parts: mergedParts,
          delivery: 'steer',
        }, signal ? { signal } : undefined).catch((err) => {
          this.log.debug('proxy/turn-driver: mid-turn steer send failed', err)
        })
      }
    } else {
      if (active) {
        await this.disposeTurn(dshSessionId, false)
      }
      active = await this.startNewTurn(dshSessionId, agentId, options.messages, signal)
      this.activeTurns.set(dshSessionId, active)
    }

    yield* this.consumeStepFromTurn(active, signal)
  }

  private async startNewTurn(
    dshSessionId: string,
    agentId: string,
    messages: readonly RequestMessage[],
    signal?: AbortSignal,
  ): Promise<ActiveTurn> {
    const conn = await this.clientProvider.getConnection(signal)
    await ensureAgentReady(conn, agentId, { ...(signal ? { signal } : {}) })
    const aap = conn.openAapClient()
    this.openAaps.add(aap)

    const liveAgent = this.ctx.get('agents')?.get(dshSessionId as never)
    const cwd = liveAgent?.session.header.cwd || process.cwd()
    const attachments = this.ctx.get('attachments')

    const pending = collectPendingUserMessages(messages, new Set(), attachments)
    const parts: ContentPart[] = pending.length > 0
      ? pending.flatMap(p => p.parts)
      : [{ type: 'text', text: '' }]
    if (parts.length === 1 && parts[0]?.type === 'text' && !parts[0].text.trim()) {
      parts[0] = { type: 'text', text: 'Continue.' }
    }

    const launch = this.pendingLaunchSelections.get(dshSessionId)
    const matchedLaunch = launch && launch.agentId === agentId ? launch : undefined
    this.pendingLaunchSelections.delete(dshSessionId)

    let binding = await this.store.get(dshSessionId)
    if (binding && binding.agentId !== agentId) {
      binding = undefined
    }

    const policy = this.getAgentPolicy?.(agentId)
    const effectiveModelId = policy?.allowModelSelection
      ? (matchedLaunch?.modelId ?? binding?.modelId ?? policy?.defaultModel)
      : (matchedLaunch?.modelId ?? policy?.defaultModel ?? binding?.modelId)
    const effectiveReasoningEffort = policy?.allowModelSelection
      ? (matchedLaunch?.reasoningEffort ?? binding?.reasoningEffort ?? policy?.defaultReasoningEffort)
      : (matchedLaunch?.reasoningEffort ?? policy?.defaultReasoningEffort ?? binding?.reasoningEffort)
    const effectiveTitle = matchedLaunch?.title ?? binding?.title
    const effectiveName = matchedLaunch?.name ?? binding?.name

    const desiredSelections = this.buildDesiredSelections(dshSessionId, effectiveModelId, effectiveReasoningEffort)

    const createConnectorSession = async () => {
      const inspected = await aap.inspectContext(
        { agent: agentId, cwd },
        signal ? { signal } : undefined,
      ).catch(() => undefined)
      const initialSelections = inspected
        ? buildAapSelectionPatch(inspected.selections, desiredSelections)
        : {}
      const created = await aap.createSession({
        agent: agentId,
        cwd,
        ...(Object.keys(initialSelections).length > 0 ? { selections: initialSelections } : {}),
      }, signal ? { signal } : undefined)
      return created.session.id
    }

    let connectorSessionId = binding?.connectorSessionId
    if (!connectorSessionId) {
      connectorSessionId = await createConnectorSession()
      await this.store.set(dshSessionId, {
        agentId,
        connectorSessionId,
        cwd,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(effectiveName ? { name: effectiveName } : {}),
      })
    } else if (
      effectiveModelId !== binding?.modelId
      || effectiveReasoningEffort !== binding?.reasoningEffort
      || effectiveTitle !== binding?.title
      || effectiveName !== binding?.name
    ) {
      await this.store.set(dshSessionId, {
        agentId,
        connectorSessionId,
        cwd,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(effectiveName ? { name: effectiveName } : {}),
      })
    }

    const setupSessionAndSend = async (sessId: string) => {
      const watchAbort = new AbortController()
      const iterable = aap.watchSession({ session_id: sessId }, { signal: watchAbort.signal })
      const iterator = iterable[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done || first.value.type !== 'snapshot') {
        watchAbort.abort()
        throw new Error(`Connector agent "${agentId}" did not return an initial session snapshot`)
      }
      let view = createClientSessionView(first.value.snapshot)

      const livePatch = buildAapSelectionPatch(view.session.selections, desiredSelections)
      if (Object.keys(livePatch).length > 0) {
        const updated = await aap.setSelections(sessId, livePatch, signal ? { signal } : undefined).catch((err) => {
          this.log.debug(`proxy/turn-driver: setSelections failed on ${agentId}`, err)
          return undefined
        })
        if (updated) {
          view = {
            ...view,
            session: { ...view.session, selections: updated.selections },
          }
        }
      }

      const baselineMaxTurnSeq = view.turns.reduce((max, t) => Math.max(max, t.seq), 0)
      const emittedItems = new Map<string, EmittedItemMemo>()
      for (const turn of view.turns) {
        for (const item of turn.items) {
          this.seedItemMemo(emittedItems, item)
        }
      }

      const matchedCmd = matchSlashCommand(parts, view.session.commands)
      if (matchedCmd?.execution === 'action') {
        const res = await aap.runCommand({
          session_id: sessId,
          command_id: matchedCmd.id,
          ...(matchedCmd.args ? { args: matchedCmd.args } : {}),
        }, signal ? { signal } : undefined)
        return {
          watchAbort,
          iterator,
          view,
          baselineMaxTurnSeq,
          emittedItems,
          clientMsgId: randomUUID(),
          actionNotice: res.notice ?? `Ran /${matchedCmd.name}`,
          sendRes: undefined,
        }
      }

      const clientMsgId = randomUUID()
      const sendRes = await aap.send({
        session_id: sessId,
        client_msg_id: clientMsgId,
        parts,
        ...(matchedCmd?.execution === 'turn'
          ? {
              command: {
                id: matchedCmd.id,
                name: matchedCmd.name,
                ...(matchedCmd.args ? { args: matchedCmd.args } : {}),
              },
            }
          : {}),
        delivery: 'auto',
      }, signal ? { signal } : undefined)

      return {
        watchAbort,
        iterator,
        view,
        baselineMaxTurnSeq,
        emittedItems,
        clientMsgId,
        actionNotice: undefined,
        sendRes,
      }
    }

    let started
    try {
      started = await setupSessionAndSend(connectorSessionId)
    } catch (error) {
      if (error instanceof AapError && error.code === 'not_found') {
        connectorSessionId = await createConnectorSession()
        await this.store.set(dshSessionId, {
          agentId,
          connectorSessionId,
          cwd,
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
          ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
          ...(effectiveTitle ? { title: effectiveTitle } : {}),
          ...(effectiveName ? { name: effectiveName } : {}),
        })
        started = await setupSessionAndSend(connectorSessionId)
      } else {
        await aap.close().catch(() => undefined)
        this.openAaps.delete(aap)
        throw error
      }
    }

    const fallbackTitle = !effectiveTitle && typeof started.view.session.title === 'string'
      ? started.view.session.title.trim()
      : ''
    if (fallbackTitle && !GENERIC_SESSION_TITLES.has(fallbackTitle.toLowerCase())) {
      await this.store.set(dshSessionId, {
        agentId,
        connectorSessionId,
        cwd,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        title: fallbackTitle,
        ...(effectiveName ? { name: effectiveName } : {}),
      }).catch(() => undefined)
    }

    const seenUserMsgKeys = new Set<string>(pending.map(p => p.key))
    const ownClientMsgIds = new Set<string>([started.clientMsgId])
    const queue = new AsyncEventQueue<PumpEvent>()
    const active: ActiveTurn = {
      dshSessionId,
      agentId,
      connectorSessionId,
      aap,
      watchAbort: started.watchAbort,
      queue,
      seenUserMsgKeys,
      ownClientMsgIds,
      emittedItems: started.emittedItems,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
      baselineMaxTurnSeq: started.baselineMaxTurnSeq,
      ...(started.sendRes && (started.sendRes.outcome === 'started' || started.sendRes.outcome === 'steered')
        ? { targetTurnId: started.sendRes.turn_id }
        : {}),
      view: started.view,
      settled: false,
      lastChecklistKey: '',
      lastTodosJson: '',
      checklistSync: Promise.resolve(),
      pumpDone: Promise.resolve(),
    }

    if (started.actionNotice !== undefined) {
      active.settled = true
      started.watchAbort.abort()
      queue.push({ type: 'text-delta', text: started.actionNotice })
      queue.push({ type: 'turn-end', status: 'completed' })
      queue.close()
      active.pumpDone = aap.close().catch(() => undefined).finally(() => {
        this.openAaps.delete(aap)
      })
      return active
    }

    // Sync any pre-existing blocking interactions & checklist immediately.
    this.approvalBridge.syncInteractions(
      dshSessionId,
      connectorSessionId,
      agentId,
      aap,
      active.view.interactions,
    )
    this.scheduleChecklistSync(active, active.view.slots)

    active.pumpDone = this.pumpWatchLoop(active, started.iterator).finally(() => {
      void aap.close().catch(() => undefined)
      this.openAaps.delete(aap)
    })

    return active
  }

  private scheduleChecklistSync(active: ActiveTurn, slots: readonly SlotSummary[]): void {
    const checklist = slots.find(s => s.kind === 'checklist')
    const key = checklist ? `${checklist.id}@${checklist.updated_at}` : ''
    if (key === active.lastChecklistKey) return
    active.lastChecklistKey = key

    active.checklistSync = active.checklistSync.then(async () => {
      const liveAgent = this.ctx.get('agents')?.get(active.dshSessionId as never)
      if (!liveAgent) return

      let todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> = []
      if (checklist) {
        const snap = await active.aap.getSlot(
          { session_id: active.connectorSessionId, slot_id: checklist.id },
          { signal: active.watchAbort.signal },
        ).catch(() => undefined)
        if (!snap || snap.kind !== 'checklist') return
        todos = snap.entries.map(entry => ({
          content: entry.text,
          status: entry.status === 'completed'
            ? 'completed'
            : entry.status === 'in_progress'
              ? 'in_progress'
              : 'pending',
        }))
      }

      const json = JSON.stringify(todos)
      if (json === active.lastTodosJson) return
      active.lastTodosJson = json
      try {
        liveAgent.session.append('todo/write', { todos })
      } catch (error) {
        this.log.debug('proxy/turn-driver: failed appending todo/write', error)
      }
    }).catch(() => undefined)
  }

  private seedItemMemo(memos: Map<string, EmittedItemMemo>, item: TimelineItem): void {
    switch (item.type) {
      case 'thinking':
        memos.set(item.id, { type: 'thinking', text: item.text })
        return
      case 'message':
        memos.set(item.id, { type: 'message', text: aapTurnText(item.parts) })
        return
      case 'tool':
        memos.set(item.id, { type: 'tool', text: '', mirrorId: item.id, toolSettled: true })
        return
      default:
        return
    }
  }

  private async pumpWatchLoop(
    active: ActiveTurn,
    iterator: AsyncIterator<WatchEvent>,
  ): Promise<void> {
    try {
      while (!active.settled && !active.watchAbort.signal.aborted) {
        const next = await iterator.next()
        if (next.done) {
          if (!active.settled) {
            active.settled = true
            this.toolCoordinator.cancelSession(active.dshSessionId)
            this.approvalBridge.cancelSession(active.dshSessionId)
            active.queue.push({
              type: 'turn-end',
              status: 'error',
              errorMessage: 'Connector session watch stream closed before turn finished',
            })
            active.queue.close()
          }
          return
        }

        const ev = next.value
        const nextView = applyWatchEvent(active.view, ev)
        if (!nextView) {
          active.settled = true
          this.toolCoordinator.cancelSession(active.dshSessionId, 'External session deleted')
          this.approvalBridge.cancelSession(active.dshSessionId)
          active.queue.push({
            type: 'turn-end',
            status: 'error',
            errorMessage: 'Connector session was deleted during turn',
          })
          active.queue.close()
          active.watchAbort.abort()
          return
        }
        active.view = nextView

        if (ev.type === 'interactions_upsert' || ev.type === 'snapshot') {
          this.approvalBridge.syncInteractions(
            active.dshSessionId,
            active.connectorSessionId,
            active.agentId,
            active.aap,
            active.view.interactions,
          )
        }
        if (ev.type === 'snapshot' || ev.type === 'slot_summary_upsert' || ev.type === 'slot_deleted') {
          this.scheduleChecklistSync(active, active.view.slots)
        }

        const turn = this.findActiveTurn(active)
        if (!turn) continue

        if (!active.targetTurnId) active.targetTurnId = turn.id
        this.processTurnItems(active, turn)

        if (turn.status !== 'running') {
          active.settled = true
          for (const item of turn.items) {
            if (item.type === 'tool' && (item.status === 'pending' || item.status === 'in_progress')) {
              const memo = active.emittedItems.get(item.id)
              if (memo?.mirrorId && !memo.toolSettled) {
                memo.toolSettled = true
                this.toolCoordinator.resolve(memo.mirrorId, {
                  status: turn.status === 'error' ? 'failed' : 'completed',
                  summary: `${item.title} (${turn.status})`,
                  meta: {
                    toolKind: item.kind,
                    title: item.title,
                    status: turn.status === 'error' ? 'failed' : 'completed',
                  },
                })
              }
            }
          }
          await active.checklistSync
          this.approvalBridge.cancelSession(active.dshSessionId)
          const usage = toTokenUsage(active.view.session)
          active.queue.push({
            type: 'turn-end',
            status: turn.status,
            ...(turn.error?.message ? { errorMessage: turn.error.message } : {}),
            ...(usage ? { usage } : {}),
          })
          active.queue.close()
          active.watchAbort.abort()
          return
        }
      }
    } catch (error) {
      if (active.watchAbort.signal.aborted || active.settled) return
      active.settled = true
      this.toolCoordinator.cancelSession(active.dshSessionId)
      this.approvalBridge.cancelSession(active.dshSessionId)
      active.queue.push({ type: 'pump-error', error })
      active.queue.close()
    }
  }

  private findActiveTurn(active: ActiveTurn): Turn | undefined {
    if (active.targetTurnId) {
      const byId = active.view.turns.find(t => t.id === active.targetTurnId)
      if (byId) return byId
    }
    for (const turn of active.view.turns) {
      if (turn.seq > active.baselineMaxTurnSeq) return turn
    }
    return undefined
  }

  private processTurnItems(active: ActiveTurn, turn: Turn): void {
    for (const item of turn.items) {
      switch (item.type) {
        case 'thinking': {
          const prev = active.emittedItems.get(item.id)
          const prevText = prev?.text ?? ''
          if (item.text !== prevText) {
            const delta = item.text.startsWith(prevText) ? item.text.slice(prevText.length) : item.text
            active.emittedItems.set(item.id, { type: 'thinking', text: item.text })
            if (delta) active.queue.push({ type: 'thinking-delta', text: delta })
          }
          break
        }
        case 'message': {
          const text = aapTurnText(item.parts)
          const prev = active.emittedItems.get(item.id)
          const prevText = prev?.text ?? ''
          if (text !== prevText) {
            const delta = text.startsWith(prevText) ? text.slice(prevText.length) : text
            active.emittedItems.set(item.id, { type: 'message', text })
            if (delta) active.queue.push({ type: 'text-delta', text: delta })
          }
          break
        }
        case 'notice': {
          const text = item.detail ? `\n${item.title}: ${item.detail}\n` : `\n${item.title}\n`
          if (!active.emittedItems.has(item.id) && text.trim()) {
            active.emittedItems.set(item.id, { type: 'notice', text })
            active.queue.push({ type: 'text-delta', text })
          }
          break
        }
        case 'tool': {
          let memo = active.emittedItems.get(item.id)
          if (!memo) {
            const mirrorId = `${item.id}:${randomUUID().slice(0, 8)}`
            memo = { type: 'tool', text: '', mirrorId, toolSettled: false }
            active.emittedItems.set(item.id, memo)
            this.toolCoordinator.register(mirrorId, active.dshSessionId)
            active.queue.push({ type: 'tool-start', item, mirrorId })
          }
          if (!memo.toolSettled && (item.status === 'completed' || item.status === 'failed')) {
            memo.toolSettled = true
            this.toolCoordinator.resolve(memo.mirrorId!, aapToolItemToMirrorResult(item))
          }
          break
        }
        default:
          break
      }
    }
  }

  private async *consumeStepFromTurn(
    active: ActiveTurn,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    let nextIndex = 0
    let openBlock: { index: number; type: 'reasoning' | 'text'; text: string } | undefined

    const closeOpenBlock = function* (): Iterable<StreamChunk> {
      if (!openBlock) return
      const current = openBlock
      openBlock = undefined
      if (current.type === 'reasoning') {
        yield { type: 'block-end', index: current.index, block: { type: 'reasoning', text: current.text } }
      } else {
        yield { type: 'block-end', index: current.index, block: { type: 'text', text: current.text } }
      }
    }

    const emitToolCall = function* (item: ToolItem, mirrorId: string): Iterable<StreamChunk> {
      const index = nextIndex++
      const callId = mirrorId as ToolCallId
      const args = aapToolItemToMirrorArgs(active.agentId, item, mirrorId)
      const argsJson = JSON.stringify(args)
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: callId, name: CONNECTOR_TOOL_MIRROR_NAME, argumentsDelta: argsJson }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id: callId, name: CONNECTOR_TOOL_MIRROR_NAME, arguments: argsJson },
      }
    }

    try {
      while (true) {
        const next = await active.queue.next(signal)
        if (next.done) {
          yield* closeOpenBlock()
          await this.disposeTurn(active.dshSessionId, false)
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }

        const ev = next.value
        switch (ev.type) {
          case 'thinking-delta': {
            if (openBlock && openBlock.type !== 'reasoning') {
              yield* closeOpenBlock()
            }
            if (!openBlock) {
              openBlock = { index: nextIndex++, type: 'reasoning', text: '' }
              yield { type: 'block-start', index: openBlock.index, blockType: 'reasoning' }
            }
            openBlock.text += ev.text
            yield { type: 'reasoning-delta', index: openBlock.index, text: ev.text }
            break
          }
          case 'text-delta': {
            if (openBlock && openBlock.type !== 'text') {
              yield* closeOpenBlock()
            }
            if (!openBlock) {
              openBlock = { index: nextIndex++, type: 'text', text: '' }
              yield { type: 'block-start', index: openBlock.index, blockType: 'text' }
            }
            openBlock.text += ev.text
            yield { type: 'text-delta', index: openBlock.index, text: ev.text }
            break
          }
          case 'tool-start': {
            yield* closeOpenBlock()
            yield* emitToolCall(ev.item, ev.mirrorId)
            while (true) {
              const extra = active.queue.tryShiftWhere(e => e.type === 'tool-start')
              if (!extra || extra.type !== 'tool-start') break
              yield* emitToolCall(extra.item, extra.mirrorId)
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          case 'turn-end': {
            yield* closeOpenBlock()
            await this.disposeTurn(active.dshSessionId, false)
            if (ev.usage) yield { type: 'usage', usage: ev.usage }
            if (ev.status === 'interrupted') {
              yield {
                type: 'finish',
                reason: { kind: 'aborted', failure: { message: 'Turn interrupted', code: 'ABORTED' } },
              }
            } else if (ev.status === 'error') {
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    message: ev.errorMessage || `External agent "${active.agentId}" turn failed`,
                    code: 'UNKNOWN',
                  },
                },
              }
            } else {
              yield { type: 'finish', reason: { kind: 'stop' } }
            }
            return
          }
          case 'pump-error': {
            yield* closeOpenBlock()
            await this.disposeTurn(active.dshSessionId, false)
            const msg = ev.error instanceof Error ? ev.error.message : String(ev.error)
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { message: msg, code: 'TRANSPORT' } },
            }
            return
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        await this.disposeTurn(active.dshSessionId, true)
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { message: 'Turn aborted by DSH', code: 'ABORTED' } },
        }
        return
      }
      await this.disposeTurn(active.dshSessionId, false)
      throw error
    }
  }

  async disposeTurn(dshSessionId: string, sendInterrupt: boolean): Promise<void> {
    const active = this.activeTurns.get(dshSessionId)
    if (!active) return
    this.activeTurns.delete(dshSessionId)
    if (sendInterrupt && !active.settled) {
      await active.aap.interrupt(active.connectorSessionId).catch(() => undefined)
    }
    active.settled = true
    active.watchAbort.abort()
    active.queue.close()
    this.toolCoordinator.cancelSession(dshSessionId)
    this.approvalBridge.cancelSession(dshSessionId)
    await active.pumpDone.catch(() => undefined)
    await active.aap.close().catch(() => undefined)
    this.openAaps.delete(active.aap)
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.activeTurns.keys()].map(id => this.disposeTurn(id, true)))
    await Promise.allSettled([...this.openAaps].map(aap => aap.close().catch(() => undefined)))
    this.openAaps.clear()
  }
}
