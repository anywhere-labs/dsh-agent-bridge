/**
 * One ACP session backed by an AAP v0.1 session (`AapClient`).
 * Subscribes to `sessions.watch`, converts whole-item upserts into incremental
 * ACP chunks/tool updates, bridges interactions to `session/request_permission`
 * and `elicitation/create`, and keeps Connector-side turns alive on disconnect.
 */

import { RequestError, type PromptResponse, type SessionConfigOption, type SessionUpdate } from '@agentclientprotocol/sdk'
import {
  AapClient, AapError, applyWatchEvent, createClientSessionView, type ClientSessionView,
  type Interaction, type Session, type SlotSummary, type TimelineItem,
  type Turn, type WatchEvent,
} from '@anywhere-labs/aap'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Log } from '../host/log.js'
import {
  aapChecklistToAcpPlan, aapCommandsToAcp, aapErrorToRequestError, aapPartsToText,
  aapSelectionsToAcpConfig, aapToolCallUpdate, aapToolFingerprint, acpValueToAapSelectionValue,
  interactionToElicitation, interactionToPermissionParams, materializeAcpPrompt,
  turnStopResult, usageSummaryToAcp, type TurnStopResult,
} from './convert.js'

export interface AapAcpClient {
  readonly elicitation: boolean
  readonly booleanOptions: boolean
  update(sessionId: string, update: SessionUpdate): Promise<void>
  requestPermission(params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>
  elicit(params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>
}

interface EmittedItemState {
  type: TimelineItem['type']
  text?: string
  toolFingerprint?: string
}

interface InflightPrompt {
  clientMsgId: string
  queueId?: string
  turnId?: string
  cancelRequested: boolean
  settled: boolean
  promise: Promise<PromptResponse>
  settle(result: TurnStopResult): void
}

const MAX_OWN_MSG_IDS = 128

export class AapAcpSession {
  private view: ClientSessionView | undefined
  private watchAbort: AbortController | undefined
  private closedFlag = false
  private tempDirPromise: Promise<string> | undefined
  private tempDirPath: string | undefined
  private outputQueue: Promise<void> = Promise.resolve()

  private readonly emittedItems = new Map<string, EmittedItemState>()
  private readonly ownClientMsgIds = new Set<string>()
  private readonly inflights: InflightPrompt[] = []
  private readonly activeInteractions = new Map<string, AbortController>()
  private readonly slotVersions = new Map<string, string>()

  private lastConfigJson = ''
  private lastCommandsJson = ''
  private lastTitle: string | undefined
  private lastPlanJson = '[]'
  private lastUsageUpdateJson = ''

  constructor(
    readonly id: string,
    readonly workingDirectory: string,
    private readonly aap: AapClient,
    private readonly client: AapAcpClient,
    private readonly log: Log,
  ) {}

  get closed(): boolean {
    return this.closedFlag
  }

  get title(): string | undefined {
    return this.view?.session.title
  }

  configOptions(): SessionConfigOption[] {
    return aapSelectionsToAcpConfig(this.view?.session.selections ?? [], this.client.booleanOptions)
  }

  /**
   * Subscribe to `sessions.watch`, receive the initial `Snapshot`, replay history when requested,
   * and start forwarding live updates.
   */
  async open(replay: boolean): Promise<SessionConfigOption[]> {
    if (this.closedFlag) throw RequestError.invalidParams(undefined, '会话已关闭。')

    const abort = new AbortController()
    this.watchAbort = abort
    const iterable = this.aap.watchSession({ session_id: this.id }, { signal: abort.signal })
    const iterator = iterable[Symbol.asyncIterator]()

    let first: IteratorResult<WatchEvent>
    try {
      first = await iterator.next()
    } catch (error) {
      abort.abort()
      throw aapErrorToRequestError(error)
    }

    if (this.closedFlag) {
      abort.abort()
      throw RequestError.invalidParams(undefined, '会话已关闭。')
    }
    if (first.done || first.value.type !== 'snapshot') {
      abort.abort()
      throw RequestError.internalError(undefined, 'Agent 未返回会话快照。')
    }

    const snapshot = first.value.snapshot
    this.view = createClientSessionView(snapshot)
    this.lastConfigJson = JSON.stringify(this.configOptions())
    this.lastTitle = snapshot.session.title
    this.lastCommandsJson = JSON.stringify(aapCommandsToAcp(snapshot.session.commands))

    for (const turn of this.view.turns) {
      this.emitTurnItems(turn, replay ? 'replay' : 'seed')
    }
    if (replay) {
      await this.flushOutput()
    }

    void this.pump(iterator, abort.signal)
    return this.configOptions()
  }

  /**
   * Emit post-open initial notifications (commands, checklist plan, pending interactions)
   * after the ACP `session/new` / `session/load` / `session/resume` response has been sent.
   */
  scheduleInitialSync(): void {
    setImmediate(() => {
      if (this.closedFlag || !this.view) return
      const commands = aapCommandsToAcp(this.view.session.commands)
      if (commands.length > 0) {
        this.enqueueUpdate({ sessionUpdate: 'available_commands_update', availableCommands: commands })
      }
      this.emitUsageUpdate(this.view.session)
      for (const slot of this.view.slots) {
        if (slot.kind === 'checklist') {
          this.refreshChecklistSlot(slot)
        }
      }
      this.reconcileInteractions()
    })
  }

  private async ensureTempDir(): Promise<string> {
    if (!this.tempDirPromise) {
      const dir = join(tmpdir(), `dsh-aap-acp-${randomUUID()}`)
      this.tempDirPath = dir
      this.tempDirPromise = Promise.resolve(dir)
    }
    return this.tempDirPromise
  }

  private enqueueUpdate(update: SessionUpdate): void {
    if (this.closedFlag) return
    this.outputQueue = this.outputQueue.then(async () => {
      if (this.closedFlag) return
      await this.client.update(this.id, update)
    }).catch((error) => {
      this.log.debug('aap-acp: failed to send session/update', error)
    })
  }

  private async flushOutput(): Promise<void> {
    await this.outputQueue
  }

  private rememberOwnMsgId(clientMsgId: string): void {
    this.ownClientMsgIds.add(clientMsgId)
    if (this.ownClientMsgIds.size > MAX_OWN_MSG_IDS) {
      const oldest = this.ownClientMsgIds.values().next().value
      if (oldest !== undefined) this.ownClientMsgIds.delete(oldest)
    }
  }

  private emitTurnItems(turn: Turn, mode: 'replay' | 'seed' | 'live'): void {
    for (const item of turn.items) {
      this.emitItemDelta(item, mode)
    }
  }

  private emitItemDelta(item: TimelineItem, mode: 'replay' | 'seed' | 'live'): void {
    const prev = this.emittedItems.get(item.id)
    switch (item.type) {
      case 'user': {
        const text = aapPartsToText(item.parts)
        if (mode === 'seed' || (mode === 'live' && item.client_msg_id && this.ownClientMsgIds.has(item.client_msg_id))) {
          this.emittedItems.set(item.id, { type: 'user', text })
          return
        }
        const prevText = prev?.type === 'user' ? (prev.text ?? '') : ''
        if (text === prevText) return
        const delta = text.startsWith(prevText) ? text.slice(prevText.length) : text
        this.emittedItems.set(item.id, { type: 'user', text })
        if (delta) {
          this.enqueueUpdate({
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: delta },
          })
        }
        return
      }
      case 'message':
      case 'thinking': {
        const text = item.type === 'message' ? aapPartsToText(item.parts) : item.text
        if (mode === 'seed') {
          this.emittedItems.set(item.id, { type: item.type, text })
          return
        }
        const prevText = prev?.type === item.type ? (prev.text ?? '') : ''
        if (text === prevText) return
        const delta = text.startsWith(prevText) ? text.slice(prevText.length) : text
        this.emittedItems.set(item.id, { type: item.type, text })
        if (delta) {
          this.enqueueUpdate({
            sessionUpdate: item.type === 'message' ? 'agent_message_chunk' : 'agent_thought_chunk',
            content: { type: 'text', text: delta },
          })
        }
        return
      }
      case 'tool': {
        const fp = aapToolFingerprint(item)
        if (mode === 'seed') {
          this.emittedItems.set(item.id, { type: 'tool', toolFingerprint: fp })
          return
        }
        if (!prev) {
          this.emittedItems.set(item.id, { type: 'tool', toolFingerprint: fp })
          this.enqueueUpdate(aapToolCallUpdate(item, true))
          return
        }
        if (prev.toolFingerprint !== fp) {
          prev.toolFingerprint = fp
          this.enqueueUpdate(aapToolCallUpdate(item, false))
        }
        return
      }
      case 'notice': {
        const text = item.detail ? `${item.title}\n${item.detail}` : item.title
        if (mode === 'seed') {
          this.emittedItems.set(item.id, { type: 'notice', text })
          return
        }
        if (!prev && text) {
          this.emittedItems.set(item.id, { type: 'notice', text })
          this.enqueueUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          })
        }
        return
      }
      default:
        return
    }
  }

  private emitSessionMetadataUpdates(session: Session): void {
    const nextConfig = this.configOptions()
    const nextConfigJson = JSON.stringify(nextConfig)
    if (nextConfigJson !== this.lastConfigJson) {
      this.lastConfigJson = nextConfigJson
      this.enqueueUpdate({ sessionUpdate: 'config_option_update', configOptions: nextConfig })
    }

    const nextCommands = aapCommandsToAcp(session.commands)
    const nextCommandsJson = JSON.stringify(nextCommands)
    if (nextCommandsJson !== this.lastCommandsJson) {
      this.lastCommandsJson = nextCommandsJson
      this.enqueueUpdate({ sessionUpdate: 'available_commands_update', availableCommands: nextCommands })
    }

    if (session.title && session.title !== this.lastTitle) {
      this.lastTitle = session.title
      this.enqueueUpdate({
        sessionUpdate: 'session_info_update',
        title: session.title,
        updatedAt: session.updated_at,
      })
    }

    this.emitUsageUpdate(session)
  }

  private emitUsageUpdate(session: Session): void {
    const usage = session.usage
    if (!usage || usage.context_used_tokens === undefined || usage.context_limit_tokens === undefined) return
    const update: SessionUpdate = {
      sessionUpdate: 'usage_update',
      used: usage.context_used_tokens,
      size: usage.context_limit_tokens,
      ...(usage.cost_usd !== undefined ? { cost: { amount: usage.cost_usd, currency: 'USD' } } : {}),
    }
    const json = JSON.stringify(update)
    if (json !== this.lastUsageUpdateJson) {
      this.lastUsageUpdateJson = json
      this.enqueueUpdate(update)
    }
  }

  private refreshChecklistSlot(slot: SlotSummary): void {
    if (this.slotVersions.get(slot.id) === slot.updated_at) return
    this.slotVersions.set(slot.id, slot.updated_at)
    const signal = this.watchAbort?.signal
    void this.aap.getSlot({ session_id: this.id, slot_id: slot.id }, signal ? { signal } : undefined)
      .then((snap) => {
        if (this.closedFlag || snap.kind !== 'checklist') return
        const entries = aapChecklistToAcpPlan(snap.entries)
        const json = JSON.stringify(entries)
        if (json !== this.lastPlanJson) {
          this.lastPlanJson = json
          this.enqueueUpdate({ sessionUpdate: 'plan', entries })
        }
      })
      .catch((error) => {
        this.log.debug('aap-acp: failed to read checklist slot', error)
      })
  }

  private reconcileInteractions(): void {
    const interactions = this.view?.interactions ?? []
    const currentIds = new Set(interactions.map(item => item.id))
    for (const [id, controller] of this.activeInteractions) {
      if (!currentIds.has(id)) {
        controller.abort()
        this.activeInteractions.delete(id)
      }
    }
    for (const interaction of interactions) {
      if (!interaction.blocking || this.activeInteractions.has(interaction.id)) continue
      const controller = new AbortController()
      this.activeInteractions.set(interaction.id, controller)
      void this.handleInteraction(interaction, controller.signal)
        .finally(() => {
          if (this.activeInteractions.get(interaction.id) === controller) {
            this.activeInteractions.delete(interaction.id)
          }
        })
    }
  }

  private async handleInteraction(interaction: Interaction, signal: AbortSignal): Promise<void> {
    try {
      const permissionParams = interactionToPermissionParams(this.id, interaction)
      if (permissionParams) {
        const res = await this.client.requestPermission(permissionParams, signal)
        if (signal.aborted || this.closedFlag) return
        const outcome = res.outcome as { outcome?: unknown; optionId?: unknown } | undefined
        if (outcome?.outcome === 'selected' && typeof outcome.optionId === 'string') {
          await this.aap.interact({
            session_id: this.id,
            interaction_id: interaction.id,
            action_id: outcome.optionId,
          }).catch((error) => {
            if (error instanceof AapError && error.code === 'interaction_closed') return
            throw error
          })
        }
        return
      }

      if (this.client.elicitation) {
        const elicitation = interactionToElicitation(this.id, interaction)
        if (elicitation) {
          const res = await this.client.elicit(elicitation.params, signal)
          if (signal.aborted || this.closedFlag) return
          if (res.action === 'accept' && res.content && typeof res.content === 'object' && !Array.isArray(res.content)) {
            await this.aap.interact({
              session_id: this.id,
              interaction_id: interaction.id,
              action_id: elicitation.actionId,
              input: elicitation.extractInput(res.content as Record<string, unknown>),
            }).catch((error) => {
              if (error instanceof AapError && error.code === 'interaction_closed') return
              throw error
            })
          }
        }
      }
    } catch (error) {
      if (!signal.aborted && !this.closedFlag) {
        this.log.debug('aap-acp: interaction handling failed', error)
      }
    }
  }

  private bindAndCheckTurn(turn: Turn): void {
    for (const inflight of this.inflights) {
      if (inflight.settled) continue
      if (
        !inflight.turnId
        && turn.items.some(item => item.type === 'user' && item.client_msg_id === inflight.clientMsgId)
      ) {
        inflight.turnId = turn.id
      }
      if (inflight.turnId === turn.id && turn.status !== 'running') {
        this.settleInflightAfterFlush(inflight, turn)
      }
    }
  }

  private tryResolveExistingTurn(inflight: InflightPrompt): void {
    if (inflight.settled || !this.view) return
    for (const turn of this.view.turns) {
      if (
        !inflight.turnId
        && turn.items.some(item => item.type === 'user' && item.client_msg_id === inflight.clientMsgId)
      ) {
        inflight.turnId = turn.id
      }
      if (inflight.turnId === turn.id && turn.status !== 'running') {
        this.settleInflightAfterFlush(inflight, turn)
        return
      }
    }
  }

  private settleInflightAfterFlush(inflight: InflightPrompt, turn: Turn): void {
    if (inflight.settled) return
    inflight.settled = true
    const usage = usageSummaryToAcp(this.view?.session.usage)
    const result = turnStopResult(turn, inflight.cancelRequested, usage)
    void this.outputQueue.then(() => {
      inflight.settle(result)
    })
  }

  private async pump(iterator: AsyncIterator<WatchEvent>, signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted && !this.closedFlag) {
        const next = await iterator.next()
        if (next.done || signal.aborted || this.closedFlag) break
        const event = next.value
        this.view = applyWatchEvent(this.view, event)

        switch (event.type) {
          case 'snapshot': {
            if (this.view) {
              this.emitSessionMetadataUpdates(this.view.session)
              for (const turn of this.view.turns) {
                this.emitTurnItems(turn, 'live')
                this.bindAndCheckTurn(turn)
              }
              for (const slot of this.view.slots) {
                if (slot.kind === 'checklist') this.refreshChecklistSlot(slot)
              }
              this.reconcileInteractions()
            }
            break
          }
          case 'session_upsert': {
            this.emitSessionMetadataUpdates(event.session)
            break
          }
          case 'turn_upsert': {
            this.emitTurnItems(event.turn, 'live')
            this.bindAndCheckTurn(event.turn)
            break
          }
          case 'item_upsert': {
            if (event.item.type === 'user' && event.item.client_msg_id) {
              const clientMsgId = event.item.client_msg_id
              const match = this.inflights.find(
                item => !item.settled && !item.turnId && item.clientMsgId === clientMsgId,
              )
              if (match) match.turnId = event.turn_id
            }
            this.emitItemDelta(event.item, 'live')
            break
          }
          case 'interactions_upsert': {
            this.reconcileInteractions()
            break
          }
          case 'slot_summary_upsert': {
            if (event.slot.kind === 'checklist') {
              this.refreshChecklistSlot(event.slot)
            }
            break
          }
          case 'slot_deleted': {
            if (this.slotVersions.delete(event.slot_id) && this.lastPlanJson !== '[]') {
              this.lastPlanJson = '[]'
              this.enqueueUpdate({ sessionUpdate: 'plan', entries: [] })
            }
            break
          }
          case 'session_deleted': {
            this.failAllInflights(RequestError.resourceNotFound('会话已被删除。'))
            await this.close()
            return
          }
        }
      }
    } catch (error) {
      if (!signal.aborted && !this.closedFlag) {
        this.log.debug('aap-acp: watchSession ended with error', error)
        this.failAllInflights(aapErrorToRequestError(error))
      }
    }
  }

  private failAllInflights(error: RequestError): void {
    for (const inflight of this.inflights) {
      if (inflight.settled) continue
      inflight.settled = true
      inflight.settle({ error })
    }
  }

  private async cancelPrompt(inflight: InflightPrompt): Promise<void> {
    inflight.cancelRequested = true
    if (inflight.queueId && !inflight.turnId) {
      await this.aap.cancelQueued(this.id, inflight.queueId).catch(() => undefined)
      if (!inflight.settled) {
        inflight.settled = true
        inflight.settle({ response: { stopReason: 'cancelled' } })
      }
      return
    }
    await this.aap.interrupt(this.id).catch(() => undefined)
  }

  async prompt(blocks: readonly unknown[], signal: AbortSignal): Promise<PromptResponse> {
    if (this.closedFlag) throw RequestError.invalidParams(undefined, '会话已关闭。')

    // Handle action-style slash commands registered on the AAP session.
    const typedBlocks = blocks as Parameters<typeof materializeAcpPrompt>[0]
    if (typedBlocks[0]?.type === 'text') {
      const fullText = typedBlocks.filter(b => b.type === 'text').map(b => b.text).join('').trim()
      const match = /^\/([A-Za-z0-9][\w:.-]*)(?:\s+([\s\S]*))?$/u.exec(fullText)
      if (match) {
        const name = match[1]!
        const args = match[2]?.trim()
        const cmd = this.view?.session.commands.find(
          item => !item.disabled && item.execution === 'action' && (item.id === name || item.name.replace(/^\/+/u, '') === name),
        )
        if (cmd) {
          try {
            const res = await this.aap.runCommand({
              session_id: this.id,
              command_id: cmd.id,
              ...(args ? { args } : {}),
            }, { signal })
            if (res.notice) {
              this.enqueueUpdate({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: res.notice },
              })
              await this.flushOutput()
            }
            return { stopReason: 'end_turn' }
          } catch (error) {
            throw aapErrorToRequestError(error)
          }
        }
      }
    }

    const parts = await materializeAcpPrompt(typedBlocks, {
      ensureTempDir: () => this.ensureTempDir(),
    })

    const clientMsgId = randomUUID()
    this.rememberOwnMsgId(clientMsgId)

    let resolvePrompt!: (value: PromptResponse) => void
    let rejectPrompt!: (reason: unknown) => void
    const promise = new Promise<PromptResponse>((resolve, reject) => {
      resolvePrompt = resolve
      rejectPrompt = reject
    })

    const inflight: InflightPrompt = {
      clientMsgId,
      cancelRequested: signal.aborted,
      settled: false,
      promise,
      settle: (result) => {
        const index = this.inflights.indexOf(inflight)
        if (index !== -1) this.inflights.splice(index, 1)
        signal.removeEventListener('abort', onAbort)
        if ('response' in result) resolvePrompt(result.response)
        else rejectPrompt(result.error)
      },
    }

    const onAbort = () => {
      void this.cancelPrompt(inflight)
    }
    this.inflights.push(inflight)
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const sendRes = await this.aap.send({
        session_id: this.id,
        client_msg_id: clientMsgId,
        parts,
        delivery: 'auto',
      })
      if (sendRes.outcome === 'started' || sendRes.outcome === 'steered') {
        inflight.turnId = sendRes.turn_id
      } else {
        inflight.queueId = sendRes.queue_id
      }
      this.tryResolveExistingTurn(inflight)
    } catch (error) {
      if (!inflight.settled) {
        inflight.settled = true
        inflight.settle({ error: aapErrorToRequestError(error) })
      }
    }

    return inflight.promise
  }

  async steer(blocks: readonly unknown[]): Promise<{ outcome: 'injected' | 'promptRequired' }> {
    if (this.closedFlag) throw RequestError.invalidParams(undefined, '会话已关闭。')
    if (this.view?.session.status !== 'running') {
      return { outcome: 'promptRequired' }
    }
    const parts = await materializeAcpPrompt(blocks as Parameters<typeof materializeAcpPrompt>[0], {
      ensureTempDir: () => this.ensureTempDir(),
    })
    const clientMsgId = randomUUID()
    this.rememberOwnMsgId(clientMsgId)
    try {
      await this.aap.send({
        session_id: this.id,
        client_msg_id: clientMsgId,
        parts,
        delivery: 'steer',
      })
      return { outcome: 'injected' }
    } catch (error) {
      if (error instanceof AapError && error.code === 'invalid_argument' && /idle|not running/iu.test(error.message)) {
        return { outcome: 'promptRequired' }
      }
      throw aapErrorToRequestError(error)
    }
  }

  async cancel(): Promise<void> {
    if (this.closedFlag) return
    const pending = [...this.inflights]
    for (const inflight of pending) {
      await this.cancelPrompt(inflight)
    }
    if (pending.length === 0) {
      await this.aap.interrupt(this.id).catch(() => undefined)
    }
  }

  async setConfig(configId: string, rawValue: unknown): Promise<SessionConfigOption[]> {
    if (this.closedFlag || !this.view) throw RequestError.invalidParams(undefined, '会话已关闭。')
    const selection = this.view.session.selections.find(item => item.id === configId)
    if (!selection) {
      throw RequestError.invalidParams(undefined, `未知的配置项：${configId}`)
    }
    const value = acpValueToAapSelectionValue(selection, rawValue)
    try {
      const { selections } = await this.aap.setSelections(this.id, { [configId]: value })
      this.view = {
        ...this.view,
        session: {
          ...this.view.session,
          selections,
        },
      }
      const next = this.configOptions()
      this.lastConfigJson = JSON.stringify(next)
      return next
    } catch (error) {
      throw aapErrorToRequestError(error)
    }
  }

  /**
   * Release the local ACP view without calling `aap.interrupt`:
   * per AAP Invariant #7, detaching/closing a watcher never aborts background Connector turns.
   */
  async close(): Promise<void> {
    if (this.closedFlag) return
    this.closedFlag = true
    this.watchAbort?.abort()
    this.watchAbort = undefined
    for (const controller of this.activeInteractions.values()) {
      controller.abort()
    }
    this.activeInteractions.clear()

    for (const inflight of [...this.inflights]) {
      if (!inflight.settled) {
        inflight.settled = true
        inflight.settle({ response: { stopReason: 'cancelled' } })
      }
    }
    if (this.tempDirPath) {
      const dir = this.tempDirPath
      this.tempDirPath = undefined
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
