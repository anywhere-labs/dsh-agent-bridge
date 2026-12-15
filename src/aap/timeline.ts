/**
 * Pure projection from DSH session wire events and assistant stream frames
 * into AAP v0.1 Turns, TimelineItems, QueuedMessages and UsageSummary.
 */

import type {
  ChecklistEntry, CommandInvocation, ContentPart, DomainError, QueuedMessage, TimelineItem, ToolItem, ToolKind, Turn,
  UsageSummary,
} from '@anywhere-labs/aap'
import type { SessionAssistantStreamFrame, SessionHistoryRecord, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import {
  blockText, dshBlocksToAapParts as convertDshBlocksToAapParts, dshToolDiffsToAap, dshToolLocationsToAap,
  expandStreamRecords, formatSearchResultView, mapDshToolKindToAap, parseArguments, planEntries,
} from '../host/dsh-codecs.js'
import { record, type Fields } from '../host/types.js'
import { clipText } from '../shared/aap-codecs.js'

const clip = clipText

export type ResolveAttachmentPath = (kind: 'image' | 'file', attachment: Fields) => string | undefined

export function userItemIdOf(clientMsgId: string): string {
  return `user:cmsg:${clientMsgId}`
}

export function isoInstant(ms: unknown, fallback = new Date().toISOString()): string {
  if (typeof ms === 'number' && Number.isFinite(ms)) return new Date(ms).toISOString()
  if (typeof ms === 'string' && ms && !Number.isNaN(Date.parse(ms))) return new Date(ms).toISOString()
  return fallback
}

export function turnIdOf(turnNumber: number): string {
  return `turn:${turnNumber}`
}

/** Parses DSH `contextPressure` projection `{ pressureTokens?, projectedTokens?, contextWindow? }`. */
export function parseContextPressureProjection(raw: unknown): { used?: number, size?: number } | undefined {
  const obj = record(raw)
  const rawUsed = typeof obj.projectedTokens === 'number' && Number.isFinite(obj.projectedTokens) && obj.projectedTokens >= 0
    ? obj.projectedTokens
    : typeof obj.pressureTokens === 'number' && Number.isFinite(obj.pressureTokens) && obj.pressureTokens >= 0
      ? obj.pressureTokens
      : undefined
  const rawSize = typeof obj.contextWindow === 'number' && Number.isFinite(obj.contextWindow) && obj.contextWindow > 0
    ? obj.contextWindow
    : undefined
  if (rawUsed === undefined && rawSize === undefined) return undefined
  return {
    ...(rawUsed !== undefined ? { used: Math.round(rawUsed) } : {}),
    ...(rawSize !== undefined ? { size: Math.round(rawSize) } : {}),
  }
}

/** Computes prompt-side token count from a provider step usage payload (`input + cacheRead + cacheWrite`). */
export function promptTokensFromUsage(raw: unknown): number | undefined {
  const value = record(raw)
  const input = typeof value.inputTokens === 'number' && Number.isFinite(value.inputTokens) ? value.inputTokens : undefined
  const cacheRead = typeof value.cacheReadTokens === 'number' && Number.isFinite(value.cacheReadTokens) ? value.cacheReadTokens : 0
  const cacheWrite = typeof value.cacheWriteTokens === 'number' && Number.isFinite(value.cacheWriteTokens) ? value.cacheWriteTokens : 0
  if (input === undefined && cacheRead === 0 && cacheWrite === 0) return undefined
  return Math.max(0, Math.round((input ?? 0) + cacheRead + cacheWrite))
}

/** Merges turn usage totals and context occupancy into an AAP `UsageSummary`. */
export function mergeUsageSummary(
  current: UsageSummary | undefined,
  patch: { totals?: Pick<UsageSummary, 'input_tokens' | 'output_tokens'> | undefined, used?: number | undefined, size?: number | undefined },
): UsageSummary | undefined {
  const next: UsageSummary = {
    ...(current ?? {}),
    ...(patch.totals ?? {}),
    ...(typeof patch.used === 'number' && Number.isFinite(patch.used) && patch.used >= 0
      ? { context_used_tokens: Math.round(patch.used) }
      : {}),
    ...(typeof patch.size === 'number' && Number.isFinite(patch.size) && patch.size > 0
      ? { context_limit_tokens: Math.round(patch.size) }
      : {}),
  }
  return Object.keys(next).length > 0 ? next : undefined
}

export function parseTurnId(turnId: string): number | undefined {
  const match = /^turn:(\d+)$/u.exec(turnId)
  if (!match) return undefined
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined
}

export interface TimelineProjectorHooks {
  presentCall?: (name: string, args: unknown) => ToolCallView | undefined
  presentResult?: (name: string, args: unknown, result: { content: unknown, isError: boolean, meta?: unknown }) => ToolResultView | undefined
  /** Resolve a DSH attachment block into a host filesystem path (never inline base64). */
  resolveAttachmentPath?: ResolveAttachmentPath
  /** Include parent-authored `agent-message` inputs (used when projecting subagent timelines). */
  includeAgentMessages?: boolean
}

function replaced(event: SessionWireEvent): boolean {
  return record(event.surfaceOp).op === 'replace'
}

export function mapToolKind(name: string, view: ToolCallView | undefined): ToolKind {
  return mapDshToolKindToAap(name, view)
}

const toolLocations = dshToolLocationsToAap
const toolDiffs = dshToolDiffsToAap

function formatToolResultView(view: ToolResultView | undefined): string | undefined {
  if (!view) return undefined
  switch (view.card) {
    case 'terminal':
      return typeof view.output === 'string' && view.output ? view.output : undefined
    case 'search':
      return formatSearchResultView(view) || undefined
    case 'generic':
    case 'read':
      if (Array.isArray(view.content)) {
        const text = blockText(view.content)
        if (text) return text
      }
      return undefined
    default:
      return undefined
  }
}

function dshDomainError(reason: unknown): DomainError | undefined {
  const value = record(reason)
  const kind = typeof value.kind === 'string' ? value.kind : undefined
  if (!kind || kind === 'completed' || kind === 'max-tokens' || kind === 'aborted') return undefined
  const message = typeof value.message === 'string' && value.message ? value.message : `Turn ended with ${kind}`
  const lower = `${kind} ${message}`.toLowerCase()
  let code = 'provider_error'
  let retryable = false
  if (lower.includes('rate') || lower.includes('429')) { code = 'rate_limited'; retryable = true }
  else if (lower.includes('quota') || lower.includes('insufficient')) { code = 'quota_exceeded'; retryable = false }
  else if (lower.includes('context') || lower.includes('too long')) { code = 'context_overflow'; retryable = false }
  else if (lower.includes('auth') || lower.includes('401') || lower.includes('credential')) { code = 'auth_required'; retryable = false }
  else if (lower.includes('model')) { code = 'model_unavailable'; retryable = false }
  return { code, message, retryable }
}

export function dshBlocksToAapParts(
  sessionId: string,
  blocks: readonly unknown[],
  resolveAttachmentPath?: ResolveAttachmentPath,
): ContentPart[] {
  return convertDshBlocksToAapParts(blocks, {
    resolveAttachmentPath,
    coalesceText: true,
    fallbackAttachmentPath: (_kind, attachment) => {
      const id = typeof attachment.attachmentId === 'string' && attachment.attachmentId
        ? attachment.attachmentId
        : typeof attachment.id === 'string' && attachment.id
          ? attachment.id
          : 'unknown'
      return `dsh://attachments/${sessionId}/${id}`
    },
  })
}

export function dshInboxToQueued(
  sessionId: string,
  inbox: unknown,
  resolveAttachmentPath?: ResolveAttachmentPath,
): QueuedMessage[] {
  const value = record(inbox)
  const list = Array.isArray(value['next-turn']) ? value['next-turn'] : []
  const queued: QueuedMessage[] = []
  for (const raw of list) {
    const entry = record(raw)
    const id = typeof entry.id === 'string' && entry.id ? entry.id : undefined
    if (!id) continue
    const source = record(entry.source)
    if (source.kind !== 'user') continue
    const clientMsgId = typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : undefined
    const blocks = Array.isArray(entry.content) ? entry.content : []
    queued.push({
      id,
      ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
      parts: dshBlocksToAapParts(sessionId, blocks, resolveAttachmentPath),
      created_at: isoInstant(entry.time ?? entry.createdAt),
    })
  }
  return queued
}

export function dshTodosToChecklist(todos: unknown): ChecklistEntry[] {
  return planEntries(todos).map((entry, index) => ({
    id: `todo:${index + 1}`,
    text: entry.content,
    status: entry.status === 'completed'
      ? 'completed'
      : entry.status === 'in_progress'
        ? 'in_progress'
        : 'pending',
  }))
}

interface ActiveAttemptState {
  attemptId: string
  turnNumber: number
  step: number
  blocks: Map<number, { kind: 'thought' | 'text' | 'other', text: string }>
  dirtyThoughts: Set<number>
  dirtyText: boolean
}

interface ToolCallMemo {
  turnNumber: number
  name: string
  args: unknown
  item: ToolItem
}

interface CompactionMemo {
  turnNum: number
  itemId: string
  trigger: 'manual' | 'auto'
  status: 'running' | 'completed' | 'failed'
  title: string
  detail?: string
  shadowedCount?: number
  shadowedTokens?: number
}

export type SubagentMode = 'one-shot' | 'continuable' | 'external' | 'unknown'

export interface SubagentCatalogItem {
  id: string
  mode: SubagentMode
  label?: string
  name?: string
  createdAt: string
}

export interface PlanDocumentUpdate {
  title: string
  content: string
  status: 'ready' | 'completed'
  turnId?: string
  itemId?: string
}

export function firstMarkdownHeading(markdown: string): string | undefined {
  for (const line of markdown.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/u.exec(line)
    if (match?.[1]) return match[1]
  }
  return undefined
}

function normalizeSubagentMode(raw: unknown): SubagentMode {
  if (raw === 'one-shot' || raw === 'continuable' || raw === 'external' || raw === 'unknown') return raw
  return 'unknown'
}

export function parseSubagentCatalogProjection(raw: unknown): SubagentCatalogItem[] {
  if (!Array.isArray(raw)) return []
  const items: SubagentCatalogItem[] = []
  for (const entry of raw) {
    const obj = record(entry)
    const id = typeof obj.id === 'string' && obj.id ? obj.id : undefined
    if (!id) continue
    items.push({
      id,
      mode: normalizeSubagentMode(obj.mode),
      ...(typeof obj.label === 'string' && obj.label ? { label: obj.label } : {}),
      ...(typeof obj.name === 'string' && obj.name ? { name: obj.name } : {}),
      createdAt: isoInstant(obj.createdAt),
    })
  }
  return items
}

export interface SubagentToolLink {
  readonly callId: string
  readonly turnId: string
  readonly itemId: string
  readonly seq: number
  childId?: string
  name?: string
  requestedName?: string
  label?: string
}

export interface HistoricalBackgroundJob {
  readonly jobId: string
  readonly kind: string
  readonly label: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly startedAt: number
  readonly finishedAt?: number
  readonly detail?: string
  readonly exitCode?: number
  readonly turnId?: string
  readonly itemId?: string
}

export interface TimelineMutation {
  turnsUpserted: Turn[]
  itemsUpserted: { turnId: string, item: TimelineItem }[]
  titleChanged?: string
  todosChanged?: ChecklistEntry[]
  planChanged?: PlanDocumentUpdate
  subagentCatalogAdded?: SubagentCatalogItem
  subagentToolLinked?: SubagentToolLink
  historicalJobExposed?: HistoricalBackgroundJob
  inboxChanged?: boolean
  configChanged?: boolean
  contextChanged?: boolean
  compactionEnded?: boolean
  usageDelta?: UsageSummary
}

const CONFIG_EVENT_RE = /^(?:model\/selection|permission\/preset|agent-preset\/selected|plan\/|team\/mode)/u

/**
 * Stateful incremental projector for one DSH session (or direct subagent) timeline.
 * Accepts historical pages (for backwards pagination) and live follow frames while
 * keeping `turn.id`, `turn.seq`, `item.id`, and `item.seq` stable within the epoch.
 */
export class DshTimelineProjector {
  private readonly turns = new Map<number, Turn>()
  private readonly turnSeqRange = new Map<number, { startSeq: number, endSeq?: number }>()
  private readonly itemsByTurn = new Map<number, Map<string, TimelineItem>>()
  private readonly nextItemSeq = new Map<number, number>()
  private readonly toolCalls = new Map<string, ToolCallMemo>()
  private readonly subagentToolLinks = new Map<string, SubagentToolLink>()
  private readonly jobRecords = new Map<string, {
    jobId: string
    kind: string
    label: string
    status: HistoricalBackgroundJob['status']
    startedAt: number
    finishedAt?: number
    detail?: string
    exitCode?: number
    toolCallId?: string
    turnId?: string
    itemId?: string
    exposed: boolean
  }>()
  private readonly compactions = new Map<string, CompactionMemo>()
  private readonly userItemsByClientMsgId = new Map<string, { turnNum: number, item: Extract<TimelineItem, { type: 'user' }> }>()
  private readonly pendingCommands = new Map<string, CommandInvocation>()
  private activeTurnNumber: number | undefined
  private activeAttempt: ActiveAttemptState | undefined
  private latestPlan: PlanDocumentUpdate | undefined
  private touchedTurns: Set<number> | undefined
  private lastEventSeq = 0
  private totalInputTokens = 0
  private totalOutputTokens = 0
  private lastContextWindow: number | undefined
  private lastPromptTokens: number | undefined

  constructor(
    readonly sessionId: string,
    private readonly hooks: TimelineProjectorHooks = {},
  ) {}

  getTurnCount(): number {
    return this.turns.size
  }

  getLatestPlan(): PlanDocumentUpdate | undefined {
    return this.latestPlan
  }

  getLastTurnNumber(): number {
    let max = 0
    for (const num of this.turns.keys()) {
      if (num > max) max = num
    }
    return max
  }

  getActiveTurnNumber(): number | undefined {
    return this.activeTurnNumber
  }

  findUserItemByClientMsgId(clientMsgId: string): { turnId: string, itemId: string } | undefined {
    const found = this.userItemsByClientMsgId.get(clientMsgId)
    if (!found) return undefined
    return { turnId: turnIdOf(found.turnNum), itemId: found.item.id }
  }

  /** Match a subagent slot to the parent timeline tool call that spawned it. */
  resolveSubagentToolLink(
    target: { id: string, name?: string | undefined, label?: string | undefined },
    claimedItemIds?: ReadonlySet<string>,
  ): { turnId: string, itemId: string } | undefined {
    const links = [...this.subagentToolLinks.values()].sort((a, b) => a.seq - b.seq)
    const available = (link: SubagentToolLink) => !claimedItemIds?.has(link.itemId)
    const byChild = links.find(link => link.childId === target.id)
    if (byChild) return { turnId: byChild.turnId, itemId: byChild.itemId }
    if (target.name) {
      const byName = links.find(link => link.name === target.name)
      if (byName) return { turnId: byName.turnId, itemId: byName.itemId }
      const byRequested = links.find(link => available(link) && link.requestedName === target.name)
      if (byRequested) return { turnId: byRequested.turnId, itemId: byRequested.itemId }
    }
    if (target.label) {
      const byLabel = links.find(link => available(link) && !link.name && !link.childId && link.label === target.label)
      if (byLabel) return { turnId: byLabel.turnId, itemId: byLabel.itemId }
    }
    return undefined
  }

  /** Resolve the spawning tool call for a DSH background job, when recorded in this timeline window. */
  findJobToolCall(jobId: string): { turnId: string, itemId: string } | undefined {
    const rec = this.jobRecords.get(jobId)
    if (rec?.turnId && rec.itemId) return { turnId: rec.turnId, itemId: rec.itemId }
    if (rec?.toolCallId) {
      const itemId = `tool:${rec.toolCallId}`
      for (const [turnNum, items] of this.itemsByTurn.entries()) {
        if (items.has(itemId)) return { turnId: turnIdOf(turnNum), itemId }
      }
    }
    return undefined
  }

  /** Historical background/promoted jobs discovered in durable session events. */
  getHistoricalBackgroundJobs(): HistoricalBackgroundJob[] {
    const out: HistoricalBackgroundJob[] = []
    for (const rec of this.jobRecords.values()) {
      if (!rec.exposed) continue
      const link = this.findJobToolCall(rec.jobId)
      out.push({
        jobId: rec.jobId,
        kind: rec.kind,
        label: rec.label,
        status: rec.status,
        startedAt: rec.startedAt,
        ...(rec.finishedAt !== undefined ? { finishedAt: rec.finishedAt } : {}),
        ...(rec.detail !== undefined ? { detail: rec.detail } : {}),
        ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
        ...(link ? { turnId: link.turnId, itemId: link.itemId } : {}),
      })
    }
    return out
  }

  /** Remember a command invocation for a queued message so it survives until DSH dequeues it. */
  rememberPendingCommand(clientMsgId: string, command: CommandInvocation): void {
    this.pendingCommands.set(clientMsgId, command)
  }

  private seqForItem(turnNum: number, itemId: string): number {
    const existing = this.itemsByTurn.get(turnNum)?.get(itemId)
    if (existing) return existing.seq
    const seq = this.nextItemSeq.get(turnNum) ?? 0
    this.nextItemSeq.set(turnNum, seq + 1)
    return seq
  }

  /**
   * Optimistically project a user message entering execution (Invariant #5).
   * Preserves deterministic `user:cmsg:${clientMsgId}` id and stable per-turn `seq` so DSH's
   * subsequent `user/message` echo merges into the exact same item without duplicating
   * or violating monotonic `item.seq`.
   */
  registerOptimisticUserItem(
    turnNum: number,
    clientMsgId: string,
    parts: ContentPart[],
    command: CommandInvocation | undefined,
    time: string,
    _isSteer: boolean,
  ): { turnId: string, itemId: string, mutation: TimelineMutation } {
    const existing = this.userItemsByClientMsgId.get(clientMsgId)
    if (existing) {
      return {
        turnId: turnIdOf(existing.turnNum),
        itemId: existing.item.id,
        mutation: this.emptyMutation(),
      }
    }
    const mutation = this.emptyMutation()
    this.activeTurnNumber = turnNum
    this.ensureTurn(turnNum, this.lastEventSeq + 1, time, mutation, true)
    const itemId = userItemIdOf(clientMsgId)
    const itemSeq = this.seqForItem(turnNum, itemId)
    const item: Extract<TimelineItem, { type: 'user' }> = {
      id: itemId,
      seq: itemSeq,
      type: 'user',
      client_msg_id: clientMsgId,
      ...(command ? { command } : {}),
      parts,
    }
    this.userItemsByClientMsgId.set(clientMsgId, { turnNum, item })
    this.putItem(turnNum, item, mutation, true)
    return { turnId: turnIdOf(turnNum), itemId: item.id, mutation }
  }

  getTurnsSorted(): Turn[] {
    return [...this.turns.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([turnNum, turn]) => this.materializeTurn(turnNum, turn))
  }

  /** Materialize only the turns matching `turnNums` in ascending turn order (for O(page) pagination upserts). */
  getTurnsByNumbers(turnNums: Iterable<number>): Turn[] {
    const nums = [...new Set(turnNums)].filter(num => this.turns.has(num)).sort((a, b) => a - b)
    return nums.map(turnNum => this.materializeTurn(turnNum, this.turns.get(turnNum)!))
  }

  getTurnEndSeq(turnId: string): number | undefined {
    const num = parseTurnId(turnId)
    if (num === undefined) return undefined
    return this.turnSeqRange.get(num)?.endSeq
  }

  hasTurn(turnId: string): boolean {
    const num = parseTurnId(turnId)
    return num !== undefined && this.turns.has(num)
  }

  getUsageTotals(): Pick<UsageSummary, 'input_tokens' | 'output_tokens'> | undefined {
    if (this.totalInputTokens === 0 && this.totalOutputTokens === 0) return undefined
    return { input_tokens: this.totalInputTokens, output_tokens: this.totalOutputTokens }
  }

  getContextUsage(): { used?: number, size?: number } {
    return {
      ...(this.lastPromptTokens !== undefined ? { used: this.lastPromptTokens } : {}),
      ...(this.lastContextWindow !== undefined ? { size: this.lastContextWindow } : {}),
    }
  }

  /** Apply a historical page (either initial snapshot records or an older `controller.events` slice). */
  applyRecords(records: readonly SessionHistoryRecord[]): Set<number> {
    const touched = new Set<number>()
    const prev = this.touchedTurns
    this.touchedTurns = touched
    try {
      for (const entry of records) {
        if (entry.type === 'event') this.applyEvent(entry.event, false)
      }
    } finally {
      this.touchedTurns = prev
    }
    return touched
  }

  /** Apply compact detached stream from `snapshot.assistantStream.activeAttempt`. */
  applyActiveAttemptSnapshot(active: {
    attemptId: string
    startedAfterSeq: number
    turn: number
    step: number
    stream: readonly unknown[]
  }): TimelineMutation {
    const mutation = this.emptyMutation()
    const chunks = expandStreamRecords(active.stream)
    if (!chunks) return mutation
    this.activeAttempt = {
      attemptId: active.attemptId,
      turnNumber: active.turn,
      step: active.step,
      blocks: new Map(),
      dirtyThoughts: new Set(),
      dirtyText: false,
    }
    this.ensureTurn(active.turn, Number(active.startedAfterSeq), undefined, mutation)
    for (const chunk of chunks) {
      this.applyStreamChunk(this.activeAttempt, chunk, mutation, true)
    }
    this.materializeDirtyStreamItems(this.activeAttempt, mutation)
    return mutation
  }

  /** Apply one live assistant stream frame. Pass `deferItems: true` to coalesce O(N) item materialization until flush. */
  applyAssistantStream(
    frame: SessionAssistantStreamFrame,
    options?: { deferItems?: boolean },
  ): TimelineMutation {
    const mutation = this.emptyMutation()
    if (frame.type === 'start') {
      this.activeAttempt = {
        attemptId: frame.attemptId,
        turnNumber: frame.turn,
        step: frame.step,
        blocks: new Map(),
        dirtyThoughts: new Set(),
        dirtyText: false,
      }
      this.ensureTurn(frame.turn, Number(frame.startedAfterSeq), undefined, mutation)
      return mutation
    }
    const attempt = this.activeAttempt
    if (!attempt || attempt.attemptId !== frame.attemptId) return mutation
    if (frame.type === 'chunk') {
      this.applyStreamChunk(attempt, record(frame.chunk), mutation, options?.deferItems === true)
      return mutation
    }
    this.materializeDirtyStreamItems(attempt, mutation)
    this.activeAttempt = undefined
    return mutation
  }

  /** Materializes any deferred streaming delta blocks accumulated since the previous flush. */
  flushPendingStreamItems(): { turnId: string, item: TimelineItem }[] {
    const attempt = this.activeAttempt
    if (!attempt || (attempt.dirtyThoughts.size === 0 && !attempt.dirtyText)) return []
    const mutation = this.emptyMutation()
    this.materializeDirtyStreamItems(attempt, mutation)
    return mutation.itemsUpserted
  }

  /** True when deferred streaming deltas are waiting to be materialized into TimelineItems. */
  hasPendingStreamItems(): boolean {
    const attempt = this.activeAttempt
    return Boolean(attempt && (attempt.dirtyThoughts.size > 0 || attempt.dirtyText))
  }

  /** Apply one committed DSH wire event. */
  applyEvent(event: SessionWireEvent, trackMutations = true): TimelineMutation {
    const mutation = this.emptyMutation()
    const data = record(event.data)
    const seq = Number(event.seq)
    if (Number.isFinite(seq) && seq > this.lastEventSeq) this.lastEventSeq = seq
    const time = isoInstant(event.time)

    switch (event.type) {
      case 'turn/start': {
        const turnNum = typeof data.turn === 'number' && Number.isInteger(data.turn) ? data.turn : (this.activeTurnNumber ?? 0) + 1
        this.activeTurnNumber = turnNum
        const turn = this.ensureTurn(turnNum, seq, time, mutation, trackMutations)
        if (turn.status !== 'running' && !turn.ended_at) {
          turn.status = 'running'
          if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(turnNum, turn))
        }
        mutation.todosChanged = []
        break
      }

      case 'turn/end': {
        const turnNum = typeof data.turn === 'number' && Number.isInteger(data.turn) ? data.turn : this.activeTurnNumber
        if (turnNum !== undefined) {
          const turn = this.ensureTurn(turnNum, seq, time, mutation, trackMutations)
          const range = this.turnSeqRange.get(turnNum)
          if (range) range.endSeq = seq
          const reason = record(data.reason)
          const kind = typeof reason.kind === 'string' ? reason.kind : 'completed'
          turn.status = kind === 'completed' || kind === 'max-tokens'
            ? 'completed'
            : kind === 'aborted'
              ? 'interrupted'
              : 'error'
          turn.ended_at = time
          const err = dshDomainError(reason)
          if (err) turn.error = err
          else delete turn.error
          if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(turnNum, turn))
        }
        break
      }

      case 'user/message': {
        const source = record(data.source)
        const allowedSource = source.kind === 'user' || (this.hooks.includeAgentMessages === true && source.kind === 'agent-message')
        if (!allowedSource || replaced(event)) break
        const turnNum = this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const blocks = Array.isArray(data.content) ? data.content : []
        const clientMsgId = typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : undefined
        const stableId = typeof data.id === 'string' && data.id ? data.id : undefined
        const projectedParts = dshBlocksToAapParts(this.sessionId, blocks, this.hooks.resolveAttachmentPath)
        const prior = clientMsgId ? this.userItemsByClientMsgId.get(clientMsgId) : undefined
        const rememberedCommand = clientMsgId ? this.pendingCommands.get(clientMsgId) : undefined
        if (clientMsgId) this.pendingCommands.delete(clientMsgId)

        if (prior && prior.turnNum === turnNum) {
          const merged: Extract<TimelineItem, { type: 'user' }> = {
            ...prior.item,
            ...(stableId ? { stable_id: stableId } : {}),
            ...(rememberedCommand && !prior.item.command ? { command: rememberedCommand } : {}),
            parts: projectedParts.length > 0 ? projectedParts : prior.item.parts,
          }
          this.userItemsByClientMsgId.set(clientMsgId!, { turnNum, item: merged })
          this.putItem(turnNum, merged, mutation, trackMutations)
          break
        }

        const itemId = clientMsgId && !prior ? userItemIdOf(clientMsgId) : `user:${seq}`
        const item: Extract<TimelineItem, { type: 'user' }> = {
          id: itemId,
          ...(stableId ? { stable_id: stableId } : {}),
          seq: this.seqForItem(turnNum, itemId),
          type: 'user',
          ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
          ...(rememberedCommand ? { command: rememberedCommand } : {}),
          parts: projectedParts,
        }
        if (clientMsgId && !prior) {
          this.userItemsByClientMsgId.set(clientMsgId, { turnNum, item })
        }
        this.putItem(turnNum, item, mutation, trackMutations)
        break
      }

      case 'assistant/message': {
        if (replaced(event)) break
        const turnNum = this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const step = typeof data.step === 'number' && Number.isInteger(data.step) ? data.step : seq
        const message = record(data.message)
        const stableId = typeof message.id === 'string' && message.id ? message.id : `dsh-msg:${seq}`
        const blocks = Array.isArray(message.content) ? message.content : []

        const usage = record(data.usage)
        if (typeof usage.inputTokens === 'number') this.totalInputTokens += usage.inputTokens
        if (typeof usage.outputTokens === 'number') this.totalOutputTokens += usage.outputTokens
        if (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number') {
          mutation.usageDelta = { input_tokens: this.totalInputTokens, output_tokens: this.totalOutputTokens }
        }
        const promptTokens = promptTokensFromUsage(data.usage)
        if (promptTokens !== undefined) {
          this.lastPromptTokens = promptTokens
        }

        const messageBlocks: unknown[] = []
        let thoughtIndex = 0
        for (let i = 0; i < blocks.length; i++) {
          const block = record(blocks[i])
          if (block.type === 'reasoning' && typeof block.text === 'string' && block.text) {
            const thoughtId = `asst:${turnNum}:${step}:thought:${thoughtIndex}`
            const item: TimelineItem = {
              id: thoughtId,
              stable_id: `${stableId}:thought:${thoughtIndex}`,
              seq: this.seqForItem(turnNum, thoughtId),
              type: 'thinking',
              text: clip(block.text),
            }
            thoughtIndex++
            this.putItem(turnNum, item, mutation, trackMutations)
          } else if (block.type === 'text' || block.type === 'image' || block.type === 'file') {
            messageBlocks.push(block)
          }
        }
        const parts = dshBlocksToAapParts(this.sessionId, messageBlocks, this.hooks.resolveAttachmentPath)
        if (parts.length > 0) {
          const messageId = `asst:${turnNum}:${step}:message`
          const item: TimelineItem = {
            id: messageId,
            stable_id: stableId,
            seq: this.seqForItem(turnNum, messageId),
            type: 'message',
            parts,
          }
          this.putItem(turnNum, item, mutation, trackMutations)
        }
        break
      }

      case 'tool/call': {
        if (typeof data.callId !== 'string' || !data.callId) break
        const turnNum = this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const name = typeof data.name === 'string' && data.name ? data.name : 'tool'
        const args = parseArguments(data.arguments)
        const view = this.hooks.presentCall?.(name, args)
        const locations = toolLocations(view)
        const diffs = toolDiffs(view)
        const toolId = `tool:${data.callId}`
        const item: ToolItem = {
          id: toolId,
          stable_id: data.callId,
          seq: this.seqForItem(turnNum, toolId),
          type: 'tool',
          title: view?.title || name,
          kind: mapToolKind(name, view),
          status: 'in_progress',
          input: args,
          ...(locations ? { locations } : {}),
          ...(diffs ? { diffs } : {}),
        }
        this.toolCalls.set(data.callId, { turnNumber: turnNum, name, args, item })
        this.putItem(turnNum, item, mutation, trackMutations)
        const argsObj = record(args)
        const looksLikeSubagentCall = name.toLowerCase().includes('subagent')
          || (typeof argsObj.prompt === 'string' && typeof argsObj.description === 'string')
        if (looksLikeSubagentCall) {
          this.subagentToolLinks.set(data.callId, {
            callId: data.callId,
            turnId: turnIdOf(turnNum),
            itemId: toolId,
            seq,
            ...(typeof argsObj.description === 'string' && argsObj.description ? { label: argsObj.description } : {}),
            ...(typeof argsObj.name === 'string' && argsObj.name ? { requestedName: argsObj.name } : {}),
          })
        }
        if (name === 'exit_plan_mode') {
          const planText = record(args).plan
          if (typeof planText === 'string' && planText.trim()) {
            const planUpdate: PlanDocumentUpdate = {
              title: firstMarkdownHeading(planText) ?? '执行计划',
              content: planText,
              status: 'ready',
              turnId: turnIdOf(turnNum),
              itemId: item.id,
            }
            this.latestPlan = planUpdate
            if (trackMutations) mutation.planChanged = planUpdate
          }
        }
        break
      }

      case 'tool/result': {
        const message = record(data.message)
        const callId = typeof message.toolCallId === 'string' && message.toolCallId ? message.toolCallId : undefined
        if (!callId) break
        const memo = this.toolCalls.get(callId)
        const turnNum = memo?.turnNumber ?? this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const failed = message.isError === true || data.error !== undefined
        const content = Array.isArray(message.content) ? message.content : []
        const view = memo && !failed
          ? this.hooks.presentResult?.(memo.name, memo.args, { content, isError: false, ...(data.meta !== undefined ? { meta: data.meta } : {}) })
          : undefined
        const rawText = blockText(content)
        const viewOutput = formatToolResultView(view)
        const output = viewOutput
          ? clip(viewOutput)
          : rawText
            ? clip(rawText)
            : undefined
        const diffs = toolDiffs(view)
        const prev = memo?.item
        const nextDiffs = diffs ?? prev?.diffs
        const nextTitle = view && typeof view.title === 'string' && view.title
          ? view.title
          : (prev?.title ?? '工具调用')
        const toolId = prev?.id ?? `tool:${callId}`
        const item: ToolItem = {
          id: toolId,
          stable_id: callId,
          seq: prev?.seq ?? this.seqForItem(turnNum, toolId),
          type: 'tool',
          title: nextTitle,
          kind: prev?.kind ?? 'other',
          status: failed ? 'failed' : 'completed',
          ...(prev?.input !== undefined ? { input: prev.input } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(prev?.locations ? { locations: prev.locations } : {}),
          ...(nextDiffs ? { diffs: nextDiffs } : {}),
        }
        this.toolCalls.delete(callId)
        this.putItem(turnNum, item, mutation, trackMutations)
        const resultMeta = record(data.meta)
        if (!failed) {
          const existingLink = this.subagentToolLinks.get(callId)
          const metaChildId = typeof resultMeta.childId === 'string' && resultMeta.childId
            ? resultMeta.childId
            : (resultMeta.kind === 'activation' && typeof resultMeta.sessionId === 'string' && resultMeta.sessionId
              ? resultMeta.sessionId
              : undefined)
          const metaName = resultMeta.kind === 'activation' && typeof resultMeta.name === 'string' && resultMeta.name
            ? resultMeta.name
            : undefined
          const textName = !metaName && (existingLink || memo?.name.toLowerCase().includes('subagent'))
            ? /^started (?:connector )?subagent ([a-z][a-z0-9-]*)/iu.exec(rawText.trim())?.[1]
            : undefined
          const resolvedName = metaName ?? textName
          if (resolvedName || metaChildId) {
            const memoArgs = record(memo?.args)
            const link: SubagentToolLink = existingLink ?? {
              callId,
              turnId: turnIdOf(turnNum),
              itemId: toolId,
              seq,
              ...(typeof memoArgs.description === 'string' && memoArgs.description ? { label: memoArgs.description } : {}),
              ...(typeof memoArgs.name === 'string' && memoArgs.name ? { requestedName: memoArgs.name } : {}),
            }
            if (resolvedName) link.name = resolvedName
            if (metaChildId) link.childId = metaChildId
            this.subagentToolLinks.set(callId, link)
            if (trackMutations) mutation.subagentToolLinked = link
          }

          const resultJobId = typeof resultMeta.jobId === 'string' && resultMeta.jobId
            ? resultMeta.jobId
            : undefined
          if (resultJobId) {
            const existingJob = this.jobRecords.get(resultJobId)
            const jobRec = existingJob ?? {
              jobId: resultJobId,
              kind: typeof resultMeta.jobKind === 'string' && resultMeta.jobKind ? resultMeta.jobKind : (memo?.name ?? 'job'),
              label: typeof record(memo?.args).description === 'string' && record(memo?.args).description
                ? String(record(memo?.args).description)
                : (typeof record(memo?.args).command === 'string' && record(memo?.args).command
                  ? String(record(memo?.args).command)
                  : resultJobId),
              status: 'completed' as const,
              startedAt: typeof time === 'number' && Number.isFinite(time) ? time : Date.now(),
              exposed: true,
            }
            jobRec.exposed = true
            jobRec.toolCallId = callId
            jobRec.turnId = turnIdOf(turnNum)
            jobRec.itemId = toolId
            this.jobRecords.set(resultJobId, jobRec)
            if (trackMutations) {
              mutation.historicalJobExposed = {
                jobId: jobRec.jobId,
                kind: jobRec.kind,
                label: jobRec.label,
                status: jobRec.status,
                startedAt: jobRec.startedAt,
                ...(jobRec.finishedAt !== undefined ? { finishedAt: jobRec.finishedAt } : {}),
                ...(jobRec.detail !== undefined ? { detail: jobRec.detail } : {}),
                ...(jobRec.exitCode !== undefined ? { exitCode: jobRec.exitCode } : {}),
                turnId: jobRec.turnId,
                itemId: jobRec.itemId,
              }
            }
          }
        }
        if (memo?.name === 'exit_plan_mode' && this.latestPlan) {
          const approved = !failed && (record(data.meta).approved === true || rawText.includes('Plan approved'))
          const planUpdate: PlanDocumentUpdate = {
            ...this.latestPlan,
            status: approved ? 'completed' : 'ready',
          }
          this.latestPlan = planUpdate
          if (trackMutations) mutation.planChanged = planUpdate
        }
        break
      }

      case 'subagent/catalog': {
        const childId = typeof data.childId === 'string' && data.childId ? data.childId : undefined
        if (childId && trackMutations) {
          mutation.subagentCatalogAdded = {
            id: childId,
            mode: normalizeSubagentMode(data.mode),
            ...(typeof data.label === 'string' && data.label ? { label: data.label } : {}),
            ...(typeof data.name === 'string' && data.name ? { name: data.name } : {}),
            createdAt: isoInstant(data.childCreatedAt, time),
          }
        }
        break
      }

      case 'job/registered': {
        const jobId = typeof data.jobId === 'string' && data.jobId ? data.jobId : undefined
        if (!jobId) break
        const toolCall = record(data.toolCall)
        const toolCallId = typeof toolCall.rootCallId === 'string' && toolCall.rootCallId
          ? toolCall.rootCallId
          : (typeof toolCall.callId === 'string' && toolCall.callId ? toolCall.callId : undefined)
        const existing = this.jobRecords.get(jobId)
        const nextRec = existing ?? {
          jobId,
          kind: typeof data.kind === 'string' && data.kind ? data.kind : 'job',
          label: typeof data.label === 'string' && data.label ? data.label : jobId,
          status: 'running' as const,
          startedAt: typeof data.startedAt === 'number' && Number.isFinite(data.startedAt)
            ? data.startedAt
            : (typeof time === 'number' && Number.isFinite(time) ? time : Date.now()),
          exposed: false,
        }
        if (typeof data.kind === 'string' && data.kind) nextRec.kind = data.kind
        if (typeof data.label === 'string' && data.label) nextRec.label = data.label
        if (toolCallId) nextRec.toolCallId = toolCallId
        this.jobRecords.set(jobId, nextRec)
        break
      }

      case 'job/settled': {
        const jobId = typeof data.jobId === 'string' && data.jobId ? data.jobId : undefined
        if (!jobId) break
        const toolCall = record(data.toolCall)
        const toolCallId = typeof toolCall.rootCallId === 'string' && toolCall.rootCallId
          ? toolCall.rootCallId
          : (typeof toolCall.callId === 'string' && toolCall.callId ? toolCall.callId : undefined)
        const rawStatus = data.status
        const status: HistoricalBackgroundJob['status'] = rawStatus === 'completed' || rawStatus === 'killed' || rawStatus === 'failed'
          ? rawStatus
          : 'completed'
        const detail = typeof data.detail === 'string' && data.detail ? data.detail : undefined
        const exitMatch = detail ? /\bexit code:\s*(-?\d+)/iu.exec(detail) : undefined
        const exitCode = typeof data.exitCode === 'number' && Number.isInteger(data.exitCode)
          ? data.exitCode
          : (exitMatch ? Number.parseInt(exitMatch[1]!, 10) : undefined)
        const existing = this.jobRecords.get(jobId)
        const nextRec = existing ?? {
          jobId,
          kind: typeof data.kind === 'string' && data.kind ? data.kind : 'job',
          label: typeof data.label === 'string' && data.label ? data.label : jobId,
          status,
          startedAt: typeof data.startedAt === 'number' && Number.isFinite(data.startedAt)
            ? data.startedAt
            : (typeof time === 'number' && Number.isFinite(time) ? time : Date.now()),
          exposed: false,
        }
        nextRec.status = status
        if (typeof data.kind === 'string' && data.kind) nextRec.kind = data.kind
        if (typeof data.label === 'string' && data.label) nextRec.label = data.label
        if (typeof data.finishedAt === 'number' && Number.isFinite(data.finishedAt)) nextRec.finishedAt = data.finishedAt
        if (detail !== undefined) nextRec.detail = detail
        if (exitCode !== undefined && Number.isFinite(exitCode)) nextRec.exitCode = exitCode
        if (toolCallId) nextRec.toolCallId = toolCallId
        this.jobRecords.set(jobId, nextRec)
        break
      }

      case 'todo/write': {
        mutation.todosChanged = dshTodosToChecklist(data.todos)
        break
      }

      case 'session/title': {
        if (typeof data.title === 'string' && data.title) mutation.titleChanged = data.title
        break
      }

      case 'agent/inbox/spliced': {
        mutation.inboxChanged = true
        break
      }

      case 'compaction/start': {
        const compactionId = typeof data.compactionId === 'string' && data.compactionId ? data.compactionId : `seq-${seq}`
        const trigger: 'manual' | 'auto' = typeof data.turn === 'number' && Number.isInteger(data.turn) ? 'auto' : 'manual'
        let turnNum: number
        if (typeof data.turn === 'number' && Number.isInteger(data.turn)) {
          turnNum = data.turn
          this.ensureTurn(turnNum, seq, time, mutation, trackMutations)
        } else {
          const lastNum = this.getLastTurnNumber()
          if (lastNum > 0 && this.turns.has(lastNum)) {
            turnNum = lastNum
          } else {
            turnNum = 0
            this.ensureTurn(0, seq, time, mutation, trackMutations)
          }
        }
        const itemId = `compaction:${compactionId}`
        const memo: CompactionMemo = {
          turnNum,
          itemId,
          trigger,
          status: 'running',
          title: '正在压缩上下文',
        }
        this.compactions.set(compactionId, memo)
        this.putCompactionItem(compactionId, memo, mutation, trackMutations)
        break
      }

      case 'compaction/summary': {
        const compactionId = typeof data.compactionId === 'string' && data.compactionId ? data.compactionId : `seq-${seq}`
        let memo = this.compactions.get(compactionId)
        if (!memo) {
          const trigger: 'manual' | 'auto' = typeof data.turn === 'number' && Number.isInteger(data.turn) ? 'auto' : 'manual'
          const turnNum = typeof data.turn === 'number' && Number.isInteger(data.turn) ? data.turn : this.getLastTurnNumber()
          if (!this.turns.has(turnNum)) {
            this.ensureTurn(turnNum, seq, time, mutation, trackMutations)
          }
          memo = {
            turnNum,
            itemId: `compaction:${compactionId}`,
            trigger,
            status: 'completed',
            title: '已压缩上下文',
          }
          this.compactions.set(compactionId, memo)
        }
        const summaryText = blockText(Array.isArray(data.summary) ? data.summary : [])
        const shadowedCount = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : undefined
        const shadowedTokens = typeof data.shadowedTokenCount === 'number' && Number.isFinite(data.shadowedTokenCount)
          ? data.shadowedTokenCount
          : undefined
        memo.status = 'completed'
        memo.title = shadowedCount !== undefined && shadowedTokens !== undefined
          ? `已压缩 ${shadowedCount} 条历史记录（约 ${shadowedTokens} tokens）`
          : shadowedCount !== undefined
            ? `已压缩 ${shadowedCount} 条历史记录`
            : '已压缩上下文'
        if (summaryText) memo.detail = clip(summaryText)
        else delete memo.detail
        if (shadowedCount !== undefined) memo.shadowedCount = shadowedCount
        else delete memo.shadowedCount
        if (shadowedTokens !== undefined) memo.shadowedTokens = shadowedTokens
        else delete memo.shadowedTokens
        this.putCompactionItem(compactionId, memo, mutation, trackMutations)
        break
      }

      case 'compaction/end': {
        const compactionId = typeof data.compactionId === 'string' && data.compactionId ? data.compactionId : `seq-${seq}`
        const memo = this.compactions.get(compactionId)
        const errorText = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined
        if (memo) {
          if (errorText) {
            memo.status = 'failed'
            memo.title = '压缩上下文失败'
            memo.detail = clip(errorText)
            this.putCompactionItem(compactionId, memo, mutation, trackMutations)
          } else if (memo.status === 'running') {
            memo.status = 'completed'
            memo.title = '已压缩上下文'
            this.putCompactionItem(compactionId, memo, mutation, trackMutations)
          }
          if (memo.turnNum === 0) {
            const turn0 = this.turns.get(0)
            if (turn0) {
              turn0.status = errorText ? 'error' : 'completed'
              turn0.ended_at = time
              if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(0, turn0))
            }
          }
        }
        mutation.compactionEnded = true
        break
      }

      case 'session/end-seed': {
        for (const [compactionId, memo] of this.compactions.entries()) {
          if (memo.status !== 'running') continue
          memo.status = 'failed'
          memo.title = '压缩上下文已中断'
          this.putCompactionItem(compactionId, memo, mutation, trackMutations)
        }
        break
      }

      case 'request/context': {
        if (typeof data.contextWindow === 'number' && Number.isFinite(data.contextWindow) && data.contextWindow > 0) {
          this.lastContextWindow = Math.round(data.contextWindow)
          mutation.contextChanged = true
        }
        break
      }

      default:
        break
    }

    if (CONFIG_EVENT_RE.test(event.type)) mutation.configChanged = true
    return mutation
  }

  private applyStreamChunk(
    attempt: ActiveAttemptState,
    chunk: Fields,
    mutation: TimelineMutation,
    deferItems = false,
  ): void {
    const index = typeof chunk.index === 'number' ? chunk.index : 0
    if (chunk.type === 'block-start') {
      const kind = chunk.blockType === 'reasoning' ? 'thought' : chunk.blockType === 'text' ? 'text' : 'other'
      attempt.blocks.set(index, { kind, text: '' })
      return
    }
    if ((chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') || typeof chunk.text !== 'string' || !chunk.text) return
    const existing = attempt.blocks.get(index)
    const kind = existing?.kind ?? (chunk.type === 'reasoning-delta' ? 'thought' : 'text')
    if (kind === 'other') return
    const entry = existing ?? { kind, text: '' }
    entry.text += chunk.text
    attempt.blocks.set(index, entry)

    if (kind === 'thought') {
      attempt.dirtyThoughts.add(index)
    } else {
      attempt.dirtyText = true
    }

    if (!deferItems) {
      this.materializeDirtyStreamItems(attempt, mutation)
    }
  }

  private materializeDirtyStreamItems(attempt: ActiveAttemptState, mutation: TimelineMutation): void {
    if (attempt.dirtyThoughts.size > 0) {
      const sortedDirty = [...attempt.dirtyThoughts].sort((a, b) => a - b)
      attempt.dirtyThoughts.clear()
      for (const index of sortedDirty) {
        const entry = attempt.blocks.get(index)
        if (!entry || entry.kind !== 'thought' || !entry.text) continue
        let thoughtIndex = 0
        for (const [k, v] of attempt.blocks.entries()) {
          if (k < index && v.kind === 'thought') thoughtIndex++
        }
        const thoughtId = `asst:${attempt.turnNumber}:${attempt.step}:thought:${thoughtIndex}`
        const item: TimelineItem = {
          id: thoughtId,
          seq: this.seqForItem(attempt.turnNumber, thoughtId),
          type: 'thinking',
          text: clip(entry.text),
        }
        this.putItem(attempt.turnNumber, item, mutation, true)
      }
    }

    if (attempt.dirtyText) {
      attempt.dirtyText = false
      const combined = [...attempt.blocks.entries()]
        .filter(([, v]) => v.kind === 'text' && v.text.length > 0)
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v.text)
        .join('')
      if (combined) {
        const messageId = `asst:${attempt.turnNumber}:${attempt.step}:message`
        const item: TimelineItem = {
          id: messageId,
          seq: this.seqForItem(attempt.turnNumber, messageId),
          type: 'message',
          parts: [{ type: 'text', text: clip(combined) }],
        }
        this.putItem(attempt.turnNumber, item, mutation, true)
      }
    }
  }

  private resolveTurnNumber(
    rawTurn: unknown,
    eventSeq: number,
    time: string,
    mutation: TimelineMutation,
    trackMutations: boolean,
  ): number {
    const turnNum = typeof rawTurn === 'number' && Number.isInteger(rawTurn)
      ? rawTurn
      : this.activeTurnNumber ?? 0
    this.activeTurnNumber = turnNum
    this.ensureTurn(turnNum, eventSeq, time, mutation, trackMutations)
    return turnNum
  }

  private ensureTurn(
    turnNum: number,
    eventSeq: number,
    time: string | undefined,
    mutation: TimelineMutation,
    trackMutations = true,
  ): Turn {
    this.touchedTurns?.add(turnNum)
    const existing = this.turns.get(turnNum)
    if (existing) {
      const range = this.turnSeqRange.get(turnNum)
      if (range && eventSeq < range.startSeq) range.startSeq = eventSeq
      return existing
    }
    const turn: Turn = {
      id: turnIdOf(turnNum),
      stable_id: `dsh-turn:${turnNum}`,
      seq: turnNum,
      status: 'running',
      started_at: time ?? new Date().toISOString(),
      items: [],
    }
    this.turns.set(turnNum, turn)
    this.turnSeqRange.set(turnNum, { startSeq: eventSeq })
    if (!this.itemsByTurn.has(turnNum)) this.itemsByTurn.set(turnNum, new Map())
    if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(turnNum, turn))
    return turn
  }

  private putCompactionItem(
    compactionId: string,
    memo: CompactionMemo,
    mutation: TimelineMutation,
    trackMutations: boolean,
  ): void {
    const item: Extract<TimelineItem, { type: 'notice' }> = {
      id: memo.itemId,
      stable_id: compactionId,
      seq: this.seqForItem(memo.turnNum, memo.itemId),
      type: 'notice',
      kind: 'compaction',
      title: memo.title,
      ...(memo.detail !== undefined ? { detail: memo.detail } : {}),
      ext: {
        'aap/status': memo.status,
        'dsh/compaction_trigger': memo.trigger,
        ...(memo.shadowedCount !== undefined ? { 'dsh/shadowed_count': memo.shadowedCount } : {}),
        ...(memo.shadowedTokens !== undefined ? { 'dsh/shadowed_tokens': memo.shadowedTokens } : {}),
      },
    }
    this.putItem(memo.turnNum, item, mutation, trackMutations)
  }

  private putItem(turnNum: number, item: TimelineItem, mutation: TimelineMutation, trackMutations: boolean): void {
    this.touchedTurns?.add(turnNum)
    let map = this.itemsByTurn.get(turnNum)
    if (!map) {
      map = new Map()
      this.itemsByTurn.set(turnNum, map)
    }
    map.set(item.id, item)
    if (trackMutations) {
      mutation.itemsUpserted.push({ turnId: turnIdOf(turnNum), item })
    }
  }

  private materializeTurn(turnNum: number, turn: Turn): Turn {
    const items = [...(this.itemsByTurn.get(turnNum)?.values() ?? [])].sort((a, b) => a.seq - b.seq)
    return { ...turn, items }
  }

  private emptyMutation(): TimelineMutation {
    return { turnsUpserted: [], itemsUpserted: [] }
  }
}
