/**
 * Manages one attached DSH session's live follow stream, lazy backwards pagination,
 * stream throttling, queue mirror and synchronization into AapSessionEngine.
 */

import { performance } from 'node:perf_hooks'
import {
  AapError, type AapSessionEngine, type CommandInvocation, type ContentPart, type Session, type TimelineItem,
} from '@anywhere-labs/aap'
import type { SessionFollowFrame, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DshHost } from '../host/dsh-host.js'
import type { Log } from '../host/log.js'
import { record, type Fields } from '../host/types.js'
import { completeLeadingTurnWindow, oldestSeqOf } from './history-window.js'
import { adaptiveStreamFlushMs, estimateTimelineBatchChars, UNOPTIMIZED_STREAM_FLUSH_MS } from './stream-throttle.js'
import {
  DshTimelineProjector, dshInboxToQueued, dshTodosToChecklist, isoInstant, mergeUsageSummary,
  parseContextPressureProjection, parseSubagentCatalogProjection, turnIdOf,
  type HistoricalBackgroundJob, type PlanDocumentUpdate, type SubagentCatalogItem, type SubagentToolLink,
  type TimelineMutation,
} from './timeline.js'

const INITIAL_TURNS_MIN = 50

type InboxMirror = Record<'next-turn' | 'next-step', Fields[]>

function parseInbox(value: unknown): InboxMirror {
  const obj = record(value)
  return {
    'next-turn': Array.isArray(obj['next-turn']) ? obj['next-turn'].map(record) : [],
    'next-step': Array.isArray(obj['next-step']) ? obj['next-step'].map(record) : [],
  }
}

export interface SessionTrackCallbacks {
  refreshSessionMeta(sessionId: string): Promise<void>
  isStreamOptimizationEnabled?(): boolean
  onTodosUpdated?(sessionId: string, entries: ReturnType<typeof dshTodosToChecklist>): void
  onPlanUpdated?(sessionId: string, plan: PlanDocumentUpdate): void
  onSubagentsDiscovered?(sessionId: string, entries: readonly SubagentCatalogItem[]): void
  onSubagentToolLinked?(sessionId: string, link: SubagentToolLink): void
  onHistoricalJobsDiscovered?(sessionId: string, jobs: readonly HistoricalBackgroundJob[]): void
  onSessionDeleted?(sessionId: string): void
}

export class DshSessionTrack {
  readonly projector: DshTimelineProjector
  readonly epoch: string
  hasMoreHistory = false
  private oldestEventSeq: number | undefined
  private followAbort: AbortController | undefined
  private readyPromise: Promise<void> | undefined
  private inbox: InboxMirror = { 'next-turn': [], 'next-step': [] }
  private pendingStreamItems = new Map<string, { turnId: string, item: TimelineItem }>()
  private streamFlushTimer: ReturnType<typeof setTimeout> | undefined
  private streamCooldownUntil = 0
  private closed = false
  private paging: Promise<void> = Promise.resolve()

  constructor(
    readonly sessionId: string,
    private readonly host: DshHost,
    private readonly engine: AapSessionEngine,
    private readonly log: Log,
    private readonly callbacks: SessionTrackCallbacks,
    initialEpoch = 'epoch_1',
  ) {
    this.epoch = initialEpoch
    this.projector = new DshTimelineProjector(sessionId, {
      presentCall: (name, args) => this.host.presentCall(this.host.live(this.sessionId), name, args),
      presentResult: (name, args, result) => this.host.presentResult(this.host.live(this.sessionId), name, args, result),
      resolveAttachmentPath: (kind, att) => this.host.resolveAttachmentPath(kind, att),
    })
  }

  /** Ensure the follow stream is open and the initial tail snapshot is hydrated in the engine. */
  ensureReady(minTurns = INITIAL_TURNS_MIN): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    const task = this.attach(Math.max(minTurns, INITIAL_TURNS_MIN))
    this.readyPromise = task
    task.catch(() => {
      if (this.readyPromise === task) this.readyPromise = undefined
    })
    return task
  }

  getTurnEndSeq(turnId: string): number | undefined {
    return this.projector.getTurnEndSeq(turnId)
  }

  hasTurn(turnId: string): boolean {
    return this.projector.hasTurn(turnId)
  }

  activeTurnId(): string | undefined {
    const active = this.projector.getActiveTurnNumber()
    if (active !== undefined) return turnIdOf(active)
    const last = this.projector.getLastTurnNumber()
    return last > 0 ? turnIdOf(last) : undefined
  }

  /** Project a user message entering execution immediately so SendResult and UserItem share one identity. */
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
      this.engine.upsertTurn(this.sessionId, turn)
    }
    for (const entry of res.mutation.itemsUpserted) {
      this.engine.upsertItem(this.sessionId, entry.turnId, entry.item)
    }
    return { turnId: res.turnId, itemId: res.itemId }
  }

  /** Lazily paginate backwards through DSH's durable log until we have enough older turns or history ends. */
  async ensureHistoryBefore(beforeTurnSeq: number | undefined, maxTurns: number): Promise<void> {
    await this.ensureReady()
    const task = this.paging.then(async () => {
      while (this.hasMoreHistory && this.oldestEventSeq !== undefined && this.oldestEventSeq > 0) {
        const turns = this.engine.getTurns(this.sessionId)
        const matching = beforeTurnSeq === undefined
          ? turns.length
          : turns.filter(t => t.seq < beforeTurnSeq).length
        if (matching >= maxTurns) break

        const need = Math.max(maxTurns - matching, 1)
        const signal = this.followAbort?.signal ?? new AbortController().signal
        const page = await this.host.controller.events({
          address: { kind: 'session', sessionId: this.sessionId as SessionId },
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
            address: { kind: 'session', sessionId: this.sessionId as SessionId },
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
          this.engine.upsertTurn(this.sessionId, turn, { silent: true, preserveUpdatedAt: true })
        }
        if (!this.hasMoreHistory) break
      }
    })
    this.paging = task.catch(() => undefined)
    await task
  }

  /** Apply an optimistic/immediate session status transition when local state changes. */
  syncTurnCount(): void {
    if (!this.engine.hasSession(this.sessionId)) return
    const count = this.projector.getTurnCount()
    const usageTotals = this.projector.getUsageTotals()
    this.engine.updateSession(this.sessionId, current => ({
      ...current,
      turn_count: count,
      ...(usageTotals ? { usage: { ...current.usage, ...usageTotals } } : {}),
    }))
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
    if (this.closed) throw new AapError('cancelled', 'Session track closed')
    const abort = new AbortController()
    this.followAbort = abort
    const frames = this.host.controller.follow({
      address: { kind: 'session', sessionId: this.sessionId as SessionId },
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
      if (code === 'session/not-found' || code === 'gateway/not-found') {
        throw new AapError('not_found', `Session '${this.sessionId}' not found`)
      }
      throw new AapError('internal', `Failed to open DSH session '${this.sessionId}': ${String(record(error).message ?? error)}`)
    }

    if (first.done || first.value.type !== 'snapshot') {
      abort.abort()
      throw new AapError('not_found', `Session '${this.sessionId}' did not return a snapshot`)
    }

    const snapshot = first.value
    if (snapshot.header.origin === 'subagent') {
      abort.abort()
      throw new AapError('invalid_argument', 'Subagent sessions must be accessed via parent session slots')
    }

    const aligned = await completeLeadingTurnWindow({
      initialRecords: snapshot.records,
      hasMore: snapshot.hasMore,
      oldestSeq: oldestSeqOf(snapshot.records),
      signal: abort.signal,
      fetchPage: (beforeSeq, maxMessages) => this.host.controller.events({
        address: { kind: 'session', sessionId: this.sessionId as SessionId },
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

    const preservedUpdatedAt = this.engine.getSession(this.sessionId).updated_at
    const projectedTurns = this.projector.getTurnsSorted()
    for (const turn of projectedTurns) {
      this.engine.upsertTurn(this.sessionId, turn, { silent: true, preserveUpdatedAt: true })
    }

    this.inbox = parseInbox(record(snapshot.projections.values).inbox)
    this.engine.setQueued(
      this.sessionId,
      dshInboxToQueued(this.sessionId, this.inbox, (kind, att) => this.host.resolveAttachmentPath(kind, att)),
    )

    const todos = dshTodosToChecklist(snapshot.projections.values.todos)
    if (todos.length > 0) this.callbacks.onTodosUpdated?.(this.sessionId, todos)

    const latestPlan = this.projector.getLatestPlan()
    if (latestPlan) this.callbacks.onPlanUpdated?.(this.sessionId, latestPlan)

    const catalogSubagents = parseSubagentCatalogProjection(record(snapshot.projections.values).subagentCatalog)
    if (catalogSubagents.length > 0) this.callbacks.onSubagentsDiscovered?.(this.sessionId, catalogSubagents)

    const historicalJobs = this.projector.getHistoricalBackgroundJobs()
    if (historicalJobs.length > 0) this.callbacks.onHistoricalJobsDiscovered?.(this.sessionId, historicalJobs)

    const title = typeof snapshot.projections.values.title === 'string' && snapshot.projections.values.title
      ? snapshot.projections.values.title
      : undefined
    const liveAgent = this.host.live(this.sessionId)
    const lastTurn = projectedTurns.at(-1)
    const status: Session['status'] = liveAgent?.status === 'running' || lastTurn?.status === 'running'
      ? 'running'
      : lastTurn?.status === 'error'
        ? 'error'
        : 'idle'

    const createdAt = isoInstant(snapshot.header.createdAt)
    const projPressure = parseContextPressureProjection(record(snapshot.projections.values).contextPressure)
    const liveUsage = this.host.usage?.(this.sessionId, undefined)
    const fallbackUsage = this.projector.getContextUsage()
    const usageTotals = this.projector.getUsageTotals()
    const mergedUsage = mergeUsageSummary(this.engine.getSession(this.sessionId).usage, {
      totals: usageTotals,
      used: projPressure?.used ?? liveUsage?.used ?? fallbackUsage.used,
      size: liveUsage?.size ?? projPressure?.size ?? fallbackUsage.size,
    })
    this.engine.updateSession(this.sessionId, current => ({
      ...current,
      ...(title ? { title } : {}),
      ...(snapshot.header.cwd ? { cwd: snapshot.header.cwd } : {}),
      created_at: createdAt,
      turn_count: projectedTurns.length,
      ...(mergedUsage ? { usage: mergedUsage } : {}),
    }))
    this.engine.setSessionStatus(this.sessionId, status, preservedUpdatedAt)
    this.engine.setLoadState(this.sessionId, { state: 'ready' })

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
        this.log.debug(`agent-bridge/aap: follow stream ended for session ${this.sessionId}`, error)
      }
    } finally {
      this.flushStreamItems()
      if (!this.closed && !abort.signal.aborted) {
        // Session archived or stopped by DSH
        const archived = this.host.workspaces.archivedSessionIds.includes(this.sessionId as SessionId)
        if (archived) {
          this.callbacks.onSessionDeleted?.(this.sessionId)
        } else {
          this.readyPromise = undefined
        }
      }
    }
  }

  private handleLiveFrame(frame: SessionFollowFrame): void {
    if (frame.type === 'assistant-stream') {
      const mutation = this.projector.applyAssistantStream(frame.frame, { deferItems: true })
      for (const turn of mutation.turnsUpserted) {
        this.engine.upsertTurn(this.sessionId, turn)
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
    this.applyMutation(event, mutation)
  }

  private applyMutation(event: SessionWireEvent, mutation: TimelineMutation): void {
    for (const turn of mutation.turnsUpserted) {
      this.engine.upsertTurn(this.sessionId, turn)
    }
    for (const entry of mutation.itemsUpserted) {
      this.engine.upsertItem(this.sessionId, entry.turnId, entry.item)
    }

    if (event.type === 'turn/start') {
      this.engine.setSessionStatus(this.sessionId, 'running', isoInstant(event.time))
      void this.callbacks.refreshSessionMeta(this.sessionId)
    } else if (event.type === 'turn/end') {
      const liveRunning = this.host.live(this.sessionId)?.status === 'running'
      const lastTurn = this.projector.getTurnsSorted().at(-1)
      const nextStatus: 'idle' | 'running' | 'error' = liveRunning
        ? 'running'
        : lastTurn?.status === 'error'
          ? 'error'
          : 'idle'
      this.engine.setSessionStatus(this.sessionId, nextStatus, isoInstant(event.time))
      this.syncTurnCount()
      void this.callbacks.refreshSessionMeta(this.sessionId)
    }

    if (mutation.titleChanged) {
      const title = mutation.titleChanged
      this.engine.updateSession(this.sessionId, current => ({
        ...current,
        title,
        updated_at: isoInstant(event.time),
      }))
    }

    if (mutation.todosChanged !== undefined) {
      this.callbacks.onTodosUpdated?.(this.sessionId, mutation.todosChanged)
    }

    if (mutation.planChanged !== undefined) {
      this.callbacks.onPlanUpdated?.(this.sessionId, mutation.planChanged)
    }

    if (mutation.subagentCatalogAdded !== undefined) {
      this.callbacks.onSubagentsDiscovered?.(this.sessionId, [mutation.subagentCatalogAdded])
    }

    if (mutation.subagentToolLinked !== undefined) {
      this.callbacks.onSubagentToolLinked?.(this.sessionId, mutation.subagentToolLinked)
    }

    if (mutation.historicalJobExposed !== undefined) {
      this.callbacks.onHistoricalJobsDiscovered?.(this.sessionId, [mutation.historicalJobExposed])
    }

    if (mutation.inboxChanged) {
      this.applyInboxSplice(record(event.data))
    }

    if (mutation.usageDelta || mutation.compactionEnded || mutation.contextChanged) {
      const liveUsage = this.host.usage?.(this.sessionId, mutation.usageDelta ? record(event.data).usage : undefined)
      const fallbackUsage = this.projector.getContextUsage()
      this.engine.updateSession(this.sessionId, current => {
        const usage = mergeUsageSummary(current.usage, {
          totals: mutation.usageDelta,
          used: liveUsage?.used ?? fallbackUsage.used,
          size: liveUsage?.size ?? fallbackUsage.size,
        })
        return usage ? { ...current, usage } : current
      })
    }

    if (mutation.configChanged) {
      void this.callbacks.refreshSessionMeta(this.sessionId)
    }
  }

  private applyInboxSplice(data: Fields): void {
    const target = data.target === 'next-step' ? 'next-step' : 'next-turn'
    const inserted = Array.isArray(data.inserted) ? data.inserted.map(record) : []
    const start = typeof data.start === 'number' ? data.start : 0
    const count = typeof data.removedCount === 'number' ? data.removedCount : 0
    this.inbox[target].splice(start, count, ...inserted)
    this.engine.setQueued(
      this.sessionId,
      dshInboxToQueued(this.sessionId, this.inbox, (kind, att) => this.host.resolveAttachmentPath(kind, att)),
    )
  }

  private scheduleStreamFlush(): void {
    const now = performance.now()
    if (!this.streamFlushTimer && now >= this.streamCooldownUntil) {
      // Leading edge: deliver the first token of a new burst immediately (0ms TTFT)
      // and open an adaptive coalescing window (200ms/5Hz -> 2000ms/0.5Hz at 3k chars when enabled).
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
      if (this.engine.hasSession(this.sessionId)) {
        this.engine.upsertItem(this.sessionId, turnId, item)
      }
    }
  }
}
