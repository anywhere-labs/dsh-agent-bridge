/**
 * Lazily-hydrated live follow stream and native backwards pagination for one
 * DSH direct-subagent Slot (`kind: 'timeline'`). Only attaches to DSH's
 * Session Controller when a client calls `get_slot`, `watch_slot`, or
 * `get_timeline({ slot_id })`, keeping parent session snapshots lightweight.
 */

import { performance } from 'node:perf_hooks'
import {
  AapError, type AapSessionEngine, type CommandInvocation, type ContentPart, type SlotSummary, type TimelineItem,
} from '@anywhere-labs/aap'
import type { SessionFollowFrame, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DshHost } from '../host/dsh-host.js'
import type { Log } from '../host/log.js'
import { record } from '../host/types.js'
import { completeLeadingTurnWindow, oldestSeqOf } from './history-window.js'
import { adaptiveStreamFlushMs, estimateTimelineBatchChars, UNOPTIMIZED_STREAM_FLUSH_MS } from './stream-throttle.js'
import {
  DshTimelineProjector, parseSubagentCatalogProjection, turnIdOf, type SubagentCatalogItem,
} from './timeline.js'

const INITIAL_TURNS_MIN = 30

export type LocalSubagentMode = 'one-shot' | 'continuable' | 'unknown'

export interface SubagentTrackCallbacks {
  onStatusChanged(childSessionId: string, status: SlotSummary['status']): void
  onSubagentsDiscovered?(directParentSessionId: string, entries: readonly SubagentCatalogItem[]): void
  isStreamOptimizationEnabled?(): boolean
}

export class DshSubagentTrack {
  readonly projector: DshTimelineProjector
  hasMoreHistory = false
  private oldestEventSeq: number | undefined
  private followAbort: AbortController | undefined
  private readyPromise: Promise<void> | undefined
  private pendingStreamItems = new Map<string, { turnId: string, item: TimelineItem }>()
  private streamFlushTimer: ReturnType<typeof setTimeout> | undefined
  private streamCooldownUntil = 0
  private closed = false
  private paging: Promise<void> = Promise.resolve()

  constructor(
    readonly rootSessionId: string,
    readonly directParentSessionId: string,
    readonly childSessionId: string,
    readonly mode: LocalSubagentMode,
    private readonly host: DshHost,
    private readonly engine: AapSessionEngine,
    private readonly log: Log,
    private readonly callbacks: SubagentTrackCallbacks,
  ) {
    this.projector = new DshTimelineProjector(childSessionId, {
      presentCall: (name, args) => this.host.presentCall(this.host.live(this.childSessionId), name, args),
      presentResult: (name, args, result) => this.host.presentResult(this.host.live(this.childSessionId), name, args, result),
      resolveAttachmentPath: (kind, att) => this.host.resolveAttachmentPath(kind, att),
      includeAgentMessages: true,
    })
  }

  private address() {
    return {
      kind: 'subagent' as const,
      parentSessionId: this.directParentSessionId as SessionId,
      childSessionId: this.childSessionId as SessionId,
      mode: this.mode,
    }
  }

  /** Lazily open DSH's subagent follow stream and hydrate initial tail turns into the engine slot. */
  ensureReady(minTurns = INITIAL_TURNS_MIN): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    const task = this.attach(Math.max(minTurns, INITIAL_TURNS_MIN))
    this.readyPromise = task
    task.catch(() => {
      if (this.readyPromise === task) this.readyPromise = undefined
    })
    return task
  }

  activeTurnId(): string | undefined {
    const active = this.projector.getActiveTurnNumber()
    if (active !== undefined) return turnIdOf(active)
    const last = this.projector.getLastTurnNumber()
    return last > 0 ? turnIdOf(last) : undefined
  }

  /** Optimistically project a direct user message sent to a continuable subagent slot. */
  recordOptimisticUserMessage(
    clientMsgId: string,
    parts: ContentPart[],
    command: CommandInvocation | undefined,
    isSteer: boolean,
  ): { turnId: string, itemId: string } {
    const found = this.projector.findUserItemByClientMsgId(clientMsgId)
    if (found) return found
    const turnNum = isSteer
      ? (this.projector.getActiveTurnNumber() ?? Math.max(this.projector.getLastTurnNumber(), 1))
      : this.projector.getLastTurnNumber() + 1
    const res = this.projector.registerOptimisticUserItem(
      turnNum,
      clientMsgId,
      parts,
      command,
      new Date().toISOString(),
      isSteer,
    )
    for (const turn of res.mutation.turnsUpserted) {
      this.engine.upsertTurn(this.rootSessionId, turn, { slotId: this.childSessionId })
    }
    for (const entry of res.mutation.itemsUpserted) {
      this.engine.upsertItem(this.rootSessionId, entry.turnId, entry.item, { slotId: this.childSessionId })
    }
    return { turnId: res.turnId, itemId: res.itemId }
  }

  /** Lazily paginate backwards through the subagent's durable log. */
  async ensureHistoryBefore(beforeTurnSeq: number | undefined, maxTurns: number): Promise<void> {
    await this.ensureReady()
    const task = this.paging.then(async () => {
      while (this.hasMoreHistory && this.oldestEventSeq !== undefined && this.oldestEventSeq > 0) {
        const turns = this.engine.getTurns(this.rootSessionId, this.childSessionId)
        const matching = beforeTurnSeq === undefined
          ? turns.length
          : turns.filter(t => t.seq < beforeTurnSeq).length
        if (matching >= maxTurns) break

        const need = Math.max(maxTurns - matching, 1)
        const signal = this.followAbort?.signal ?? new AbortController().signal
        const page = await this.host.controller.events({
          address: this.address(),
          beforeSeq: this.oldestEventSeq,
          maxMessages: Math.max(need * 16, 64),
          turnWindow: { minMessages: Math.max(need * 2, 8), minTurns: need + 1 },
        }, signal)
        const prevOldest = this.oldestEventSeq
        const nextOldest = oldestSeqOf(page.records)
        if (page.records.length === 0 || nextOldest === undefined || nextOldest >= prevOldest) {
          this.hasMoreHistory = false
          break
        }
        const aligned = await completeLeadingTurnWindow({
          initialRecords: page.records,
          hasMore: page.hasMore,
          oldestSeq: nextOldest,
          signal,
          fetchPage: (beforeSeq, maxMessages) => this.host.controller.events({
            address: this.address(),
            beforeSeq,
            maxMessages,
            turnWindow: { minMessages: 1, minTurns: 1 },
          }, signal),
        })
        this.hasMoreHistory = aligned.hasMore
        this.oldestEventSeq = aligned.oldestSeq

        const touched = new Set<number>()
        for (let i = aligned.chunks.length - 1; i >= 0; i--) {
          for (const turnNum of this.projector.applyRecords(aligned.chunks[i]!)) {
            touched.add(turnNum)
          }
        }
        for (const turn of this.projector.getTurnsByNumbers(touched)) {
          this.engine.upsertTurn(this.rootSessionId, turn, { slotId: this.childSessionId, silent: true })
        }
        if (!this.hasMoreHistory) break
      }
    })
    this.paging = task.catch(() => undefined)
    await task
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer)
      this.streamFlushTimer = undefined
    }
    this.pendingStreamItems.clear()
    this.streamCooldownUntil = 0
    this.followAbort?.abort()
    this.followAbort = undefined
  }

  private async attach(minTurns: number): Promise<void> {
    if (this.closed) throw new AapError('cancelled', 'Subagent track closed')
    const abort = new AbortController()
    this.followAbort = abort
    const frames = this.host.controller.follow({
      address: this.address(),
      activate: false,
      assistantStream: true,
      maxMessages: Math.max(minTurns * 16, 120),
      turnWindow: { minMessages: Math.max(minTurns * 2, 20), minTurns: minTurns + 1 },
    }, abort.signal)

    const iterator = frames[Symbol.asyncIterator]()
    let first: IteratorResult<SessionFollowFrame>
    try {
      first = await iterator.next()
    } catch (error) {
      abort.abort()
      const code = record(error).code
      if (code === 'subagent/not-found' || code === 'session/not-found' || code === 'gateway/not-found') {
        throw new AapError('not_found', `Subagent slot '${this.childSessionId}' not found`)
      }
      throw new AapError('internal', `Failed to open DSH subagent slot '${this.childSessionId}': ${String(record(error).message ?? error)}`)
    }

    if (first.done || first.value.type !== 'snapshot') {
      abort.abort()
      throw new AapError('not_found', `Subagent slot '${this.childSessionId}' did not return a snapshot`)
    }

    const snapshot = first.value
    const aligned = await completeLeadingTurnWindow({
      initialRecords: snapshot.records,
      hasMore: snapshot.hasMore,
      oldestSeq: oldestSeqOf(snapshot.records),
      signal: abort.signal,
      fetchPage: (beforeSeq, maxMessages) => this.host.controller.events({
        address: this.address(),
        beforeSeq,
        maxMessages,
        turnWindow: { minMessages: 1, minTurns: 1 },
      }, abort.signal),
    })
    this.hasMoreHistory = aligned.hasMore
    this.oldestEventSeq = aligned.oldestSeq
    for (let i = aligned.chunks.length - 1; i >= 0; i--) {
      this.projector.applyRecords(aligned.chunks[i]!)
    }
    if (snapshot.assistantStream?.activeAttempt) {
      this.projector.applyActiveAttemptSnapshot(snapshot.assistantStream.activeAttempt)
    }

    const projectedTurns = this.projector.getTurnsSorted()
    for (const turn of projectedTurns) {
      this.engine.upsertTurn(this.rootSessionId, turn, { slotId: this.childSessionId, silent: true })
    }

    const nestedCatalog = parseSubagentCatalogProjection(record(snapshot.projections.values).subagentCatalog)
    if (nestedCatalog.length > 0) {
      this.callbacks.onSubagentsDiscovered?.(this.childSessionId, nestedCatalog)
    }

    const liveAgent = this.host.live(this.childSessionId)
    const lastTurn = projectedTurns.at(-1)
    if (liveAgent?.status === 'running' || lastTurn?.status === 'running') {
      this.callbacks.onStatusChanged(this.childSessionId, 'running')
    } else if (lastTurn?.status === 'completed') {
      this.callbacks.onStatusChanged(this.childSessionId, 'completed')
    } else if (lastTurn?.status === 'interrupted') {
      this.callbacks.onStatusChanged(this.childSessionId, 'cancelled')
    } else if (lastTurn?.status === 'error') {
      this.callbacks.onStatusChanged(this.childSessionId, 'failed')
    }

    void this.runLoop(iterator, abort)
  }

  private async runLoop(iterator: AsyncIterator<SessionFollowFrame>, abort: AbortController): Promise<void> {
    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done || abort.signal.aborted) break
        this.handleLiveFrame(next.value)
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        this.log.debug(`agent-bridge/aap: subagent follow stream ended for ${this.childSessionId}`, error)
      }
    } finally {
      this.flushStreamItems()
      if (!this.closed && !abort.signal.aborted) {
        this.readyPromise = undefined
      }
    }
  }

  private handleLiveFrame(frame: SessionFollowFrame): void {
    if (frame.type === 'assistant-stream') {
      const mutation = this.projector.applyAssistantStream(frame.frame, { deferItems: true })
      for (const turn of mutation.turnsUpserted) {
        this.engine.upsertTurn(this.rootSessionId, turn, { slotId: this.childSessionId })
      }
      for (const entry of mutation.itemsUpserted) {
        this.pendingStreamItems.set(`${entry.turnId}:${entry.item.id}`, entry)
      }
      if (frame.frame.type === 'end') {
        this.flushStreamItems()
      } else if (this.projector.hasPendingStreamItems() || this.pendingStreamItems.size > 0) {
        this.scheduleStreamFlush()
      }
      return
    }
    if (frame.type !== 'event') return
    this.flushStreamItems()
    this.handleLiveEvent(frame.event)
  }

  private handleLiveEvent(event: SessionWireEvent): void {
    const mutation = this.projector.applyEvent(event, true)
    for (const turn of mutation.turnsUpserted) {
      this.engine.upsertTurn(this.rootSessionId, turn, { slotId: this.childSessionId })
    }
    for (const entry of mutation.itemsUpserted) {
      this.engine.upsertItem(this.rootSessionId, entry.turnId, entry.item, { slotId: this.childSessionId })
    }
    if (mutation.subagentCatalogAdded !== undefined) {
      this.callbacks.onSubagentsDiscovered?.(this.childSessionId, [mutation.subagentCatalogAdded])
    }
    if (event.type === 'turn/start') {
      this.callbacks.onStatusChanged(this.childSessionId, 'running')
    } else if (event.type === 'turn/end') {
      const lastTurn = this.projector.getTurnsSorted().at(-1)
      const nextStatus: SlotSummary['status'] = this.host.live(this.childSessionId)?.status === 'running'
        ? 'running'
        : lastTurn?.status === 'interrupted'
          ? 'cancelled'
          : lastTurn?.status === 'error'
            ? 'failed'
            : 'completed'
      this.callbacks.onStatusChanged(this.childSessionId, nextStatus)
    }
  }

  private scheduleStreamFlush(): void {
    const now = performance.now()
    if (!this.streamFlushTimer && now >= this.streamCooldownUntil) {
      this.flushStreamItems(true)
      return
    }
    if (this.streamFlushTimer) return
    this.armStreamFlushTimer(Math.max(1, Math.ceil(this.streamCooldownUntil - now)))
  }

  private armStreamFlushTimer(delayMs: number): void {
    this.streamFlushTimer = setTimeout(() => {
      this.streamFlushTimer = undefined
      const remaining = this.streamCooldownUntil - performance.now()
      if (remaining > 1) {
        this.armStreamFlushTimer(Math.ceil(remaining))
        return
      }
      this.flushStreamItems(true)
    }, delayMs)
    this.streamFlushTimer.unref?.()
  }

  private flushStreamItems(openCooldown = false): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer)
      this.streamFlushTimer = undefined
    }
    for (const entry of this.projector.flushPendingStreamItems()) {
      this.pendingStreamItems.set(`${entry.turnId}:${entry.item.id}`, entry)
    }
    if (this.pendingStreamItems.size === 0) {
      if (!openCooldown) this.streamCooldownUntil = 0
      return
    }
    const batch = [...this.pendingStreamItems.values()]
    this.pendingStreamItems.clear()
    this.streamCooldownUntil = openCooldown
      ? performance.now() + adaptiveStreamFlushMs(estimateTimelineBatchChars(batch), {
        optimized: this.callbacks.isStreamOptimizationEnabled?.() ?? true,
        unoptimizedIntervalMs: UNOPTIMIZED_STREAM_FLUSH_MS,
      })
      : 0
    for (const { turnId, item } of batch) {
      if (this.engine.hasSession(this.rootSessionId)) {
        this.engine.upsertItem(this.rootSessionId, turnId, item, { slotId: this.childSessionId })
      }
    }
  }
}
