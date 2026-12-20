/**
 * Native Anywhere Agent Protocol (AAP v0.1) handler backed directly by DSH's
 * Session Controller, projection streams, catalogs and registries.
 */

import {
  AAP_PROTOCOL_VERSION,
  AapError,
  AapSessionEngine,
  cap,
  projectSessionSummary,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type AuthenticateResult,
  type CallOptions,
  type ChecklistEntry,
  type Command,
  type CommandInvocation,
  type ContentPart,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineSlice,
  type WatchEvent,
} from '@anywhere-labs/aap'
import type { ModelSelection, SessionSummary } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  hostMessage, type DshHost, type DshJobChunk, type DshJobEvent, type DshJobStatus, type DshJobView,
  type JobRegistryService,
} from '../host/dsh-host.js'
import type { InteractionOutcome } from '../host/interaction-stream.js'
import type { InteractionHub, InteractionObserver, PendingInteractionEvent } from '../host/interactions.js'
import { selectionLabels } from '../host/locale.js'
import type { Log } from '../host/log.js'
import { carriedEffort, catalogEntry, DEFAULT_EFFORT, findModel, OPTION, switchValue } from '../host/options.js'
import { record } from '../host/types.js'
import { convertPartsToDsh } from './attachments.js'
import { buildAgentCapabilities, buildSessionActions, buildSessionCapabilities, ARCHIVE_ACTION_ID, DSH_AGENT_ID, DSH_AGENT_TITLE, UNARCHIVE_ACTION_ID } from './capabilities.js'
import { approvalToInteraction, questionToInteraction } from './interactions.js'
import { buildCommands, buildSelections, resolveDraftState, type AapSelectionState } from './selections.js'
import { DshSessionTrack } from './session-track.js'
import { adaptiveStreamFlushMs, UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS } from './stream-throttle.js'
import { DshSubagentTrack, type LocalSubagentMode } from './subagent-track.js'
import {
  firstMarkdownHeading, isoInstant, mergeUsageSummary, parseContextPressureProjection,
  type HistoricalBackgroundJob, type PlanDocumentUpdate, type SubagentCatalogItem, type SubagentMode,
  type SubagentToolLink,
} from './timeline.js'

const DEFAULT_MAX_TURNS = 50
const MAX_LOG_SLOT_BYTES = 256 * 1024
const NEVER_ABORTED = new AbortController().signal

function callSignal(signal?: AbortSignal): AbortSignal {
  return signal ?? NEVER_ABORTED
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path) } catch { return resolve(path) }
}

function workspaceSessionIds(workspaces: DshHost['workspaces']): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const workspace of workspaces.list()) {
    for (const sessionId of workspace.sessionIds) ids.add(sessionId)
  }
  return ids
}

function listableSession(
  summary: SessionSummary,
  archived: readonly string[],
  workspaceSessions: ReadonlySet<string>,
): boolean {
  return summary.origin !== 'subagent'
    && summary.origin !== 'side'
    && (summary.parentSessionId === undefined || summary.origin === 'rewind')
    && !summary.blank
    && typeof summary.cwd === 'string'
    && !archived.includes(summary.sessionId)
    && workspaceSessions.has(summary.sessionId)
}

export interface DshAapHandlerOptions {
  runtimeVersion?: string
  bridgeVersion?: string
  onActivityChanged?: () => void
  /** Whether adaptive long-text streaming optimization is enabled (defaults to `true`). */
  streamOptimizationEnabled?: boolean
}

interface PendingInteractionEntry {
  readonly sessionId: string
  readonly event: PendingInteractionEvent
  resolve(actionId: string, input: unknown): InteractionOutcome
}

interface SubagentSlotMeta {
  readonly rootSessionId: string
  readonly directParentSessionId: string
  readonly childSessionId: string
  depth: number
  mode: SubagentMode
  title: string
  label?: string
  name?: string
  path?: string
  parentTurnId?: string
  parentItemId?: string
  status: SlotSummary['status']
  track?: DshSubagentTrack
}

interface JobSlotMeta {
  readonly sessionId: string
  readonly jobId: string
  readonly slotId: string
  live: boolean
  view: DshJobView
  parentTurnId?: string | undefined
  parentItemId?: string | undefined
  cursor: number
  lastChannel?: string | undefined
  text: string
  truncated: boolean
  watchers: number
  flushTimer?: ReturnType<typeof setTimeout> | undefined
  cooldownUntil: number
}

const TODO_SLOT_ID = 'todos'
const PLAN_SLOT_ID = 'plan'
const JOB_SLOT_PREFIX = 'job:'

function jobSlotId(jobId: string): string {
  return `${JOB_SLOT_PREFIX}${jobId}`
}

function jobSlotKey(sessionId: string, slotId: string): string {
  return `${sessionId}\0${slotId}`
}

function jobStatusToSlotStatus(status: DshJobStatus): SlotSummary['status'] {
  if (status === 'running' || status === 'stopping') return 'running'
  if (status === 'completed') return 'completed'
  if (status === 'killed') return 'cancelled'
  return 'failed'
}

function jobKindToSlotRole(kind: string): string {
  return kind === 'bash' || kind === 'pwsh' || kind === 'terminal' ? 'terminal' : 'background_task'
}

function appendBoundedLogChunks(
  prevText: string,
  prevChannel: string | undefined,
  prevTruncated: boolean,
  chunks: readonly DshJobChunk[],
  lossy: boolean,
): { text: string, lastChannel: string | undefined, truncated: boolean } {
  let text = prevText
  let lastChannel = prevChannel
  let truncated = prevTruncated || lossy
  for (const chunk of chunks) {
    if (!chunk.text) continue
    if (chunk.gapBefore) truncated = true
    const ch = chunk.channel ?? lastChannel
    if (text.length > 0 && lastChannel && ch && ch !== lastChannel && !text.endsWith('\n')) {
      text += '\n'
    }
    text += chunk.text
    if (ch) lastChannel = ch
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_LOG_SLOT_BYTES) {
    const buf = Buffer.from(text, 'utf8')
    let start = buf.length - MAX_LOG_SLOT_BYTES
    // Advance past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte character.
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
    text = buf.subarray(start).toString('utf8')
    truncated = true
  }
  return { text, lastChannel, truncated }
}

function subagentStopReasonToStatus(stopReason: string): SlotSummary['status'] {
  if (stopReason === 'completed' || stopReason === 'max-tokens') return 'completed'
  if (stopReason === 'aborted') return 'cancelled'
  return 'failed'
}

const KNOWN_SELECTION_IDS = new Set<string>(Object.values(OPTION))

function mapDshPromptError(error: unknown): AapError {
  if (error instanceof AapError) return error
  const code = record(error).code
  const msg = hostMessage(error)
  if (code === 'gateway/bad-request' || code === 'session/attachment-invalid') {
    if (record(error).reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
      return new AapError('unsupported_capability', msg)
    }
    return new AapError('invalid_argument', msg)
  }
  if (code === 'session/model-unavailable') {
    return new AapError('unsupported_capability', msg)
  }
  if (code === 'session/not-found' || code === 'gateway/not-found') {
    return new AapError('not_found', msg)
  }
  if (code === 'session/agent-busy') {
    return new AapError('busy', msg, { retryable: true })
  }
  return new AapError('internal', msg)
}

function mapDshQueueError(error: unknown, queueId: string): AapError {
  if (error instanceof AapError) return error
  const code = record(error).code
  const msg = hostMessage(error)
  if (code === 'session/queue-item-not-found') {
    return new AapError('not_found', `Queued message '${queueId}' not found`)
  }
  if (code === 'session/steer-unavailable') {
    return new AapError('unsupported_capability', msg)
  }
  if (code === 'gateway/bad-request') {
    return new AapError('invalid_argument', msg)
  }
  return new AapError('internal', msg)
}

export class DshAapHandler implements AapHandler {
  readonly engine = new AapSessionEngine()
  private readonly tracks = new Map<string, DshSessionTrack>()
  private readonly subagentSlots = new Map<string, SubagentSlotMeta>()
  private readonly sessionSubagentIds = new Map<string, Set<string>>()
  private readonly jobSlots = new Map<string, JobSlotMeta>()
  private readonly sessionJobSlotIds = new Map<string, Set<string>>()
  private subscribedJobs: JobRegistryService | undefined
  private jobsUnsubscribe: (() => void) | undefined
  private readonly createDedup = new Map<string, Promise<CreateSessionResponse>>()
  private readonly sendInFlight = new Map<string, Promise<SendResult>>()
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>()
  private readonly interactionObserver: InteractionObserver
  private readonly disposers: (() => void)[] = []
  private readonly controlAbort = new AbortController()
  private readonly closeAbort = new AbortController()
  private controlStarted = false
  private closed = false
  private activeWatchers = 0
  private workspaceSyncPending = false
  private workspaceSyncRunning: Promise<void> | undefined
  private streamOptimizationEnabled: boolean

  private scheduleWorkspaceSync(): void {
    if (this.closed) return
    this.workspaceSyncPending = true
    if (this.workspaceSyncRunning) return
    this.workspaceSyncRunning = (async () => {
      try {
        while (!this.closed && this.workspaceSyncPending) {
          this.workspaceSyncPending = false
          await this.syncSessionListFromDsh(this.closeAbort.signal)
            .catch(err => this.log.debug('agent-bridge: workspace session sync failed', err))
        }
      } finally {
        this.workspaceSyncRunning = undefined
      }
    })()
  }

  private watchSignal(callerSignal?: AbortSignal): AbortSignal {
    return callerSignal ? AbortSignal.any([this.closeAbort.signal, callerSignal]) : this.closeAbort.signal
  }

  /** Live counts for diagnostics and the management panel. */
  stats(): { activeWatchers: number, trackedSessions: number } {
    return { activeWatchers: this.activeWatchers, trackedSessions: this.tracks.size }
  }

  isStreamOptimizationEnabled(): boolean {
    return this.streamOptimizationEnabled
  }

  setStreamOptimizationEnabled(enabled: boolean): void {
    this.streamOptimizationEnabled = enabled
  }

  private trackWatcher<T>(source: AsyncIterable<T>): AsyncIterable<T> {
    const self = this
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<T> {
        self.activeWatchers++
        self.options.onActivityChanged?.()
        try {
          yield* source
        } finally {
          self.activeWatchers = Math.max(0, self.activeWatchers - 1)
          self.options.onActivityChanged?.()
        }
      },
    }
  }

  constructor(
    private readonly host: DshHost,
    private readonly hub: InteractionHub,
    private readonly log: Log,
    private readonly options: DshAapHandlerOptions = {},
  ) {
    this.streamOptimizationEnabled = options.streamOptimizationEnabled ?? true
    this.interactionObserver = {
      accepts: (agentId) => this.resolveInteractionTarget(agentId) !== undefined,
      onOpened: (event) => this.handleInteractionOpened(event),
      onClosed: (eventId) => this.handleInteractionClosed(eventId),
    }
    this.hub.addObserver(this.interactionObserver)
    this.syncAgentDescriptor()
    this.disposers.push(
      this.host.ctx.on('llm/adapters-updated', () => {
        if (!this.closed) void this.refreshAgentDescriptor()
      }, { global: true }),
      (this.host.ctx as unknown as {
        on(event: string, listener: (...args: unknown[]) => void, options?: { global?: boolean }): () => void
      }).on('settings/document-updated', (ns: unknown) => {
        if (!this.closed && ns === 'locale') void this.handleLocaleUpdated()
      }, { global: true }),
      this.host.ctx.on('subagent/start', (info: SubagentRunInfo) => {
        if (!this.closed) this.handleSubagentStart(info)
      }, { global: true }),
      this.host.ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
        if (!this.closed) this.handleSubagentEnd(info)
      }, { global: true }),
      this.host.ctx.on('api-session/added', (summary: SessionSummary) => {
        if (this.closed || !listableSession(summary, this.host.workspaces.archivedSessionIds, workspaceSessionIds(this.host.workspaces))) return
        void this.host.catalog().then((catalog) => {
          if (!this.closed) return this.upsertSessionFromSummary(summary, catalog)
          return undefined
        }).catch(() => undefined)
      }, { global: true }),
      this.host.ctx.on('domain/changed', (change: DomainChanged) => {
        if (!this.closed && change.domain === 'workspace') this.scheduleWorkspaceSync()
      }, { global: true }),
      this.host.ctx.on('api-session/removed', (sessionId: SessionId) => {
        if (!this.closed && this.engine.hasSession(sessionId)) {
          this.removeSession(sessionId)
        }
      }, { global: true }),
      this.host.ctx.on('api-session/status', (sessionId: SessionId, running: boolean) => {
        if (this.closed || !this.engine.hasSession(sessionId)) return
        const current = this.engine.getSession(sessionId)
        if (running ? current.status !== 'running' : current.status === 'running') {
          const nextStatus = running ? 'running' : 'idle'
          this.engine.updateSession(sessionId, latest => ({
            ...latest,
            status: nextStatus,
            updated_at: latest.updated_at,
            actions: buildSessionActions(nextStatus),
          }))
        }
      }, { global: true }),
      this.host.ctx.on('api-session/activity', (sessionId: SessionId, updatedAt: number) => {
        if (this.closed || !this.engine.hasSession(sessionId)) return
        this.engine.updateSession(sessionId, current => ({
          ...current,
          updated_at: isoInstant(updatedAt),
        }))
      }, { global: true }),
    )
    this.ensureJobsSubscribed()
  }

  /** Close all background session tracks and control watchers when the plugin unloads. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.closeAbort.abort()
    for (const dispose of this.disposers.splice(0)) dispose()
    this.jobsUnsubscribe?.()
    this.jobsUnsubscribe = undefined
    this.subscribedJobs = undefined
    this.hub.removeObserver(this.interactionObserver)
    this.pendingInteractions.clear()
    this.controlAbort.abort()
    for (const meta of this.subagentSlots.values()) meta.track?.close()
    this.subagentSlots.clear()
    this.sessionSubagentIds.clear()
    for (const meta of this.jobSlots.values()) {
      if (meta.flushTimer) clearTimeout(meta.flushTimer)
    }
    this.jobSlots.clear()
    this.sessionJobSlotIds.clear()
    for (const track of this.tracks.values()) track.close()
    this.tracks.clear()
    this.createDedup.clear()
    this.sendInFlight.clear()
  }

  // ── Agents ──────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    await this.refreshAgentDescriptor()
    return { agents: this.engine.getAgents() }
  }

  watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    this.syncAgentDescriptor()
    const signal = this.watchSignal(ctx.signal)
    return this.trackWatcher(this.engine.watchAgents(signal))
  }

  async authenticate(
    params: { agent?: string, method_id: string, input?: Record<string, string> },
    _ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    this.assertAgent(params.agent)
    if (params.method_id === 'dsh-settings') {
      return {
        status: 'pending_external',
        instructions: '请在 DeepSeek Harness 设置 → 模型中配置或登录模型提供商凭据。',
      }
    }
    throw new AapError('not_found', `Unknown authentication method '${params.method_id}'`)
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    this.assertAgent(params.agent)
    const cwd = params.cwd ? resolve(params.cwd) : undefined
    const locale = this.host.locale()
    const [catalog, presetChoices, defaultPreset, hostCommands] = await Promise.all([
      this.host.catalog(),
      this.host.presetChoices(locale),
      this.host.initialPreset(),
      this.host.commands(undefined, cwd ?? process.cwd()),
    ])
    const permissionChoices = this.host.permissionChoices(locale)
    const defaultPermission = this.host.defaultPermission() ?? permissionChoices[0]?.id

    const baseState: AapSelectionState = {
      locale,
      catalog,
      model: this.host.defaultModel() ?? catalog?.default,
      ...(permissionChoices.length && defaultPermission
        ? { permission: { choices: permissionChoices, current: defaultPermission } }
        : {}),
      ...(presetChoices.length && defaultPreset
        ? { preset: { choices: presetChoices, current: defaultPreset, locked: false } }
        : {}),
      ...(this.host.agentTeams() ? { team: { active: false } } : {}),
    }

    const resolved = resolveDraftState(baseState, params.draft_selections)
    const modelAcceptsImage = await this.modelAcceptsImage(resolved.model ?? catalog?.default, ctx.signal)
    const capabilities = buildSessionCapabilities({
      status: 'idle',
      canRename: this.host.canRename,
      hasAttachments: this.hasImageAttachments(),
      modelAcceptsImage,
      hasFileUpload: Boolean(this.host.ctx.get('fileUploads')),
    })

    return {
      agent: this.agentRef(),
      ...(cwd ? { cwd } : {}),
      capabilities,
      selections: buildSelections(resolved),
      commands: buildCommands(hostCommands),
    }
  }

  // ── Sessions lifecycle & list ───────────────────────────────────────────

  async getSessions(
    params: { agent?: string, cwd?: string, cursor?: string, limit?: number, summary_only?: boolean },
    ctx: CallOptions,
  ): Promise<{ sessions: Session[], next_cursor?: string }> {
    if (params.agent && params.agent !== DSH_AGENT_ID) return { sessions: [] }
    const filterCwd = params.cwd ? await canonicalPath(params.cwd) : undefined
    const offset = params.cursor ? Number.parseInt(params.cursor, 10) : 0
    if (params.cursor && (!Number.isInteger(offset) || offset < 0)) {
      throw new AapError('invalid_argument', `Invalid cursor '${params.cursor}'`)
    }
    const limit = params.limit ?? 50
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new AapError('invalid_argument', `limit must be a positive integer`)
    }

    await this.syncSessionListFromDsh(ctx.signal)
    const all = this.engine.listSessions({ agent: DSH_AGENT_ID })
    const filtered: Session[] = []
    for (const session of all) {
      if (filterCwd) {
        if (!session.cwd) continue
        if (await canonicalPath(session.cwd) !== filterCwd) continue
      }
      filtered.push(params.summary_only ? projectSessionSummary(session) : session)
    }

    const slice = filtered.slice(offset, offset + limit)
    const nextCursor = offset + limit < filtered.length ? String(offset + limit) : undefined
    return {
      sessions: slice,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    }
  }

  watchSessions(
    params: { agent?: string, cwd?: string, summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    this.ensureControlLoop()
    const self = this
    const signal = this.watchSignal(ctx.signal)
    const summaryOnly = params.summary_only === true
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<SessionsWatchEvent> {
        if (params.agent && params.agent !== DSH_AGENT_ID) {
          yield { type: 'sessions_snapshot', sessions: [] }
          return
        }
        await self.syncSessionListFromDsh(signal)
        const filterCwd = params.cwd ? await canonicalPath(params.cwd) : undefined
        for await (const event of self.engine.watchSessions({ agent: DSH_AGENT_ID, summaryOnly }, signal)) {
          if (!filterCwd) {
            yield event
            continue
          }
          if (event.type === 'sessions_snapshot') {
            const matched: Session[] = []
            for (const s of event.sessions) {
              if (s.cwd && await canonicalPath(s.cwd) === filterCwd) matched.push(s)
            }
            yield { type: 'sessions_snapshot', sessions: matched }
          } else if (event.type === 'session_upsert') {
            if (event.session.cwd && await canonicalPath(event.session.cwd) === filterCwd) {
              yield event
            }
          } else {
            yield event
          }
        }
      },
    })
  }

  async getSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ session: Session }> {
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    return { session: this.engine.getSession(params.session_id) }
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    this.assertAgent(params.agent)
    const requestId = params.client_request_id
    if (requestId) {
      const existing = this.createDedup.get(requestId)
      if (existing) return existing
    }
    const task = this.doCreateSession(params, ctx)
    if (requestId) {
      this.createDedup.set(requestId, task)
      task.catch(() => {
        if (this.createDedup.get(requestId) === task) this.createDedup.delete(requestId)
      })
    }
    return task
  }

  async renameSession(params: { session_id: ID, title: string }, ctx: CallOptions): Promise<{ session: Session }> {
    const title = params.title.trim()
    if (!title) throw new AapError('invalid_argument', 'Session title must not be empty')
    if (!this.host.canRename) {
      throw new AapError('unsupported_capability', 'DSH session title service is unavailable')
    }
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    const accepted = await this.host.rename(params.session_id, title)
    const updated = this.engine.updateSession(params.session_id, current => ({
      ...current,
      title: accepted,
      updated_at: new Date().toISOString(),
    }))
    return { session: updated }
  }

  async deleteSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    const live = this.host.live(params.session_id)
    if (live?.status === 'running') {
      throw new AapError('busy', 'Cannot delete a session while a turn is running', { retryable: true })
    }
    if (!this.host.workspaces.archivedSessionIds.includes(params.session_id as SessionId)) {
      try {
        await this.host.workspaces.archiveSession(params.session_id as SessionId)
      } catch (error) {
        const message = String(record(error).message ?? error)
        if (message.includes('running')) {
          throw new AapError('busy', message, { retryable: true })
        }
        throw new AapError('internal', `Failed to archive DSH session: ${message}`)
      }
    }
    this.removeSession(params.session_id)
    return { ok: true }
  }

  async forkSession(
    params: { session_id: ID, upto_turn_id?: ID, title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    let atSeq: number | undefined
    if (params.upto_turn_id) {
      atSeq = track.getTurnEndSeq(params.upto_turn_id)
      if (atSeq === undefined) {
        // Attempt loading older history if the turn hasn't been hydrated yet.
        await track.ensureHistoryBefore(undefined, 1000)
        atSeq = track.getTurnEndSeq(params.upto_turn_id)
      }
      if (atSeq === undefined) {
        throw new AapError('not_found', `Turn '${params.upto_turn_id}' not found or not yet completed`)
      }
    }
    let forkedId: string
    try {
      const forked = await this.host.controller.fork({
        sessionId: params.session_id as SessionId,
        ...(atSeq !== undefined ? { atSeq } : {}),
      })
      forkedId = forked.sessionId
    } catch (error) {
      const code = record(error).code
      if (code === 'session/not-found' || code === 'gateway/not-found') {
        throw new AapError('not_found', `Session '${params.session_id}' not found`)
      }
      throw new AapError('internal', `Failed to fork DSH session: ${String(record(error).message ?? error)}`)
    }

    if (params.title?.trim() && this.host.canRename) {
      await this.host.rename(forkedId, params.title.trim()).catch(() => undefined)
    }

    await this.ensureTrackReady(forkedId, ctx.signal)
    const updated = this.engine.updateSession(forkedId, current => ({
      ...current,
      forked_from: {
        session_id: params.session_id,
        ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}),
      },
    }))
    return { session: updated }
  }

  async rewindSession(
    _params: { session_id: ID, after_turn_id: ID | null, mode?: 'conversation' | 'files' | 'both' },
    _ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    throw new AapError('unsupported_capability', 'DSH does not support session rewind')
  }

  async runSessionAction(
    params: { session_id: ID, action_id: string, input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    const archived = this.host.workspaces.archivedSessionIds.includes(params.session_id as SessionId)
    if (params.action_id === ARCHIVE_ACTION_ID) {
      if (archived) return this.actionResult(params.session_id)
      await this.ensureSessionRegistered(params.session_id, ctx.signal)
      const live = this.host.live(params.session_id)
      if (live?.status === 'running') {
        throw new AapError('busy', 'Cannot archive a session while a turn is running', { retryable: true })
      }
      try {
        await this.host.workspaces.archiveSession(params.session_id as SessionId)
      } catch (error) {
        const message = String(record(error).message ?? error)
        if (message.includes('running')) throw new AapError('busy', message, { retryable: true })
        throw new AapError('internal', `Failed to archive DSH session: ${message}`)
      }
      // Archiving removes the session from DSH's own list, so drop the mirrored copy the same way `deleteSession` does.
      this.removeSession(params.session_id)
      return { notice: '已在 DSH 中归档。' }
    }
    if (params.action_id === UNARCHIVE_ACTION_ID) {
      if (!archived) return this.actionResult(params.session_id)
      try {
        await this.host.workspaces.unarchiveSession(params.session_id as SessionId)
      } catch (error) {
        const message = String(record(error).message ?? error)
        throw new AapError('internal', `Failed to unarchive DSH session: ${message}`)
      }
      // A restored session is no longer archived, so it becomes listable again through the normal upsert path.
      const { items } = await this.host.controller.list({}, callSignal(ctx.signal))
      const found = items.find(item => item.sessionId === params.session_id)
      if (!found) throw new AapError('not_found', `Session '${params.session_id}' not found`)
      const catalog = await this.host.catalog()
      await this.upsertSessionFromSummary(found, catalog, ctx.signal)
      return { session: this.engine.getSession(params.session_id), notice: '已恢复。' }
    }
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    throw new AapError('not_found', `Unknown session action '${params.action_id}'`)
  }

  /** The current session view, for an action that was already in the requested state. */
  private actionResult(sessionId: ID): RunSessionActionResponse {
    return this.engine.hasSession(sessionId) ? { session: this.engine.getSession(sessionId) } : {}
  }

  // ── Snapshot, Timeline & Live Watch ─────────────────────────────────────

  async getSnapshot(
    params: { session_id: ID, max_turns?: number, include_commands?: boolean, slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): Promise<Snapshot> {
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
      throw new AapError('invalid_argument', 'max_turns must be a positive integer')
    }
    const track = await this.ensureTrackReady(params.session_id, ctx.signal, maxTurns)
    if (this.engine.getTurns(params.session_id).length < maxTurns && track.hasMoreHistory) {
      await track.ensureHistoryBefore(undefined, maxTurns)
    }
    const snap = this.engine.getSnapshot(params.session_id, maxTurns, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    })
    return {
      ...snap,
      has_more: snap.has_more || track.hasMoreHistory,
    }
  }

  async getTimeline(
    params: { session_id: ID, slot_id?: ID, epoch?: string, before_turn_seq?: number, max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    if (!Number.isInteger(params.max_turns) || params.max_turns <= 0) {
      throw new AapError('invalid_argument', 'max_turns must be a positive integer')
    }
    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    if (params.slot_id) {
      const subTrack = await this.ensureSubagentTrackReady(params.session_id, params.slot_id, params.max_turns)
      if (subTrack) {
        const currentSlice = this.engine.getTimeline({
          session_id: params.session_id,
          slot_id: params.slot_id,
          ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
          max_turns: 1,
        })
        void currentSlice
        await subTrack.ensureHistoryBefore(params.before_turn_seq, params.max_turns)
        const slice = this.engine.getTimeline(params)
        return {
          ...slice,
          has_more: slice.has_more || subTrack.hasMoreHistory,
        }
      }
      return this.engine.getTimeline(params)
    }
    const currentEpoch = this.engine.getEpoch(params.session_id)
    if (params.epoch !== undefined && params.epoch !== currentEpoch) {
      throw new AapError('epoch_mismatch', `Expected epoch '${currentEpoch}', got '${params.epoch}'`)
    }
    await track.ensureHistoryBefore(params.before_turn_seq, params.max_turns)
    const slice = this.engine.getTimeline(params)
    return {
      ...slice,
      has_more: slice.has_more || track.hasMoreHistory,
    }
  }

  watchSession(
    params: { session_id: ID, max_turns?: number, include_commands?: boolean, slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    const self = this
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    const signal = this.watchSignal(ctx.signal)
    const projection = {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    }
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<WatchEvent> {
        const track = await self.ensureTrackReady(params.session_id, signal, maxTurns)
        if (self.engine.getTurns(params.session_id).length < maxTurns && track.hasMoreHistory) {
          await track.ensureHistoryBefore(undefined, maxTurns)
        }
        // Per AAP Invariant #7, aborting watchSession only releases the observer and never cancels the running DSH turn.
        for await (const event of self.engine.watchSession(params.session_id, maxTurns, signal, projection)) {
          if (event.type === 'snapshot') {
            yield {
              type: 'snapshot',
              snapshot: {
                ...event.snapshot,
                has_more: event.snapshot.has_more || track.hasMoreHistory,
              },
            }
          } else {
            yield event
          }
        }
      },
    })
  }

  // ── Turn Input, Controls, Selections, Commands, Interactions ────────────

  async send(
    params: {
      session_id: ID
      slot_id?: ID
      client_msg_id: string
      parts: ContentPart[]
      command?: CommandInvocation
      delivery?: 'auto' | 'steer' | 'queue'
    },
    ctx: CallOptions,
  ): Promise<SendResult> {
    if (!params.client_msg_id) {
      throw new AapError('invalid_argument', 'client_msg_id is required')
    }
    const delivery = params.delivery ?? 'auto'
    if (delivery !== 'auto' && delivery !== 'steer' && delivery !== 'queue') {
      throw new AapError('invalid_argument', `Invalid delivery mode '${String(delivery)}'`)
    }
    if (params.slot_id) {
      return this.sendToSlot({ ...params, slot_id: params.slot_id, delivery }, ctx)
    }

    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    const inflightKey = `${params.session_id}\0${params.client_msg_id}`
    const existingInFlight = this.sendInFlight.get(inflightKey)
    if (existingInFlight) return existingInFlight

    const task = this.engine.deduplicateSend(params.session_id, params.client_msg_id, async () => {
      const catalog = await this.host.catalog()
      const currentModel = await this.currentSessionModel(params.session_id, catalog)
      const signal = callSignal(ctx.signal)
      const content = await convertPartsToDsh(params.parts, params.command, {
        host: this.host,
        sessionId: params.session_id,
        model: currentModel,
        signal,
      })

      const live = this.host.live(params.session_id)
      const sessionStatus = this.engine.getSession(params.session_id).status
      const running = live?.status === 'running' || sessionStatus === 'running' || sessionStatus === 'waiting_interaction'
      if (delivery === 'steer' && !running) {
        throw new AapError('unsupported_capability', 'Cannot steer when no turn is running')
      }

      const mode: 'queue' | 'steer' = delivery === 'steer' ? 'steer' : 'queue'
      if (params.command && running && mode === 'queue') {
        track.projector.rememberPendingCommand(params.client_msg_id, params.command)
      }

      try {
        await this.host.controller.prompt({
          requestId: params.client_msg_id as never,
          sessionId: params.session_id as SessionId,
          mode,
          content,
        }, signal)
      } catch (error) {
        throw mapDshPromptError(error)
      }

      if (mode === 'steer') {
        const { turnId, itemId } = track.recordOptimisticUserMessage(
          params.client_msg_id,
          params.parts,
          params.command,
          true,
        )
        return { outcome: 'steered', turn_id: turnId, item_id: itemId }
      }

      if (running) {
        const queueId = this.findDshQueueId(params.session_id, params.client_msg_id)
        if (queueId) {
          return { outcome: 'queued', queue_id: queueId }
        }
        // If the previous turn finished right during prompt admission, DSH immediately started a new turn.
      }

      const { turnId, itemId } = track.recordOptimisticUserMessage(
        params.client_msg_id,
        params.parts,
        params.command,
        false,
      )
      this.engine.setSessionStatus(params.session_id, 'running')
      await this.refreshSessionMeta(params.session_id)
      return { outcome: 'started', turn_id: turnId, item_id: itemId }
    })

    this.sendInFlight.set(inflightKey, task)
    try {
      return await task
    } finally {
      if (this.sendInFlight.get(inflightKey) === task) {
        this.sendInFlight.delete(inflightKey)
      }
    }
  }

  async cancelQueued(params: { session_id: ID, queue_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    try {
      await this.host.controller.updateQueue({
        sessionId: params.session_id as SessionId,
        itemId: params.queue_id as never,
        action: { kind: 'remove' },
      })
    } catch (error) {
      throw mapDshQueueError(error, params.queue_id)
    }
    return { ok: true }
  }

  async promoteQueued(
    params: { session_id: ID, queue_id: ID, mode: 'steer' | 'interrupt_and_send' },
    ctx: CallOptions,
  ): Promise<SendResult> {
    if (params.mode !== 'steer' && params.mode !== 'interrupt_and_send') {
      throw new AapError('invalid_argument', `Invalid promote mode '${String(params.mode)}'`)
    }
    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    const queued = this.findQueuedMessage(params.session_id, params.queue_id)
    if (!queued) {
      throw new AapError('not_found', `Queued message '${params.queue_id}' not found`)
    }

    if (params.mode === 'steer') {
      try {
        await this.host.controller.updateQueue({
          sessionId: params.session_id as SessionId,
          itemId: params.queue_id as never,
          action: { kind: 'steer' },
        })
      } catch (error) {
        throw mapDshQueueError(error, params.queue_id)
      }
      const cmsg = queued.client_msg_id ?? queued.id
      const { turnId, itemId } = track.recordOptimisticUserMessage(cmsg, queued.parts, queued.command, true)
      return { outcome: 'steered', turn_id: turnId, item_id: itemId }
    }

    try {
      await this.host.controller.updateQueue({
        sessionId: params.session_id as SessionId,
        itemId: params.queue_id as never,
        action: { kind: 'remove' },
      })
    } catch (error) {
      throw mapDshQueueError(error, params.queue_id)
    }
    try {
      await this.host.controller.cancel({ sessionId: params.session_id as SessionId })
    } catch { /* session may already be idle */ }
    await this.host.idle(params.session_id, 5_000)
    const promotedClientMsgId = `${queued.client_msg_id ?? queued.id}:promoted:${randomUUID().slice(0, 8)}`
    return this.send({
      session_id: params.session_id,
      client_msg_id: promotedClientMsgId,
      parts: queued.parts,
      ...(queued.command ? { command: queued.command } : {}),
      delivery: 'auto',
    }, ctx)
  }

  async interrupt(params: { session_id: ID, slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    if (params.slot_id) {
      if (params.slot_id.startsWith(JOB_SLOT_PREFIX)) {
        const jobMeta = this.jobSlots.get(jobSlotKey(params.session_id, params.slot_id))
        if (!jobMeta) {
          throw new AapError('not_found', `Slot '${params.slot_id}' not found in session '${params.session_id}'`)
        }
        if (!jobMeta.live) {
          throw new AapError('unsupported_capability', `Background job slot '${params.slot_id}' is already settled`)
        }
        const jobs = this.host.jobs()
        if (!jobs) {
          throw new AapError('unsupported_capability', 'DSH background job runtime is unavailable')
        }
        try {
          jobs.kill(jobMeta.jobId, params.session_id, 'cancelled by the user')
        } catch (error) {
          const message = hostMessage(error)
          if (/unknown job|belongs to another session/iu.test(message)) {
            return { ok: true }
          }
          throw new AapError('internal', message)
        }
        return { ok: true }
      }
      const meta = this.subagentSlots.get(params.slot_id)
      if (!meta || meta.rootSessionId !== params.session_id) {
        if (params.slot_id === TODO_SLOT_ID || params.slot_id === PLAN_SLOT_ID) {
          throw new AapError('unsupported_capability', `Slot '${params.slot_id}' does not support interrupt`)
        }
        throw new AapError('not_found', `Slot '${params.slot_id}' not found in session '${params.session_id}'`)
      }
      const subagents = this.host.ctx.get('subagents')
      if (!subagents) {
        throw new AapError('unsupported_capability', 'DSH subagent runtime is unavailable')
      }
      try {
        subagents.interruptByUser(params.slot_id as SessionId)
      } catch (error) {
        throw new AapError('internal', hostMessage(error))
      }
      return { ok: true }
    }
    try {
      await this.host.controller.cancel({ sessionId: params.session_id as SessionId })
    } catch (error) {
      const code = record(error).code
      if (code === 'session/not-found') return { ok: true }
      throw new AapError('internal', hostMessage(error))
    }
    return { ok: true }
  }

  async setSelections(
    params: { session_id: ID, values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    for (const key of Object.keys(params.values)) {
      if (!KNOWN_SELECTION_IDS.has(key)) {
        throw new AapError('invalid_argument', `Unknown selection '${key}'`)
      }
    }
    const agent = await this.host.agent(params.session_id)
    const catalog = await this.host.catalog()
    const projValues = await this.readProjections(params.session_id)
    let currentModel: ModelSelection | undefined = await this.currentSessionModel(params.session_id, catalog, projValues)

    if (OPTION.preset in params.values) {
      const raw = params.values[OPTION.preset]
      const presets = this.host.ctx.get('agentPresets')
      if (typeof raw !== 'string' || !presets) {
        throw new AapError('invalid_argument', 'Agent preset selection is unavailable or invalid')
      }
      const presetLocked = typeof projValues.agentPresetSelectable === 'boolean'
        ? !projValues.agentPresetSelectable
        : this.engine.getTurns(params.session_id).length > 0
      if (presetLocked) {
        throw new AapError('invalid_argument', 'Agent 模式只能在发送第一条消息前选择。')
      }
      try {
        await presets.select(agent, raw)
      } catch (error) {
        const code = record(error).code
        if (code === 'agent-preset/locked') {
          throw new AapError('invalid_argument', 'Agent 模式只能在发送第一条消息前选择。')
        }
        throw new AapError('invalid_argument', hostMessage(error))
      }
    }

    if (OPTION.model in params.values) {
      const raw = params.values[OPTION.model]
      const found = typeof raw === 'string' ? findModel(catalog, raw) : undefined
      if (!found) throw new AapError('invalid_argument', 'Unknown model selection')
      const effort = carriedEffort(found.entry, currentModel?.reasoningEffort, found.provider)
      currentModel = { provider: found.provider, model: found.entry.id, ...(effort ? { reasoningEffort: effort } : {}) }
      try {
        await this.host.controller.selectModel({ sessionId: params.session_id as SessionId, ...currentModel })
      } catch (error) {
        throw new AapError('invalid_argument', hostMessage(error))
      }
    }

    if (OPTION.effort in params.values) {
      const raw = params.values[OPTION.effort]
      const efforts = catalogEntry(catalog, currentModel)?.reasoning?.efforts ?? []
      if (!currentModel || typeof raw !== 'string' || (raw !== DEFAULT_EFFORT && !efforts.some(e => e.id === raw))) {
        throw new AapError('invalid_argument', 'Unsupported reasoning effort for current model')
      }
      currentModel = {
        provider: currentModel.provider,
        model: currentModel.model,
        ...(raw === DEFAULT_EFFORT ? {} : { reasoningEffort: raw }),
      }
      try {
        await this.host.controller.selectModel({ sessionId: params.session_id as SessionId, ...currentModel })
      } catch (error) {
        throw new AapError('invalid_argument', hostMessage(error))
      }
    }

    if (OPTION.permission in params.values) {
      const raw = params.values[OPTION.permission]
      const permissions = this.host.ctx.get('permissionPresets')
      if (typeof raw !== 'string' || !permissions || !this.host.permissionChoices().some(c => c.id === raw)) {
        throw new AapError('invalid_argument', 'Unknown permission preset')
      }
      if (this.host.currentPermission(agent) !== raw) {
        const commands = this.host.ctx.get('commands')
        if (commands?.find(agent, 'permission')) {
          const execution = await commands.execute(agent, `/permission ${raw}`, [], callSignal(ctx.signal))
          if (execution?.result.kind !== 'success') {
            throw new AapError('internal', execution?.result.text ?? 'Failed to apply permission preset')
          }
        } else {
          permissions.set(agent.session, raw)
        }
      }
    }

    if (OPTION.plan in params.values) {
      const active = switchValue(params.values[OPTION.plan])
      const plan = this.host.planMode(agent)
      if (active === undefined || !plan) {
        throw new AapError('invalid_argument', 'Plan mode is unavailable or invalid value')
      }
      plan.set(agent, active)
      await this.host.ctx.get('sessions')?.flush(agent.session)
    }

    if (OPTION.team in params.values) {
      const active = switchValue(params.values[OPTION.team])
      const team = this.host.agentTeams()
      if (active === undefined || !team) {
        throw new AapError('invalid_argument', 'Agent team mode is unavailable or invalid value')
      }
      await team.setEnabled(agent, active, ctx.signal)
    }

    await this.refreshSessionMeta(params.session_id)
    return { selections: this.engine.getSession(params.session_id).selections }
  }

  async runCommand(
    params: { session_id: ID, command_id: string, args?: string },
    ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const agent = await this.host.agent(params.session_id)
    const registry = this.host.ctx.get('commands')
    const found = registry?.find(agent, params.command_id)
    if (!found) {
      const session = this.engine.getSession(params.session_id)
      const turnCmd = session.commands.find(c => (c.id === params.command_id || c.name === params.command_id) && c.execution === 'turn')
      if (turnCmd) {
        throw new AapError(
          'invalid_argument',
          `Command '${params.command_id}' has execution='turn' and must be sent via sessions.send`,
        )
      }
      throw new AapError('not_found', `Command '${params.command_id}' not found`)
    }
    const line = params.args?.trim() ? `/${found.name} ${params.args.trim()}` : `/${found.name}`
    const signal = callSignal(ctx.signal)
    let execution: Awaited<ReturnType<NonNullable<typeof registry>['execute']>>
    try {
      execution = await registry!.execute(agent, line, [], signal)
    } catch (error) {
      if (signal.aborted) throw new AapError('cancelled', 'Command cancelled')
      throw new AapError('internal', hostMessage(error))
    }
    if (signal.aborted) {
      throw new AapError('cancelled', execution?.result.text ?? 'Command cancelled')
    }
    if (execution?.result.kind === 'error') {
      throw new AapError('invalid_argument', execution.result.text)
    }
    const notice = execution?.result.kind === 'success' ? execution.result.text : undefined
    return notice ? { notice } : {}
  }

  async interact(
    params: { session_id: ID, interaction_id: ID, action_id: string, input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const entry = this.pendingInteractions.get(params.interaction_id)
    if (!entry || entry.sessionId !== params.session_id) {
      // Delegate to engine.closeInteraction so previously closed IDs reliably throw `interaction_closed`
      // and unknown IDs throw `not_found`.
      this.engine.closeInteraction(params.session_id, params.interaction_id)
      return { resolved: true }
    }

    // Validate and convert input before closing, so invalid inputs leave the interaction open.
    const outcome = entry.resolve(params.action_id, params.input)

    // Atomically close in the engine first (synchronous): first responder wins; concurrent
    // callers immediately receive `interaction_closed` (Invariant #3).
    this.engine.closeInteraction(params.session_id, params.interaction_id)
    this.pendingInteractions.delete(params.interaction_id)

    const settled = await entry.event.settle(outcome)
    void this.refreshSessionMeta(params.session_id)
    if (!settled) {
      throw new AapError('interaction_closed', `Interaction '${params.interaction_id}' was already settled elsewhere`)
    }
    return { resolved: true }
  }

  // ── On-demand Commands & Slots ─────────────────────────────────────────

  async getCommands(params: { session_id: ID }, ctx: CallOptions): Promise<{ commands: Command[] }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    return { commands: this.engine.getCommands(params.session_id) }
  }

  async getSlots(params: { session_id: ID, kinds?: SlotKind[] }, ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    return { slots: this.engine.getSlots(params.session_id, params.kinds) }
  }

  watchSlots(params: { session_id: ID, kinds?: SlotKind[] }, ctx: CallOptions): AsyncIterable<SlotsWatchEvent> {
    const self = this
    const signal = this.watchSignal(ctx.signal)
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<SlotsWatchEvent> {
        await self.ensureTrackReady(params.session_id, signal)
        yield* self.engine.watchSlots(params.session_id, params.kinds, signal)
      },
    })
  }

  // ── Slots (Subagent timeline, Todo checklist, Plan document) ───────────

  async getSlot(params: { session_id: ID, slot_id: ID, max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
      throw new AapError('invalid_argument', 'max_turns must be a positive integer')
    }
    await this.ensureTrackReady(params.session_id, ctx.signal)
    if (params.slot_id.startsWith(JOB_SLOT_PREFIX)) {
      const jobMeta = this.jobSlots.get(jobSlotKey(params.session_id, params.slot_id))
      if (jobMeta?.live) this.drainJobOutput(jobMeta)
      return this.engine.getSlotSnapshot(params.session_id, params.slot_id, maxTurns)
    }
    const subTrack = await this.ensureSubagentTrackReady(params.session_id, params.slot_id, maxTurns)
    if (subTrack && this.engine.getTurns(params.session_id, params.slot_id).length < maxTurns && subTrack.hasMoreHistory) {
      await subTrack.ensureHistoryBefore(undefined, maxTurns)
    }
    const snap = this.engine.getSlotSnapshot(params.session_id, params.slot_id, maxTurns)
    if (snap.kind === 'timeline' && subTrack) {
      return { ...snap, has_more: snap.has_more || subTrack.hasMoreHistory }
    }
    return snap
  }

  watchSlot(params: { session_id: ID, slot_id: ID, max_turns?: number }, ctx: CallOptions): AsyncIterable<SlotWatchEvent> {
    const self = this
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    const signal = this.watchSignal(ctx.signal)
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<SlotWatchEvent> {
        await self.ensureTrackReady(params.session_id, signal)
        if (params.slot_id.startsWith(JOB_SLOT_PREFIX)) {
          const jobMeta = self.jobSlots.get(jobSlotKey(params.session_id, params.slot_id))
          if (jobMeta) {
            jobMeta.watchers++
            if (jobMeta.live) self.drainJobOutput(jobMeta)
          }
          try {
            yield* self.engine.watchSlot(params.session_id, params.slot_id, maxTurns, signal)
          } finally {
            if (jobMeta) {
              jobMeta.watchers = Math.max(0, jobMeta.watchers - 1)
              if (jobMeta.watchers === 0 && jobMeta.flushTimer) {
                clearTimeout(jobMeta.flushTimer)
                jobMeta.flushTimer = undefined
              }
            }
          }
          return
        }
        const subTrack = await self.ensureSubagentTrackReady(params.session_id, params.slot_id, maxTurns)
        if (subTrack && self.engine.getTurns(params.session_id, params.slot_id).length < maxTurns && subTrack.hasMoreHistory) {
          await subTrack.ensureHistoryBefore(undefined, maxTurns)
        }
        for await (const ev of self.engine.watchSlot(params.session_id, params.slot_id, maxTurns, signal)) {
          if (ev.type === 'slot_snapshot' && ev.snapshot.kind === 'timeline' && subTrack) {
            yield {
              type: 'slot_snapshot',
              snapshot: {
                ...ev.snapshot,
                has_more: ev.snapshot.has_more || subTrack.hasMoreHistory,
              },
            }
          } else {
            yield ev
          }
        }
      },
    })
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private assertAgent(agent: string | undefined): void {
    if (agent !== undefined && agent !== DSH_AGENT_ID) {
      throw new AapError('not_found', `Agent '${agent}' not found`)
    }
  }

  private agentRef() {
    return {
      id: DSH_AGENT_ID,
      title: DSH_AGENT_TITLE,
      ...(this.options.runtimeVersion ? { version: this.options.runtimeVersion } : {}),
    }
  }

  private syncAgentDescriptor(hasModel = true): void {
    const descriptor: AgentDescriptor = {
      id: DSH_AGENT_ID,
      title: DSH_AGENT_TITLE,
      ...(this.options.runtimeVersion ? { version: this.options.runtimeVersion } : {}),
      protocol_version: AAP_PROTOCOL_VERSION,
      status: hasModel ? 'ready' : 'unauthenticated',
      auth: {
        status: hasModel ? 'authenticated' : 'unauthenticated',
        methods: hasModel ? [] : [{
          id: 'dsh-settings',
          kind: 'external_cli',
          label: '在 DeepSeek Harness 中配置模型凭据',
          command_hint: '打开 DeepSeek Harness → 设置 → 模型 配置提供商凭据',
        }],
      },
      capabilities: buildAgentCapabilities(hasModel),
      ext: {
        ...(this.options.bridgeVersion ? { 'dsh/bridge_version': this.options.bridgeVersion } : {}),
        'dsh/interactions_approvals': this.hub.available.approvals,
        'dsh/interactions_questions': this.hub.available.questions,
      },
    }
    this.engine.upsertAgent(descriptor)
  }

  private async refreshAgentDescriptor(): Promise<void> {
    const catalog = await this.host.catalog()
    const hasModel = Boolean(this.host.defaultModel() || catalog?.groups.some(g => g.models.length > 0))
    this.syncAgentDescriptor(hasModel)
  }

  private hasImageAttachments(): boolean {
    const types = this.host.ctx.get('attachments')?.imageLimits?.mediaTypes ?? []
    return types.length > 0
  }

  private async modelAcceptsImage(route: { provider: string, model: string } | undefined, signal?: AbortSignal): Promise<boolean> {
    if (!route || !this.hasImageAttachments()) return false
    const info = await this.host.imageInput(route, signal ?? AbortSignal.timeout(5_000))
    return info?.accepted === true
  }

  private async doCreateSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const cwd = params.cwd ? resolve(params.cwd) : process.cwd()
    if (!isAbsolute(cwd)) {
      throw new AapError('invalid_argument', 'cwd must be an absolute path')
    }
    const workspace = await this.host.workspaces.create(cwd)
    const presetDraft = typeof params.selections?.[OPTION.preset] === 'string'
      ? params.selections[OPTION.preset] as string
      : undefined
    const preset = presetDraft ?? await this.host.initialPreset()
    const created = await this.host.controller.create({
      workspaceId: workspace.id,
      ...(preset ? { agentPreset: preset } : {}),
    })
    const sessionId = created.sessionId

    if (params.title?.trim() && this.host.canRename) {
      await this.host.rename(sessionId, params.title.trim()).catch(() => undefined)
    }

    await this.ensureTrackReady(sessionId, ctx.signal)

    if (params.selections) {
      const rest: Record<string, SelectionValue> = {}
      for (const [k, v] of Object.entries(params.selections)) {
        if (k !== OPTION.preset) rest[k] = v
      }
      if (Object.keys(rest).length > 0) {
        await this.setSelections({ session_id: sessionId, values: rest }, ctx)
      }
    }

    let sendResult: SendResult | undefined
    if (params.initial_send) {
      sendResult = await this.send({
        session_id: sessionId,
        client_msg_id: params.initial_send.client_msg_id,
        parts: params.initial_send.parts,
        ...(params.initial_send.command ? { command: params.initial_send.command } : {}),
        delivery: 'auto',
      }, ctx)
    }

    return {
      session: this.engine.getSession(sessionId),
      ...(sendResult ? { send_result: sendResult } : {}),
    }
  }

  private async syncSessionListFromDsh(signal?: AbortSignal): Promise<void> {
    const [{ items }, catalog] = await Promise.all([
      this.host.controller.list({}, callSignal(signal)),
      this.host.catalog(),
    ])
    const archived = this.host.workspaces.archivedSessionIds
    const wsIds = workspaceSessionIds(this.host.workspaces)
    const liveIds = new Set<string>()
    for (const item of items) {
      if (!listableSession(item, archived, wsIds)) continue
      liveIds.add(item.sessionId)
      await this.upsertSessionFromSummary(item, catalog, signal)
    }
    for (const existing of this.engine.listSessions({ agent: DSH_AGENT_ID })) {
      if (!liveIds.has(existing.id) && (archived.includes(existing.id as SessionId) || !wsIds.has(existing.id))) {
        this.removeSession(existing.id)
      }
    }
  }

  private async upsertSessionFromSummary(
    summary: SessionSummary,
    catalog: ModelCatalog | undefined,
    signal?: AbortSignal,
  ): Promise<Session> {
    const id = summary.sessionId
    const now = isoInstant(summary.updatedAt)
    const rawTitle = summary.projections?.values.title
    const title = typeof rawTitle === 'string' && rawTitle ? rawTitle : '新对话'
    const status: Session['status'] = summary.running ? 'running' : 'idle'
    const projectedUsage = parseContextPressureProjection(record(summary.projections?.values).contextPressure)

    if (this.engine.hasSession(id)) {
      return this.engine.updateSession(id, current => {
        const usage = projectedUsage ? mergeUsageSummary(current.usage, projectedUsage) : current.usage
        const nextStatus = current.pending_interaction_count && current.pending_interaction_count > 0 ? 'waiting_interaction' : status
        return {
          ...current,
          title: title !== '新对话' ? title : current.title,
          ...(summary.cwd ? { cwd: summary.cwd } : {}),
          status: nextStatus,
          updated_at: now,
          // Archive availability follows the turn: DSH refuses to archive a session that is still working.
          ...(nextStatus === current.status ? {} : { actions: buildSessionActions(nextStatus) }),
          ...(usage ? { usage } : {}),
        }
      })
    }

    const locale = this.host.locale()
    const model = this.host.defaultModel() ?? catalog?.default
    const modelAcceptsImage = await this.modelAcceptsImage(model, signal)
    const permissionChoices = this.host.permissionChoices(locale)
    const defaultPermission = this.host.defaultPermission() ?? permissionChoices[0]?.id
    const selections = buildSelections({
      locale,
      catalog,
      model,
      ...(permissionChoices.length && defaultPermission
        ? { permission: { choices: permissionChoices, current: defaultPermission } }
        : {}),
    })
    const initialUsage = projectedUsage ? mergeUsageSummary(undefined, projectedUsage) : undefined

    const session: Session = {
      id,
      agent: this.agentRef(),
      native_session_id: id,
      title,
      ...(summary.cwd ? { cwd: summary.cwd } : {}),
      status,
      turn_count: 0,
      pending_interaction_count: 0,
      created_at: now,
      updated_at: now,
      capabilities: buildSessionCapabilities({
        status,
        canRename: this.host.canRename,
        hasAttachments: this.hasImageAttachments(),
        modelAcceptsImage,
        hasFileUpload: Boolean(this.host.ctx.get('fileUploads')),
      }),
      selections,
      commands: [],
      actions: buildSessionActions(status),
      ...(initialUsage ? { usage: initialUsage } : {}),
    }
    return this.engine.registerSession(session, { epoch: 'epoch_1', load: { state: 'loading' } })
  }

  private async ensureSessionRegistered(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (this.engine.hasSession(sessionId)) return
    const { items } = await this.host.controller.list({}, callSignal(signal))
    const archived = this.host.workspaces.archivedSessionIds
    const wsIds = workspaceSessionIds(this.host.workspaces)
    const found = items.find(item => item.sessionId === sessionId && listableSession(item, archived, wsIds))
    if (!found) throw new AapError('not_found', `Session '${sessionId}' not found`)
    const catalog = await this.host.catalog()
    await this.upsertSessionFromSummary(found, catalog, signal)
  }

  private async ensureTrackReady(sessionId: string, signal?: AbortSignal, minTurns?: number): Promise<DshSessionTrack> {
    if (!this.engine.hasSession(sessionId)) {
      // Allow opening a freshly created session even if it is still marked blank in DSH's list.
      const { items } = await this.host.controller.list({}, callSignal(signal))
      const archived = this.host.workspaces.archivedSessionIds
      const wsIds = workspaceSessionIds(this.host.workspaces)
      const found = items.find(item =>
        item.sessionId === sessionId
        && item.origin !== 'subagent'
        && item.origin !== 'side'
        && (item.parentSessionId === undefined || item.origin === 'rewind')
        && !archived.includes(item.sessionId)
        && wsIds.has(item.sessionId),
      )
      if (!found) {
        throw new AapError('not_found', `Session '${sessionId}' not found`)
      }
      const catalog = await this.host.catalog()
      await this.upsertSessionFromSummary(found, catalog, signal)
    }

    let track = this.tracks.get(sessionId)
    if (!track) {
      track = new DshSessionTrack(sessionId, this.host, this.engine, this.log, {
        refreshSessionMeta: id => this.refreshSessionMeta(id),
        isStreamOptimizationEnabled: () => this.streamOptimizationEnabled,
        onTodosUpdated: (id, entries) => this.handleTodosUpdated(id, entries),
        onPlanUpdated: (id, plan) => this.handlePlanUpdated(id, plan),
        onSubagentsDiscovered: (id, entries) => this.handleSubagentsDiscovered(id, entries),
        onSubagentToolLinked: (id, link) => this.handleSubagentToolLinked(id, link),
        onHistoricalJobsDiscovered: (id, jobs) => this.handleHistoricalJobsDiscovered(id, jobs),
        onSessionDeleted: id => this.removeSession(id),
      })
      this.tracks.set(sessionId, track)
      this.options.onActivityChanged?.()
    }
    await track.ensureReady(minTurns)
    this.ensureJobsSubscribed()
    this.syncSessionJobs(sessionId)
    void this.syncSubagentDescendants(sessionId, signal)
    const hadWaiting = this.hub.redeliverIfWaiting(sessionId)
    if (hadWaiting && this.engine.getInteractions(sessionId).length === 0) {
      const deadline = Date.now() + 400
      while (Date.now() < deadline && this.engine.getInteractions(sessionId).length === 0 && this.hub.hasWaiting(sessionId)) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    }
    await this.refreshSessionMeta(sessionId)
    return track
  }

  private async readProjections(sessionId: string): Promise<Record<string, unknown>> {
    try {
      const proj = await this.host.controller.projections(
        { sessionId: sessionId as SessionId },
        NEVER_ABORTED,
      )
      return record(proj?.values)
    } catch (error) {
      this.log.debug('agent-bridge/aap: session projections unavailable', error)
      return {}
    }
  }

  private async currentSessionModel(
    sessionId: string,
    catalog: ModelCatalog | undefined,
    projValues?: Record<string, unknown>,
  ): Promise<ModelSelection | undefined> {
    const values = projValues ?? await this.readProjections(sessionId)
    const modelSel = record(values.modelSelection)
    const next = record(modelSel.next)
    const lastUsed = record(modelSel.lastUsed)
    const picked = typeof next.provider === 'string' && typeof next.model === 'string'
      ? next
      : typeof lastUsed.provider === 'string' && typeof lastUsed.model === 'string'
        ? lastUsed
        : undefined
    if (picked) {
      return {
        provider: picked.provider as string,
        model: picked.model as string,
        ...(typeof picked.reasoningEffort === 'string' ? { reasoningEffort: picked.reasoningEffort } : {}),
      }
    }
    return this.host.defaultModel() ?? catalog?.default
  }

  private async refreshSessionMeta(sessionId: string): Promise<void> {
    if (!this.engine.hasSession(sessionId)) return
    const current = this.engine.getSession(sessionId)
    const live = this.host.live(sessionId)
    const locale = this.host.locale()
    const [catalog, presetChoices, hostCommands, projValues] = await Promise.all([
      this.host.catalog(),
      this.host.presetChoices(locale),
      this.host.commands(live, current.cwd ?? process.cwd()),
      this.readProjections(sessionId),
    ])
    const model = await this.currentSessionModel(sessionId, catalog, projValues)
    const permissionChoices = this.host.permissionChoices(locale)
    const projectedPermission = record(projValues.permissions).currentValue
    const currentPermission = this.host.currentPermission(live)
      ?? (typeof projectedPermission === 'string' && projectedPermission ? projectedPermission : undefined)
      ?? this.host.defaultPermission()
      ?? permissionChoices[0]?.id
    const planService = live ? this.host.planMode(live) : undefined
    const teamService = this.host.agentTeams()
    const sessionPreset = live ? this.host.ctx.get('agentPresets')?.presetForSession(live.session) ?? undefined : undefined
    const projectedPreset = typeof projValues.agentPreset === 'string' && projValues.agentPreset ? projValues.agentPreset : undefined
    const currentPreset = sessionPreset ?? projectedPreset ?? this.host.defaultPreset() ?? presetChoices[0]?.id
    const projectedTeam = record(projValues.agentTeam).enabled
    const teamActive = live && teamService
      ? teamService.isEnabled(live)
      : (typeof projectedTeam === 'boolean' ? projectedTeam : false)
    const presetLocked = typeof projValues.agentPresetSelectable === 'boolean'
      ? !projValues.agentPresetSelectable
      : this.engine.getTurns(sessionId).length > 0

    const selectionState: AapSelectionState = {
      locale,
      catalog,
      model,
      ...(permissionChoices.length && currentPermission
        ? { permission: { choices: permissionChoices, current: currentPermission } }
        : {}),
      ...(presetChoices.length && currentPreset
        ? { preset: { choices: presetChoices, current: currentPreset, locked: presetLocked } }
        : {}),
      ...(planService && live ? { plan: { active: planService.get(live).active } } : {}),
      ...(teamService ? { team: { active: teamActive } } : {}),
    }

    const modelAcceptsImage = await this.modelAcceptsImage(model)
    const capabilities = buildSessionCapabilities({
      status: current.status,
      canRename: this.host.canRename,
      hasAttachments: this.hasImageAttachments(),
      modelAcceptsImage,
      hasFileUpload: Boolean(this.host.ctx.get('fileUploads')),
    })

    const projPressure = parseContextPressureProjection(projValues.contextPressure)
    const liveUsage = this.host.usage?.(sessionId, undefined)
    const catalogItem = catalogEntry(catalog, model)
    const rawCatalogWindow = record(record(catalogItem).context).contextWindow ?? record(catalogItem).contextWindow
    const catalogWindow = typeof rawCatalogWindow === 'number' && Number.isFinite(rawCatalogWindow) && rawCatalogWindow > 0
      ? rawCatalogWindow
      : undefined
    const contextUsed = liveUsage?.used ?? projPressure?.used
    let contextSize = liveUsage?.size ?? projPressure?.size ?? catalogWindow
    if (contextSize === undefined && model) {
      contextSize = await this.host.modelContextWindow?.(model)
    }

    this.engine.updateSession(sessionId, latest => {
      const usage = mergeUsageSummary(latest.usage, { used: contextUsed, size: contextSize })
      return {
        ...latest,
        capabilities,
        selections: buildSelections(selectionState),
        commands: buildCommands(hostCommands),
        ...(usage ? { usage } : {}),
      }
    })
  }

  private async sendToSlot(
    params: {
      session_id: ID
      slot_id: ID
      client_msg_id: string
      parts: ContentPart[]
      command?: CommandInvocation
      delivery: 'auto' | 'steer' | 'queue'
    },
    ctx: CallOptions,
  ): Promise<SendResult> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const meta = this.subagentSlots.get(params.slot_id)
    if (!meta || meta.rootSessionId !== params.session_id) {
      if (params.slot_id === TODO_SLOT_ID || params.slot_id === PLAN_SLOT_ID || params.slot_id.startsWith(JOB_SLOT_PREFIX)) {
        throw new AapError('unsupported_capability', `Slot '${params.slot_id}' does not accept messages`)
      }
      throw new AapError('not_found', `Slot '${params.slot_id}' not found in session '${params.session_id}'`)
    }
    if (meta.mode !== 'continuable') {
      throw new AapError('unsupported_capability', `Subagent slot '${params.slot_id}' (${meta.mode}) does not accept direct messages`)
    }
    const subagents = this.host.ctx.get('subagents')
    if (!subagents) {
      throw new AapError('unsupported_capability', 'DSH subagent runtime is unavailable')
    }

    const dedupKey = `slot:${params.slot_id}:${params.client_msg_id}`
    const inflightKey = `${params.session_id}\0${dedupKey}`
    const existingInFlight = this.sendInFlight.get(inflightKey)
    if (existingInFlight) return existingInFlight

    const task = this.engine.deduplicateSend(params.session_id, dedupKey, async () => {
      const catalog = await this.host.catalog()
      const currentModel = await this.currentSessionModel(params.slot_id, catalog)
      const signal = callSignal(ctx.signal)
      const dshParts = await convertPartsToDsh(params.parts, params.command, {
        host: this.host,
        sessionId: params.slot_id,
        model: currentModel,
        signal,
      })
      const content = dshParts.filter((p): p is Exclude<typeof p, { type: 'file' }> => p.type !== 'file')
      if (content.length !== dshParts.length) {
        throw new AapError('unsupported_capability', 'DSH subagent direct prompts do not accept uploaded file receipts')
      }

      const live = this.host.live(params.slot_id)
      const running = live?.status === 'running' || meta.status === 'running' || meta.status === 'waiting_interaction'
      if (params.delivery === 'steer' && !running) {
        throw new AapError('unsupported_capability', 'Cannot steer a subagent slot when no turn is running')
      }
      const mode: 'queue' | 'steer' = params.delivery === 'steer' ? 'steer' : 'queue'

      let receipt: { messageId: string }
      try {
        receipt = await subagents.prompt({
          requestId: params.client_msg_id as never,
          childSessionId: params.slot_id as SessionId,
          delivery: mode,
          content,
        }, signal)
      } catch (error) {
        const code = record(error).code
        const msg = hostMessage(error)
        if (code === 'subagent/not-resumable' || code === 'subagent/delivery-unavailable') {
          throw new AapError('unsupported_capability', msg)
        }
        if (code === 'subagent/attachment-invalid' || code === 'gateway/bad-request') {
          throw new AapError('invalid_argument', msg)
        }
        throw new AapError('internal', msg)
      }

      if (mode === 'steer') {
        const projected = meta.track?.recordOptimisticUserMessage(params.client_msg_id, params.parts, params.command, true)
        return {
          outcome: 'steered',
          turn_id: projected?.turnId ?? meta.track?.activeTurnId() ?? 'turn:1',
          item_id: projected?.itemId ?? `user:cmsg:${params.client_msg_id}`,
        }
      }
      if (running) {
        return { outcome: 'queued', queue_id: receipt.messageId }
      }
      meta.status = 'running'
      this.upsertSubagentSlotSummary(meta)
      const projected = meta.track?.recordOptimisticUserMessage(params.client_msg_id, params.parts, params.command, false)
      return {
        outcome: 'started',
        turn_id: projected?.turnId ?? 'turn:1',
        item_id: projected?.itemId ?? `user:cmsg:${params.client_msg_id}`,
      }
    })

    this.sendInFlight.set(inflightKey, task)
    try {
      return await task
    } finally {
      if (this.sendInFlight.get(inflightKey) === task) {
        this.sendInFlight.delete(inflightKey)
      }
    }
  }

  private handleTodosUpdated(sessionId: string, entries: ChecklistEntry[]): void {
    if (!this.engine.hasSession(sessionId)) return
    if (entries.length === 0) {
      this.engine.deleteSlot(sessionId, TODO_SLOT_ID)
      return
    }
    const completed = entries.filter(e => e.status === 'completed').length
    const inProgress = entries.some(e => e.status === 'in_progress')
    const status: SlotSummary['status'] = completed === entries.length
      ? 'completed'
      : inProgress
        ? 'running'
        : 'ready'
    this.engine.upsertChecklistSlot(sessionId, {
      id: TODO_SLOT_ID,
      kind: 'checklist',
      role: 'todo',
      title: '任务清单',
      status,
      summary: `${completed}/${entries.length} 已完成`,
      updated_at: new Date().toISOString(),
    }, entries)
  }

  private handlePlanUpdated(sessionId: string, plan: PlanDocumentUpdate): void {
    if (!this.engine.hasSession(sessionId)) return
    this.engine.upsertDocumentSlot(sessionId, {
      id: PLAN_SLOT_ID,
      kind: 'document',
      role: 'plan',
      title: plan.title,
      status: plan.status,
      ...(plan.turnId ? { parent_turn_id: plan.turnId } : {}),
      ...(plan.itemId ? { parent_item_id: plan.itemId } : {}),
      updated_at: new Date().toISOString(),
    }, 'text/markdown', plan.content)
  }

  private async handleLocaleUpdated(): Promise<void> {
    if (this.closed) return
    await this.refreshAgentDescriptor().catch(() => undefined)
    for (const sessionId of [...this.tracks.keys()]) {
      if (this.closed) break
      await this.refreshSessionMeta(sessionId).catch(() => undefined)
    }
    const locale = this.host.locale()
    const fallbackTitle = selectionLabels(locale).subagentFallback
    for (const meta of this.subagentSlots.values()) {
      if (!meta.label && !meta.name) {
        meta.title = fallbackTitle
        this.upsertSubagentSlotSummary(meta)
      }
    }
    for (const jobMeta of this.jobSlots.values()) {
      this.upsertJobLogSlot(jobMeta)
    }
  }

  private resolveRootForParent(directParentSessionId: string): { rootSessionId: string, depth: number } | undefined {
    if (this.tracks.has(directParentSessionId) && this.engine.hasSession(directParentSessionId)) {
      return { rootSessionId: directParentSessionId, depth: 1 }
    }
    const visited = new Set<string>([directParentSessionId])
    let cursor: string | undefined = directParentSessionId
    let depth = 1
    while (cursor) {
      const sub = this.subagentSlots.get(cursor)
      if (sub) {
        if (this.tracks.has(sub.rootSessionId) && this.engine.hasSession(sub.rootSessionId)) {
          return { rootSessionId: sub.rootSessionId, depth: sub.depth + depth }
        }
        return undefined
      }
      const live = this.host.live(cursor)
      const nextParent = live?.session.header.origin === 'subagent'
        ? live.session.header.parentSession
        : undefined
      if (!nextParent || visited.has(nextParent)) break
      visited.add(nextParent)
      depth++
      if (this.tracks.has(nextParent) && this.engine.hasSession(nextParent)) {
        return { rootSessionId: nextParent, depth }
      }
      cursor = nextParent
    }
    return undefined
  }

  private claimedSubagentParentItems(rootSessionId: string, excludeChildId: string): Set<string> {
    const claimed = new Set<string>()
    const ids = this.sessionSubagentIds.get(rootSessionId)
    if (!ids) return claimed
    for (const childId of ids) {
      if (childId === excludeChildId) continue
      const itemId = this.subagentSlots.get(childId)?.parentItemId
      if (itemId) claimed.add(itemId)
    }
    return claimed
  }

  private attachSubagentToolLink(meta: SubagentSlotMeta): boolean {
    if (meta.depth !== 1) return false
    const track = this.tracks.get(meta.rootSessionId)
    if (!track) return false
    const claimed = this.claimedSubagentParentItems(meta.rootSessionId, meta.childSessionId)
    const found = track.projector.resolveSubagentToolLink(
      { id: meta.childSessionId, name: meta.name, label: meta.label },
      claimed,
    )
    if (!found) return false
    if (meta.parentTurnId === found.turnId && meta.parentItemId === found.itemId) return false
    meta.parentTurnId = found.turnId
    meta.parentItemId = found.itemId
    return true
  }

  private handleSubagentToolLinked(sessionId: string, _link: SubagentToolLink): void {
    const ids = this.sessionSubagentIds.get(sessionId)
    if (!ids) return
    for (const childId of ids) {
      const meta = this.subagentSlots.get(childId)
      if (!meta || meta.depth !== 1) continue
      if (this.attachSubagentToolLink(meta)) {
        this.upsertSubagentSlotSummary(meta)
      }
    }
  }

  private async syncSubagentDescendants(rootSessionId: string, signal?: AbortSignal): Promise<void> {
    if (this.closed || !this.engine.hasSession(rootSessionId)) return
    const descendants = await this.host.listSubagentDescendants(rootSessionId, signal)
    if (this.closed || !this.engine.hasSession(rootSessionId) || descendants.length === 0) return
    const fallbackTitle = selectionLabels(this.host.locale()).subagentFallback
    for (const row of descendants) {
      const existing = this.subagentSlots.get(row.id)
      const live = this.host.live(row.id)
      const label = row.label ?? existing?.label
      const name = row.name ?? existing?.name
      const title = label ?? name ?? existing?.title ?? fallbackTitle
      const status: SlotSummary['status'] = existing?.status === 'waiting_interaction'
        ? 'waiting_interaction'
        : (row.activity === 'running' || live?.status === 'running'
          ? 'running'
          : (existing?.status ?? 'completed'))
      const meta: SubagentSlotMeta = existing ?? {
        rootSessionId,
        directParentSessionId: row.parentId,
        childSessionId: row.id,
        depth: row.depth,
        mode: row.mode,
        title,
        status,
      }
      meta.depth = row.depth
      meta.mode = row.mode !== 'unknown' ? row.mode : meta.mode
      if (label) meta.label = label
      if (name) meta.name = name
      if (row.path) meta.path = row.path
      meta.title = title
      meta.status = status
      this.attachSubagentToolLink(meta)
      this.registerSubagentMeta(meta)
      if (status === 'running') this.hub.redeliverIfWaiting(row.id)
    }
  }

  private handleSubagentsDiscovered(directParentSessionId: string, entries: readonly SubagentCatalogItem[]): void {
    const resolved = this.resolveRootForParent(directParentSessionId)
    if (!resolved) return
    const { rootSessionId, depth } = resolved
    const fallbackTitle = selectionLabels(this.host.locale()).subagentFallback
    for (const entry of entries) {
      const live = this.host.live(entry.id)
      const existing = this.subagentSlots.get(entry.id)
      const label = entry.label ?? existing?.label
      const name = entry.name ?? existing?.name
      const title = label ?? name ?? existing?.title ?? fallbackTitle
      const status: SlotSummary['status'] = existing?.status
        ?? (live?.status === 'running' ? 'running' : 'completed')
      const meta: SubagentSlotMeta = existing ?? {
        rootSessionId,
        directParentSessionId,
        childSessionId: entry.id,
        depth,
        mode: entry.mode,
        title,
        status,
      }
      meta.mode = entry.mode
      meta.depth = depth
      if (label) meta.label = label
      if (name) meta.name = name
      meta.title = title
      this.attachSubagentToolLink(meta)
      this.registerSubagentMeta(meta)
      if (live?.status === 'running') {
        this.hub.redeliverIfWaiting(entry.id)
      }
    }
  }

  private handleSubagentStart(info: SubagentRunInfo): void {
    const resolved = this.resolveRootForParent(info.parentSessionId)
    if (!resolved) return
    const { rootSessionId, depth } = resolved
    const existing = this.subagentSlots.get(info.id)
    const live = this.host.live(info.id)
    const mode: SubagentMode = existing?.mode && existing.mode !== 'unknown'
      ? existing.mode
      : info.local
        ? 'continuable'
        : 'external'
    const fallbackTitle = selectionLabels(this.host.locale()).subagentFallback
    const meta: SubagentSlotMeta = existing ?? {
      rootSessionId,
      directParentSessionId: info.parentSessionId,
      childSessionId: info.id,
      depth,
      mode,
      title: fallbackTitle,
      status: 'running',
    }
    if (meta.mode === 'unknown' && info.local) meta.mode = 'continuable'
    meta.status = 'running'
    this.attachSubagentToolLink(meta)
    this.registerSubagentMeta(meta)
    if (live) this.hub.redeliverIfWaiting(info.id)
  }

  private handleSubagentEnd(info: SubagentRunEndInfo): void {
    const meta = this.subagentSlots.get(info.id)
    if (!meta || !this.engine.hasSession(meta.rootSessionId)) return
    meta.status = subagentStopReasonToStatus(info.stopReason)
    this.upsertSubagentSlotSummary(meta)
  }

  private registerSubagentMeta(meta: SubagentSlotMeta): void {
    this.subagentSlots.set(meta.childSessionId, meta)
    let set = this.sessionSubagentIds.get(meta.rootSessionId)
    if (!set) {
      set = new Set()
      this.sessionSubagentIds.set(meta.rootSessionId, set)
    }
    set.add(meta.childSessionId)
    this.upsertSubagentSlotSummary(meta)
  }

  private upsertSubagentSlotSummary(meta: SubagentSlotMeta): void {
    if (!this.engine.hasSession(meta.rootSessionId)) return
    const running = meta.status === 'running' || meta.status === 'waiting_interaction'
    const continuable = meta.mode === 'continuable'
    const summaryParts: string[] = []
    if (meta.depth > 1 && meta.path) {
      summaryParts.push(meta.path)
    } else if (meta.name && meta.name !== meta.title) {
      summaryParts.push(meta.name)
    }
    if (meta.mode === 'external') {
      summaryParts.push('external')
    }
    const summaryText = summaryParts.length > 0 ? summaryParts.join(' · ') : undefined
    const summary: SlotSummary & { kind: 'timeline' } = {
      id: meta.childSessionId,
      kind: 'timeline',
      role: 'subagent',
      title: meta.title,
      status: meta.status,
      ...(summaryText ? { summary: summaryText } : {}),
      ...(meta.parentTurnId ? { parent_turn_id: meta.parentTurnId } : {}),
      ...(meta.parentItemId ? { parent_item_id: meta.parentItemId } : {}),
      capabilities: {
        interrupt: cap(true, running, running ? undefined : 'slot_not_running'),
        send: continuable ? cap(true, !running, running ? 'turn_running' : undefined) : cap(false),
        steer: continuable ? cap(true, running, running ? undefined : 'no_active_turn') : cap(false),
      },
      updated_at: new Date().toISOString(),
      ext: {
        'dsh/subagent_mode': meta.mode,
        ...(meta.name ? { 'dsh/subagent_name': meta.name } : {}),
        ...(meta.depth > 1 ? { 'dsh/parent_slot_id': meta.directParentSessionId, 'dsh/subagent_depth': meta.depth } : {}),
      },
    }
    this.engine.upsertTimelineSlot(meta.rootSessionId, summary, { epoch: 'epoch_1' })
  }

  private async ensureSubagentTrackReady(
    parentSessionId: string,
    slotId: string,
    minTurns?: number,
  ): Promise<DshSubagentTrack | undefined> {
    const meta = this.subagentSlots.get(slotId)
    if (!meta || meta.rootSessionId !== parentSessionId) return undefined
    if (meta.mode === 'external') return undefined
    if (!meta.track) {
      const localMode: LocalSubagentMode = meta.mode === 'one-shot' || meta.mode === 'continuable'
        ? meta.mode
        : 'unknown'
      meta.track = new DshSubagentTrack(
        meta.rootSessionId,
        meta.directParentSessionId,
        slotId,
        localMode,
        this.host,
        this.engine,
        this.log,
        {
          isStreamOptimizationEnabled: () => this.streamOptimizationEnabled,
          onStatusChanged: (childId, nextStatus) => {
            const current = this.subagentSlots.get(childId)
            if (!current) return
            current.status = nextStatus
            this.upsertSubagentSlotSummary(current)
          },
          onSubagentsDiscovered: (childParentId, entries) => {
            this.handleSubagentsDiscovered(childParentId, entries)
          },
        },
      )
    }
    await meta.track.ensureReady(minTurns)
    return meta.track
  }

  // ── Background Jobs (`ctx.jobs`) -> AAP `log` Slots ────────────────────

  private ensureJobsSubscribed(): void {
    if (this.closed) return
    const jobs = this.host.jobs()
    if (!jobs || jobs === this.subscribedJobs) return
    this.jobsUnsubscribe?.()
    this.subscribedJobs = jobs
    try {
      this.jobsUnsubscribe = jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (!this.closed) this.handleJobEvent(event)
      })
    } catch (error) {
      this.subscribedJobs = undefined
      this.log.debug('agent-bridge/aap: background job event subscription unavailable', error)
    }
  }

  private syncSessionJobs(sessionId: string): void {
    if (this.closed || !this.engine.hasSession(sessionId)) return
    const jobs = this.host.jobs()
    if (!jobs) return
    let visible: DshJobView[]
    try {
      visible = jobs.list(sessionId)
    } catch {
      return
    }
    const visibleSlotIds = new Set<string>()
    for (const view of visible) {
      const sId = jobSlotId(view.id)
      visibleSlotIds.add(sId)
      this.upsertLiveJob(sessionId, view, false)
    }
    const existingIds = this.sessionJobSlotIds.get(sessionId)
    if (existingIds) {
      for (const sId of [...existingIds]) {
        if (visibleSlotIds.has(sId)) continue
        const meta = this.jobSlots.get(jobSlotKey(sessionId, sId))
        if (meta?.live) this.removeJobSlot(sessionId, sId)
      }
    }
  }

  private handleHistoricalJobsDiscovered(sessionId: string, jobs: readonly HistoricalBackgroundJob[]): void {
    if (this.closed || !this.engine.hasSession(sessionId)) return
    for (const job of jobs) {
      const sId = jobSlotId(job.jobId)
      const key = jobSlotKey(sessionId, sId)
      const existing = this.jobSlots.get(key)
      if (existing?.live) {
        if (!existing.parentTurnId && job.turnId) existing.parentTurnId = job.turnId
        if (!existing.parentItemId && job.itemId) existing.parentItemId = job.itemId
        this.upsertJobLogSlot(existing)
        continue
      }
      const view: DshJobView = {
        id: job.jobId,
        kind: job.kind,
        label: job.label,
        owner: sessionId,
        status: job.status === 'running' || job.status === 'stopping' ? 'completed' : job.status,
        ...(job.detail !== undefined ? { detail: job.detail } : {}),
        ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
        startedAt: job.startedAt,
        ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
        output: { total: 0, earliest: 0 },
      }
      const meta: JobSlotMeta = existing ?? {
        sessionId,
        jobId: job.jobId,
        slotId: sId,
        live: false,
        view,
        cursor: 0,
        text: job.detail ?? '',
        truncated: false,
        watchers: 0,
        cooldownUntil: 0,
      }
      meta.view = view
      if (job.turnId) meta.parentTurnId = job.turnId
      if (job.itemId) meta.parentItemId = job.itemId
      if (!meta.text && job.detail) meta.text = job.detail
      this.registerJobMeta(meta)
      this.upsertJobLogSlot(meta)
    }
  }

  private targetSessionsForJobOwner(owner: string | undefined): string[] {
    if (owner) {
      return this.tracks.has(owner) && this.engine.hasSession(owner) ? [owner] : []
    }
    const out: string[] = []
    for (const sid of this.tracks.keys()) {
      if (this.engine.hasSession(sid)) out.push(sid)
    }
    return out
  }

  private handleJobEvent(event: DshJobEvent): void {
    if (event.type === 'output') {
      const sId = jobSlotId(event.id)
      for (const sessionId of this.targetSessionsForJobOwner(event.owner)) {
        const meta = this.jobSlots.get(jobSlotKey(sessionId, sId))
        if (meta?.live && meta.watchers > 0) {
          this.scheduleJobOutputFlush(meta)
        }
      }
      return
    }
    const sId = jobSlotId(event.job.id)
    const targets = this.targetSessionsForJobOwner(event.job.owner)
    if (event.type === 'removed') {
      for (const sessionId of targets) {
        this.removeJobSlot(sessionId, sId)
      }
      return
    }
    for (const sessionId of targets) {
      this.upsertLiveJob(sessionId, event.job, event.type === 'settled')
    }
  }

  private upsertLiveJob(sessionId: string, view: DshJobView, settled: boolean): void {
    if (!this.engine.hasSession(sessionId)) return
    const sId = jobSlotId(view.id)
    const key = jobSlotKey(sessionId, sId)
    let meta = this.jobSlots.get(key)
    if (!meta) {
      const toolLink = this.tracks.get(sessionId)?.projector.findJobToolCall(view.id)
      meta = {
        sessionId,
        jobId: view.id,
        slotId: sId,
        live: true,
        view,
        ...(toolLink ? { parentTurnId: toolLink.turnId, parentItemId: toolLink.itemId } : {}),
        cursor: view.output.earliest,
        text: '',
        truncated: view.output.earliest > 0,
        watchers: 0,
        cooldownUntil: 0,
      }
      this.registerJobMeta(meta)
    } else {
      meta.live = true
      meta.view = view
      if (!meta.parentItemId) {
        const toolLink = this.tracks.get(sessionId)?.projector.findJobToolCall(view.id)
        if (toolLink) {
          meta.parentTurnId = toolLink.turnId
          meta.parentItemId = toolLink.itemId
        }
      }
    }
    if (settled && (meta.watchers > 0 || meta.cursor > 0 || meta.text.length > 0)) {
      if (meta.flushTimer) {
        clearTimeout(meta.flushTimer)
        meta.flushTimer = undefined
      }
      meta.cooldownUntil = 0
      this.drainJobOutput(meta)
      return
    }
    this.upsertJobLogSlot(meta)
  }

  private registerJobMeta(meta: JobSlotMeta): void {
    this.jobSlots.set(jobSlotKey(meta.sessionId, meta.slotId), meta)
    let set = this.sessionJobSlotIds.get(meta.sessionId)
    if (!set) {
      set = new Set()
      this.sessionJobSlotIds.set(meta.sessionId, set)
    }
    set.add(meta.slotId)
  }

  private removeJobSlot(sessionId: string, slotId: string): void {
    const key = jobSlotKey(sessionId, slotId)
    const meta = this.jobSlots.get(key)
    if (meta?.flushTimer) {
      clearTimeout(meta.flushTimer)
      meta.flushTimer = undefined
    }
    this.jobSlots.delete(key)
    this.sessionJobSlotIds.get(sessionId)?.delete(slotId)
    if (this.engine.hasSession(sessionId)) {
      this.engine.deleteSlot(sessionId, slotId)
    }
  }

  private scheduleJobOutputFlush(meta: JobSlotMeta): void {
    const now = performance.now()
    if (!meta.flushTimer && now >= meta.cooldownUntil) {
      this.drainJobOutput(meta)
      meta.cooldownUntil = performance.now() + adaptiveStreamFlushMs(meta.text.length, {
        optimized: this.streamOptimizationEnabled,
        unoptimizedIntervalMs: UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS,
      })
      return
    }
    if (meta.flushTimer) return
    this.armJobOutputFlushTimer(meta, Math.max(1, Math.ceil(meta.cooldownUntil - now)))
  }

  private armJobOutputFlushTimer(meta: JobSlotMeta, delayMs: number): void {
    meta.flushTimer = setTimeout(() => {
      meta.flushTimer = undefined
      if (this.closed || !meta.live || meta.watchers === 0) return
      const remaining = meta.cooldownUntil - performance.now()
      if (remaining > 1) {
        this.armJobOutputFlushTimer(meta, Math.ceil(remaining))
        return
      }
      this.drainJobOutput(meta)
      meta.cooldownUntil = performance.now() + adaptiveStreamFlushMs(meta.text.length, {
        optimized: this.streamOptimizationEnabled,
        unoptimizedIntervalMs: UNOPTIMIZED_JOB_OUTPUT_FLUSH_MS,
      })
    }, delayMs)
    meta.flushTimer.unref?.()
  }

  private drainJobOutput(meta: JobSlotMeta): void {
    if (!meta.live) return
    const jobs = this.host.jobs()
    if (!jobs) return
    try {
      const read = jobs.readAt(meta.jobId, meta.cursor, meta.sessionId)
      if (read.chunks.length > 0 || read.lossy) {
        const next = appendBoundedLogChunks(meta.text, meta.lastChannel, meta.truncated, read.chunks, read.lossy)
        meta.text = next.text
        meta.lastChannel = next.lastChannel
        meta.truncated = next.truncated
      }
      meta.cursor = read.next
      try {
        meta.view = jobs.get(meta.jobId, meta.sessionId)
      } catch {
        // Keep last known projection if job was removed concurrently.
      }
    } catch {
      // Job may have settled and been removed concurrently; keep already captured output.
    }
    this.upsertJobLogSlot(meta)
  }

  private upsertJobLogSlot(meta: JobSlotMeta): void {
    if (!this.engine.hasSession(meta.sessionId)) return
    const labels = selectionLabels(this.host.locale())
    const view = meta.view
    const status = jobStatusToSlotStatus(view.status)
    const canInterrupt = meta.live && view.status === 'running'
    const interruptReason = !meta.live
      ? 'slot_not_running'
      : view.status === 'stopping'
        ? 'slot_stopping'
        : canInterrupt
          ? undefined
          : 'slot_not_running'
    const summaryText = view.status === 'stopping'
      ? labels.stopping
      : (view.progress || view.detail || undefined)
    const summary: SlotSummary & { kind: 'log' } = {
      id: meta.slotId,
      kind: 'log',
      role: jobKindToSlotRole(view.kind),
      title: view.label || labels.backgroundTaskFallback,
      status,
      ...(summaryText ? { summary: summaryText } : {}),
      ...(meta.parentTurnId ? { parent_turn_id: meta.parentTurnId } : {}),
      ...(meta.parentItemId ? { parent_item_id: meta.parentItemId } : {}),
      capabilities: {
        interrupt: meta.live ? cap(true, canInterrupt, interruptReason) : cap(false),
      },
      updated_at: isoInstant(view.finishedAt ?? view.startedAt),
      ext: {
        'dsh/job_id': view.id,
        'dsh/job_kind': view.kind,
        'dsh/job_status': view.status,
        ...(view.detail ? { 'dsh/job_detail': view.detail } : {}),
      },
    }
    this.engine.upsertLogSlot(meta.sessionId, summary, meta.text, {
      ...(meta.truncated ? { truncated: true } : {}),
      ...(view.exitCode !== undefined ? { exit_code: view.exitCode } : {}),
    })
  }

  private resolveInteractionTarget(agentId: string): { sessionId: string, slotId?: string } | undefined {
    if (this.tracks.has(agentId) && this.engine.hasSession(agentId)) {
      return { sessionId: agentId }
    }
    const existingSub = this.subagentSlots.get(agentId)
    if (existingSub && this.tracks.has(existingSub.rootSessionId) && this.engine.hasSession(existingSub.rootSessionId)) {
      return { sessionId: existingSub.rootSessionId, slotId: agentId }
    }
    // Race guard: if a subagent (or nested descendant) emits an approval/question before
    // `subagent/start` or `subagent/catalog` arrives, resolve its tracked root from live headers.
    const live = this.host.live(agentId)
    const directParentId = live?.session.header.origin === 'subagent' ? live.session.header.parentSession : undefined
    if (directParentId) {
      const resolved = this.resolveRootForParent(directParentId)
      if (resolved) {
        const meta: SubagentSlotMeta = {
          rootSessionId: resolved.rootSessionId,
          directParentSessionId: directParentId,
          childSessionId: agentId,
          depth: resolved.depth,
          mode: 'unknown',
          title: selectionLabels(this.host.locale()).subagentFallback,
          status: 'running',
        }
        this.registerSubagentMeta(meta)
        return { sessionId: resolved.rootSessionId, slotId: agentId }
      }
    }
    return undefined
  }

  private handleInteractionOpened(event: PendingInteractionEvent): void {
    const target = this.resolveInteractionTarget(event.agentId)
    if (!target) return
    if (this.pendingInteractions.has(event.eventId)) return
    const subMeta = target.slotId ? this.subagentSlots.get(target.slotId) : undefined
    const track = this.tracks.get(target.sessionId)
    const meta = {
      ...(target.slotId ? { slotId: target.slotId } : {}),
      turnId: subMeta?.track?.activeTurnId() ?? track?.activeTurnId(),
    }
    const mapped = event.kind === 'approval' && event.approval
      ? approvalToInteraction(event.approval, meta)
      : event.kind === 'question' && event.question
        ? questionToInteraction(event.question, meta)
        : undefined
    if (!mapped) return

    let interaction = mapped.interaction
    // Link plan-review interactions to the `plan` document slot so the plan slot status reflects waiting_interaction.
    if (!interaction.slot_id && interaction.role === 'plan_review') {
      const rawQuestions = event.question?.questions
      const firstDetail = Array.isArray(rawQuestions) ? record(rawQuestions[0]).detail : undefined
      if (typeof firstDetail === 'string' && firstDetail.trim()) {
        this.handlePlanUpdated(target.sessionId, {
          title: firstMarkdownHeading(firstDetail) ?? '执行计划',
          content: firstDetail,
          status: 'ready',
          ...(meta.turnId ? { turnId: meta.turnId } : {}),
        })
      }
      const hasPlanSlot = this.engine.getSnapshot(target.sessionId, 1).slots.some(s => s.id === PLAN_SLOT_ID)
      if (hasPlanSlot) {
        interaction = { ...interaction, slot_id: PLAN_SLOT_ID }
      }
    }

    this.pendingInteractions.set(event.eventId, {
      sessionId: target.sessionId,
      event,
      resolve: mapped.resolve,
    })
    try {
      this.engine.putInteraction(target.sessionId, interaction)
      void this.refreshSessionMeta(target.sessionId)
    } catch (error) {
      this.pendingInteractions.delete(event.eventId)
      this.log.debug('agent-bridge/aap: failed to project pending interaction', error)
    }
  }

  private handleInteractionClosed(eventId: string): void {
    const entry = this.pendingInteractions.get(eventId)
    if (!entry) return
    this.pendingInteractions.delete(eventId)
    if (!this.engine.hasSession(entry.sessionId)) return
    if (this.engine.getInteraction(entry.sessionId, eventId)) {
      try {
        this.engine.closeInteraction(entry.sessionId, eventId)
        void this.refreshSessionMeta(entry.sessionId)
      } catch (error) {
        this.log.debug('agent-bridge/aap: failed to close interaction', error)
      }
    }
  }

  private findDshQueueId(sessionId: string, clientMsgId: string): string | undefined {
    const live = this.host.live(sessionId)
    if (live) {
      for (const msg of live.inbox.nextTurn) {
        const source = record(msg.source)
        if (source.kind === 'user' && source.rpcId === clientMsgId && typeof msg.id === 'string' && msg.id) {
          return msg.id
        }
      }
    }
    return this.engine.getQueued(sessionId).find(q => q.client_msg_id === clientMsgId)?.id
  }

  private findQueuedMessage(sessionId: string, queueId: string) {
    const inEngine = this.engine.getQueued(sessionId).find(q => q.id === queueId)
    if (inEngine) return inEngine
    const live = this.host.live(sessionId)
    if (!live) return undefined
    const msg = live.inbox.nextTurn.find(m => m.id === queueId)
    if (msg && record(msg.source).kind === 'user') {
      const source = record(msg.source)
      const cmsg = typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : undefined
      return {
        id: msg.id,
        ...(cmsg ? { client_msg_id: cmsg } : {}),
        parts: msg.content
          .filter(b => b.type === 'text')
          .map(b => ({ type: 'text' as const, text: (b as { text: string }).text })),
        created_at: new Date().toISOString(),
      }
    }
    return undefined
  }

  private removeSession(sessionId: string): void {
    for (const [id, entry] of this.pendingInteractions.entries()) {
      if (entry.sessionId === sessionId) this.pendingInteractions.delete(id)
    }
    const childIds = this.sessionSubagentIds.get(sessionId)
    if (childIds) {
      for (const childId of childIds) {
        this.subagentSlots.get(childId)?.track?.close()
        this.subagentSlots.delete(childId)
      }
      this.sessionSubagentIds.delete(sessionId)
    }
    const jobIds = this.sessionJobSlotIds.get(sessionId)
    if (jobIds) {
      for (const sId of jobIds) {
        const key = jobSlotKey(sessionId, sId)
        const meta = this.jobSlots.get(key)
        if (meta?.flushTimer) clearTimeout(meta.flushTimer)
        this.jobSlots.delete(key)
      }
      this.sessionJobSlotIds.delete(sessionId)
    }
    const track = this.tracks.get(sessionId)
    if (track) {
      track.close()
      this.tracks.delete(sessionId)
      this.options.onActivityChanged?.()
    }
    if (this.engine.hasSession(sessionId)) {
      this.engine.deleteSession(sessionId)
    }
  }

  private ensureControlLoop(): void {
    if (this.controlStarted || this.closed) return
    this.controlStarted = true
    void (async () => {
      try {
        const stream = this.host.controller.control(this.controlAbort.signal)
        for await (const frame of stream) {
          if (this.controlAbort.signal.aborted) break
          if (frame.type === 'projection') {
            const sessionId = frame.sessionId
            if (!this.engine.hasSession(sessionId)) {
              await this.syncSessionListFromDsh(this.controlAbort.signal).catch(() => undefined)
              continue
            }
            for (const change of frame.changes) {
              if (change.key === 'title' && typeof change.val === 'string' && change.val) {
                const title = change.val
                this.engine.updateSession(sessionId, current => ({
                  ...current,
                  title,
                }))
              } else if (change.key === 'contextPressure') {
                const pressure = parseContextPressureProjection(change.val)
                if (pressure) {
                  this.engine.updateSession(sessionId, current => {
                    const usage = mergeUsageSummary(current.usage, pressure)
                    return usage ? { ...current, usage } : current
                  })
                }
              }
            }
          }
        }
      } catch (error) {
        if (!this.controlAbort.signal.aborted) {
          this.log.debug('agent-bridge/aap: session control stream ended', error)
          this.controlStarted = false
        }
      }
    })()
  }
}
