/**
 * Model-facing Connector orchestration & read-only session discovery tools for DSH:
 * - `list_connector_agents`: lists local Connector agents (excluding `dsh`)
 * - `connector_subagent`: starts a native continuable DSH subagent backed by `connector/<agent>`
 * - `list_connector_sessions`: lists external Connector sessions across agents
 * - `read_connector_session`: reads bounded recent turns from an external Connector session
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Session, Snapshot, Turn } from '@anywhere-labs/aap'
import { randomUUID } from 'node:crypto'
import { clipText, renderAapPartsToText } from '../shared/aap-codecs.js'
import type {
  ConnectorAgentSummary,
  OrchesAgentCatalogSummary,
  OrchesAgentModelPolicy,
} from '../management-contract.js'
import { CONNECTOR_PROVIDER_ID } from './selections.js'
import type { ConnectorClientProvider } from './turn-driver.js'

const DEFAULT_READ_CHARS = 24_000
const MIN_READ_CHARS = 2_000
const MAX_READ_CHARS = 120_000
const MAX_SESSION_SCAN_PAGES = 4
const MAX_SESSION_SCAN_ITEMS = 200
const SESSION_PAGE_SIZE = 50
const TOOL_DETAIL_MAX_CHARS = 1_500
const THINKING_MAX_CHARS = 2_000
const VALID_SESSION_STATES = new Set(['idle', 'running', 'waiting_interaction', 'error'])
const VALID_READ_ROLES = new Set(['all', 'user', 'assistant'])

type ReadRoleFilter = 'all' | 'user' | 'assistant'

function readOptionalInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error(`\`${field}\` must be a finite integer.`)
  }
  return Math.min(max, Math.max(min, Math.trunc(raw)))
}

function formatSessionReadOnly(session: Session): {
  read_only: boolean
  read_only_reason?: string
} {
  const sendCap = session.capabilities?.send
  const readOnly = sendCap ? !(sendCap.supported && sendCap.available) : false
  return {
    read_only: readOnly,
    ...(readOnly && sendCap?.reason ? { read_only_reason: sendCap.reason } : {}),
  }
}

function summarizePendingInteractions(interactions: Snapshot['interactions'] | undefined) {
  return (interactions ?? []).map(inter => ({
    id: inter.id,
    role: inter.role,
    blocking: inter.blocking,
    title: inter.title,
    ...(inter.summary ? { summary: inter.summary } : {}),
    actions: inter.actions.map(action => ({
      id: action.id,
      kind: action.kind,
      label: action.label,
    })),
  }))
}

function formatPreviewValue(value: unknown, maxChars: number): string {
  if (typeof value === 'string') return clipText(value, maxChars, 'en')
  try {
    return clipText(JSON.stringify(value, null, 2), maxChars, 'en')
  } catch {
    return clipText(String(value), maxChars, 'en')
  }
}

function formatTurnBlock(
  turn: Turn,
  options: { role: ReadRoleFilter; includeThinking: boolean; includeToolDetails: boolean },
): string {
  const lines: string[] = [`--- Turn ${turn.seq} (${turn.status}) ---`]
  const allowUser = options.role === 'all' || options.role === 'user'
  const allowAssistant = options.role === 'all' || options.role === 'assistant'

  for (const item of turn.items) {
    if (item.type === 'user') {
      if (!allowUser) continue
      lines.push(`User: ${renderAapPartsToText(item.parts)}`)
      continue
    }
    if (item.type === 'message') {
      if (!allowAssistant) continue
      lines.push(`Assistant: ${renderAapPartsToText(item.parts)}`)
      continue
    }
    if (item.type === 'thinking') {
      if (!options.includeThinking || !allowAssistant) continue
      const content = item.redacted ? '[redacted]' : clipText(item.text, THINKING_MAX_CHARS, 'en')
      lines.push(`Thinking: ${content}`)
      continue
    }
    if (item.type === 'tool') {
      if (!allowAssistant) continue
      const locSummary = item.locations?.length
        ? ` (${item.locations.slice(0, 3).map(l => l.path).join(', ')}${item.locations.length > 3 ? ', …' : ''})`
        : ''
      lines.push(`Tool [${item.kind}] ${item.title}: ${item.status}${locSummary}`)
      if (options.includeToolDetails) {
        if (item.input !== undefined) {
          lines.push(`  Input: ${formatPreviewValue(item.input, TOOL_DETAIL_MAX_CHARS)}`)
        }
        if (item.output !== undefined) {
          lines.push(`  Output: ${formatPreviewValue(item.output, TOOL_DETAIL_MAX_CHARS)}`)
        }
        if (item.diffs?.length) {
          lines.push(`  Diffs: ${item.diffs.map(d => d.path).join(', ')}`)
        }
      }
      continue
    }
    if (item.type === 'notice') {
      if (!allowAssistant) continue
      lines.push(`Notice: ${item.title}${item.detail ? ` — ${item.detail}` : ''}`)
    }
  }
  if (turn.error && allowAssistant) {
    lines.push(`Error: ${turn.error.message}`)
  }
  return lines.join('\n')
}

function fitTurnsToBudget(
  turns: readonly Turn[],
  headerText: string,
  maxChars: number,
  options: { role: ReadRoleFilter; includeThinking: boolean; includeToolDetails: boolean },
): {
  keptTurns: Turn[]
  transcript: string
  droppedByBudget: number
  clippedSingleTurn: boolean
} {
  if (turns.length === 0) {
    return {
      keptTurns: [],
      transcript: clipText(headerText, maxChars, 'en'),
      droppedByBudget: 0,
      clippedSingleTurn: false,
    }
  }

  const formatted = turns.map(turn => ({
    turn,
    text: formatTurnBlock(turn, options),
  }))

  const headerPrefix = `${headerText}\n\n`
  const availableForTurns = Math.max(256, maxChars - headerPrefix.length)
  const chosenNewestFirst: Array<{ turn: Turn; text: string }> = []
  let usedChars = 0

  for (let i = formatted.length - 1; i >= 0; i--) {
    const entry = formatted[i]!
    const sepLen = chosenNewestFirst.length > 0 ? 2 : 0
    if (chosenNewestFirst.length === 0) {
      chosenNewestFirst.push(entry)
      usedChars = entry.text.length
      continue
    }
    if (usedChars + sepLen + entry.text.length <= availableForTurns) {
      chosenNewestFirst.push(entry)
      usedChars += sepLen + entry.text.length
    } else {
      break
    }
  }

  const keptPairs = chosenNewestFirst.reverse()
  const droppedByBudget = formatted.length - keptPairs.length
  let body = keptPairs.map(pair => pair.text).join('\n\n')
  let clippedSingleTurn = false

  if (headerPrefix.length + body.length > maxChars) {
    const allowedBodyChars = Math.max(128, maxChars - headerPrefix.length)
    body = clipText(body, allowedBodyChars, 'en')
    clippedSingleTurn = true
  }

  const fullTranscript = `${headerPrefix}${body}`
  return {
    keptTurns: keptPairs.map(pair => pair.turn),
    transcript: fullTranscript.length > maxChars ? clipText(fullTranscript, maxChars, 'en') : fullTranscript,
    droppedByBudget,
    clippedSingleTurn,
  }
}

/** Declare `'independent'` across DSH 0.3 (`host`) and DSH 0.2 (`environment`). */
const INDEPENDENT_TOOL_HOST = {
  host: 'independent',
  environment: 'independent',
} as Pick<ToolDefinition, 'host'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function delegationDepthOf(agent: Agent): number {
  const headerDepth = typeof agent.session.header.delegationDepth === 'number'
    ? agent.session.header.delegationDepth
    : 0
  const runtimeRaw = (agent.options as { subagentDepth?: unknown }).subagentDepth
  const runtimeDepth = typeof runtimeRaw === 'number' ? runtimeRaw : 0
  return Math.max(headerDepth, runtimeDepth)
}

export interface ConnectorToolsDeps {
  readonly ctx: Context
  readonly clientProvider: ConnectorClientProvider
  readonly listAgents: (refresh?: boolean) => Promise<ConnectorAgentSummary[]>
  readonly getAgentPolicy?: (agentId: string) => OrchesAgentModelPolicy | undefined
  readonly inspectAgentCatalog?: (agentId: string, refresh?: boolean) => Promise<OrchesAgentCatalogSummary | undefined>
  readonly registerLaunchSelection?: (
    dshSessionId: string,
    selection: { agentId: string; modelId?: string; reasoningEffort?: string; title?: string; name?: string },
  ) => void
  readonly clearLaunchSelection?: (dshSessionId: string) => void
}

export function createConnectorTools(deps: ConnectorToolsDeps): ToolDefinition[] {
  const tools: ToolDefinition[] = []

  tools.push({
    name: 'list_connector_agents',
    ...INDEPENDENT_TOOL_HOST,
    description:
      'List local AI agents managed by Agents Anywhere Connector (e.g. pi, claude, codex, opencode) '
      + 'that can be delegated to via `connector_subagent` or inspected via `list_connector_sessions`, '
      + 'along with each agent\'s Orches model policy and selectable models.',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        refresh: {
          type: 'boolean',
          description: 'Set true to rescan installed local agents on disk.',
        },
        include_models: {
          type: 'boolean',
          description: 'Set false to skip inspecting live model and reasoning effort catalogs (default true).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agents: {},
        },
        required: ['agents'],
      },
      render: (_args, value) => {
        const agents = isRecord(value) ? value.agents : value
        return [{ type: 'text', text: JSON.stringify(agents, null, 2) }]
      },
    },
    isConcurrencySafe: () => true,
    presentCall: () => ({
      card: 'generic',
      title: 'List local Connector agents',
      kind: 'search',
    }),
    async execute(rawArgs) {
      const args = isRecord(rawArgs) ? rawArgs : {}
      const refresh = Boolean(args.refresh)
      const includeModels = args.include_models !== false
      const raw = await deps.listAgents(refresh)
      const visible = raw.filter(a => a.agentId !== 'dsh')
      const catalogs = new Map<string, OrchesAgentCatalogSummary>()
      if (includeModels && deps.inspectAgentCatalog) {
        await Promise.all(visible.map(async (a) => {
          if (!a.installed || !a.enabled) return
          const summary = await deps.inspectAgentCatalog!(a.agentId, refresh).catch(() => undefined)
          if (summary) catalogs.set(a.agentId, summary)
        }))
      }
      const agents = visible.map((a) => {
        const policy = deps.getAgentPolicy?.(a.agentId)
        const catalog = catalogs.get(a.agentId)
        const allowModelSelection = policy?.allowModelSelection ?? false
        const allowedModels = allowModelSelection
          ? policy!.allowedModels.map((id) => {
              const found = catalog?.models.find(m => m.id === id)
              return found ? { id: found.id, label: found.label } : { id, label: id }
            })
          : undefined
        return {
          agentId: a.agentId,
          name: a.name,
          kind: a.kind,
          protocol: a.protocol,
          installed: a.installed,
          enabled: a.enabled,
          status: a.status,
          version: a.version,
          sessionCount: a.sessionCount,
          allowModelSelection,
          ...(policy?.defaultModel ? { defaultModel: policy.defaultModel } : {}),
          ...(policy?.defaultReasoningEffort ? { defaultReasoningEffort: policy.defaultReasoningEffort } : {}),
          ...(allowedModels ? { allowedModels } : {}),
          ...(catalog?.currentModel ? { currentModel: catalog.currentModel } : {}),
          ...(catalog?.currentEffort ? { currentEffort: catalog.currentEffort } : {}),
          ...(allowModelSelection && catalog?.efforts.length ? { efforts: catalog.efforts } : {}),
        }
      })
      return { agents }
    },
  })

  tools.push({
    name: 'list_connector_sessions',
    ...INDEPENDENT_TOOL_HOST,
    description:
      'List existing sessions hosted by local Agents Anywhere Connector agents with filtering, '
      + 'pagination, and read-only lock status (read-only).',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        agent: {
          type: 'string',
          description: 'Optional Connector agent id filter (e.g. `pi`, `claude`).',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory filter.',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter matching id, title, summary, cwd, branch, or agent.',
        },
        state: {
          type: 'string',
          enum: ['idle', 'running', 'waiting_interaction', 'error'],
          description: 'Optional session status filter.',
        },
        updated_after: {
          type: 'string',
          description: 'Optional ISO-8601 timestamp lower bound (keep sessions updated at or after this time).',
        },
        offset: {
          type: 'integer',
          description: 'Pagination offset (>= 0, default 0).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum sessions to return (1–50, default 20).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessions: {},
          total: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          has_more: { type: 'boolean' },
          next_offset: { type: 'integer' },
        },
        required: ['sessions', 'total', 'offset', 'limit', 'has_more'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => true,
    presentCall: (rawArgs) => {
      const agent = isRecord(rawArgs) && typeof rawArgs.agent === 'string' ? rawArgs.agent : undefined
      return {
        card: 'generic',
        title: agent ? `List Connector sessions (${agent})` : 'List Connector sessions',
        kind: 'search',
      }
    },
    async execute(rawArgs, exec) {
      const args = isRecord(rawArgs) ? rawArgs : {}
      const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
      const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim().toLowerCase() : undefined
      const state = typeof args.state === 'string' && args.state.trim() ? args.state.trim() : undefined
      if (state !== undefined && !VALID_SESSION_STATES.has(state)) {
        throw new Error('`state` must be one of: idle, running, waiting_interaction, error.')
      }
      const updatedAfterRaw = typeof args.updated_after === 'string' && args.updated_after.trim()
        ? args.updated_after.trim()
        : undefined
      let updatedAfterMs: number | undefined
      if (updatedAfterRaw !== undefined) {
        const parsedMs = Date.parse(updatedAfterRaw)
        if (Number.isNaN(parsedMs)) {
          throw new Error('`updated_after` must be a valid ISO-8601 timestamp.')
        }
        updatedAfterMs = parsedMs
      }
      const offset = readOptionalInt(args.offset, 'offset', 0, 10_000, 0)
      const limit = readOptionalInt(args.limit, 'limit', 1, 50, 20)
      if (agent === 'dsh') {
        throw new Error('Cannot inspect DSH recursively through Connector session discovery.')
      }
      const conn = await deps.clientProvider.getConnection(exec.signal)
      const aap = conn.openAapClient()
      try {
        const collected: Session[] = []
        let cursor: string | undefined
        for (let pageIdx = 0; pageIdx < MAX_SESSION_SCAN_PAGES; pageIdx++) {
          const res = await aap.getSessions({
            ...(agent ? { agent } : {}),
            ...(cwd ? { cwd } : {}),
            ...(cursor ? { cursor } : {}),
            limit: SESSION_PAGE_SIZE,
          }, { signal: exec.signal })
          for (const session of res.sessions) {
            if (session.agent.id !== 'dsh') collected.push(session)
          }
          cursor = res.next_cursor
          if (!cursor || collected.length >= MAX_SESSION_SCAN_ITEMS) break
        }
        const filtered = collected.filter((s) => {
          if (state && s.status !== state) return false
          if (updatedAfterMs !== undefined) {
            const updatedMs = Date.parse(s.updated_at)
            if (Number.isNaN(updatedMs) || updatedMs < updatedAfterMs) return false
          }
          if (query) {
            const haystack = [s.id, s.title, s.summary, s.cwd, s.branch, s.agent.id]
              .filter((v): v is string => typeof v === 'string' && v.length > 0)
              .join('\n')
              .toLowerCase()
            if (!haystack.includes(query)) return false
          }
          return true
        })
        const page = filtered.slice(offset, offset + limit).map((s) => {
          const ro = formatSessionReadOnly(s)
          return {
            id: s.id,
            agent: s.agent.id,
            title: s.title,
            ...(s.summary ? { summary: s.summary } : {}),
            status: s.status,
            ...(s.cwd ? { cwd: s.cwd } : {}),
            ...(s.branch ? { branch: s.branch } : {}),
            updatedAt: s.updated_at,
            turnCount: s.turn_count ?? 0,
            ...(s.pending_interaction_count ? { pendingInteractionCount: s.pending_interaction_count } : {}),
            ...ro,
          }
        })
        const total = filtered.length
        const hasMore = offset + page.length < total
        const nextOffset = hasMore ? offset + page.length : undefined
        return {
          sessions: page,
          total,
          offset,
          limit,
          has_more: hasMore,
          ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
        }
      } finally {
        await aap.close().catch(() => undefined)
      }
    },
  })

  tools.push({
    name: 'read_connector_session',
    ...INDEPENDENT_TOOL_HOST,
    description:
      'Read a bounded transcript slice from an external Connector agent session with backward turn pagination, '
      + 'character budget control, read-only lock status, and pending interactions (read-only).',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        session_id: {
          type: 'string',
          description: 'Connector session id returned by `list_connector_sessions`.',
        },
        max_turns: {
          type: 'integer',
          description: 'Maximum turns to fetch (1–50, default 6).',
        },
        before_turn_seq: {
          type: 'integer',
          description: 'Optional strictly positive turn sequence cursor to paginate older turns.',
        },
        role: {
          type: 'string',
          enum: ['all', 'user', 'assistant'],
          description: 'Filter transcript items by role (default `all`).',
        },
        include_thinking: {
          type: 'boolean',
          description: 'Include model thinking blocks when available (default `false`).',
        },
        include_tool_details: {
          type: 'boolean',
          description: 'Include clipped tool input/output previews and diff paths (default `false`).',
        },
        max_chars: {
          type: 'integer',
          description: 'Character budget for transcript formatting (2000–120000, default 24000).',
        },
      },
      required: ['session_id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: {},
          turns_returned: { type: 'integer' },
          earliest_turn_seq: { type: 'integer' },
          latest_turn_seq: { type: 'integer' },
          has_more: { type: 'boolean' },
          next_before_turn_seq: { type: 'integer' },
          truncated: { type: 'boolean' },
          char_count: { type: 'integer' },
          pending_interactions: {},
          hint: { type: 'string' },
          transcript: { type: 'string' },
        },
        required: ['session', 'turns_returned', 'has_more', 'truncated', 'char_count', 'transcript'],
      },
      render: (_args, value) => {
        if (!isRecord(value)) return [{ type: 'text', text: '' }]
        const transcript = typeof value.transcript === 'string' ? value.transcript : ''
        const meta: string[] = []
        if (typeof value.next_before_turn_seq === 'number') {
          meta.push(`next_before_turn_seq=${value.next_before_turn_seq}`)
        }
        if (value.truncated === true) meta.push('truncated=true')
        if (typeof value.hint === 'string' && value.hint) meta.push(value.hint)
        const text = meta.length > 0 ? `${transcript}\n\n[${meta.join(' | ')}]` : transcript
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => true,
    presentCall: (rawArgs) => {
      const sessionId = isRecord(rawArgs) && typeof rawArgs.session_id === 'string' ? rawArgs.session_id : ''
      return {
        card: 'generic',
        title: sessionId ? `Read Connector session ${sessionId}` : 'Read Connector session',
        kind: 'read',
      }
    },
    async execute(rawArgs, exec) {
      if (!isRecord(rawArgs) || typeof rawArgs.session_id !== 'string' || !rawArgs.session_id.trim()) {
        throw new Error('`session_id` must be a non-empty Connector session id.')
      }
      const sessionId = rawArgs.session_id.trim()
      const maxTurns = readOptionalInt(rawArgs.max_turns, 'max_turns', 1, 50, 6)
      const beforeTurnSeq = rawArgs.before_turn_seq === undefined
        ? undefined
        : readOptionalInt(rawArgs.before_turn_seq, 'before_turn_seq', 1, 10_000_000, 1)
      if (rawArgs.before_turn_seq !== undefined && (typeof rawArgs.before_turn_seq !== 'number' || rawArgs.before_turn_seq < 1)) {
        throw new Error('`before_turn_seq` must be a positive integer.')
      }
      const rawRole = rawArgs.role === undefined ? 'all' : rawArgs.role
      if (typeof rawRole !== 'string' || !VALID_READ_ROLES.has(rawRole)) {
        throw new Error('`role` must be one of: all, user, assistant.')
      }
      const role = rawRole as ReadRoleFilter
      const includeThinking = rawArgs.include_thinking === true
      const includeToolDetails = rawArgs.include_tool_details === true
      const maxChars = readOptionalInt(rawArgs.max_chars, 'max_chars', MIN_READ_CHARS, MAX_READ_CHARS, DEFAULT_READ_CHARS)

      const conn = await deps.clientProvider.getConnection(exec.signal)
      const aap = conn.openAapClient()
      try {
        const snap = await aap.getSnapshot({
          session_id: sessionId,
          max_turns: beforeTurnSeq !== undefined ? 1 : maxTurns,
        }, { signal: exec.signal })
        if (snap.session.agent.id === 'dsh') {
          throw new Error('Cannot inspect DSH recursively through Connector session discovery.')
        }

        let turns: Turn[] = snap.turns
        let sliceHasMore = snap.has_more
        if (beforeTurnSeq !== undefined) {
          const slice = await aap.getTimeline({
            session_id: sessionId,
            ...(snap.epoch ? { epoch: snap.epoch } : {}),
            before_turn_seq: beforeTurnSeq,
            max_turns: maxTurns,
          }, { signal: exec.signal })
          turns = slice.turns
          sliceHasMore = slice.has_more
        }

        const ro = formatSessionReadOnly(snap.session)
        const pendingInteractions = summarizePendingInteractions(snap.interactions)
        const blockingInteractions = pendingInteractions.filter(i => i.blocking !== false)
        const nonBlockingInteractions = pendingInteractions.filter(i => i.blocking === false)
        const headerLines: string[] = [
          `Session: ${snap.session.id} (${snap.session.agent.id}) — ${snap.session.title || 'Untitled'} [${snap.session.status}]`,
          ...(snap.session.cwd ? [`Workspace: ${snap.session.cwd}`] : []),
          ...(snap.session.branch ? [`Branch: ${snap.session.branch}`] : []),
          ...(ro.read_only ? [`Read-only: true${ro.read_only_reason ? ` (${ro.read_only_reason})` : ''}`] : []),
          ...(blockingInteractions.length > 0
            ? [`Pending interactions (${pendingInteractions.length}): ${pendingInteractions.map(i => (
              i.blocking === false ? `${i.id}:${i.title} (can respond later)` : `${i.id}:${i.title}`
            )).join('; ')}`]
            : nonBlockingInteractions.length > 0
              ? [`Non-blocking questions (${nonBlockingInteractions.length}, can respond later): ${nonBlockingInteractions.map(i => `${i.id}:${i.title}`).join('; ')}`]
              : []),
        ]

        const fitted = fitTurnsToBudget(turns, headerLines.join('\n'), maxChars, {
          role,
          includeThinking,
          includeToolDetails,
        })
        const earliestTurnSeq = fitted.keptTurns[0]?.seq
        const latestTurnSeq = fitted.keptTurns[fitted.keptTurns.length - 1]?.seq
        const hasMore = Boolean(sliceHasMore || fitted.droppedByBudget > 0)
        const nextBeforeTurnSeq = hasMore && earliestTurnSeq !== undefined ? earliestTurnSeq : undefined
        const truncated = fitted.droppedByBudget > 0 || fitted.clippedSingleTurn

        const hints: string[] = []
        if (nextBeforeTurnSeq !== undefined) {
          hints.push(`Older turns remain; call read_connector_session with before_turn_seq=${nextBeforeTurnSeq} to paginate earlier turns.`)
        }
        if (ro.read_only) {
          hints.push(`Session is read-only${ro.read_only_reason ? ` (${ro.read_only_reason})` : ''}; start a separate session instead of mutating it.`)
        }
        if (blockingInteractions.length > 0) {
          hints.push(`${blockingInteractions.length} blocking interaction(s) require user response in the external agent before continuing.`)
        }
        if (nonBlockingInteractions.length > 0) {
          hints.push(`${nonBlockingInteractions.length} non-blocking question(s) pending (can respond later; does not block follow-up messages).`)
        }
        const hint = hints.length > 0 ? hints.join(' ') : undefined

        return {
          session: {
            id: snap.session.id,
            agent: snap.session.agent.id,
            title: snap.session.title,
            status: snap.session.status,
            ...(snap.session.cwd ? { cwd: snap.session.cwd } : {}),
            ...(snap.session.branch ? { branch: snap.session.branch } : {}),
            updatedAt: snap.session.updated_at,
            turnCount: snap.session.turn_count ?? 0,
            ...ro,
          },
          turns_returned: fitted.keptTurns.length,
          ...(earliestTurnSeq !== undefined ? { earliest_turn_seq: earliestTurnSeq } : {}),
          ...(latestTurnSeq !== undefined ? { latest_turn_seq: latestTurnSeq } : {}),
          has_more: hasMore,
          ...(nextBeforeTurnSeq !== undefined ? { next_before_turn_seq: nextBeforeTurnSeq } : {}),
          truncated,
          char_count: fitted.transcript.length,
          ...(pendingInteractions.length > 0 ? { pending_interactions: pendingInteractions } : {}),
          ...(hint ? { hint } : {}),
          transcript: fitted.transcript,
        }
      } finally {
        await aap.close().catch(() => undefined)
      }
    },
  })

  tools.push({
    name: 'connector_subagent',
    ...INDEPENDENT_TOOL_HOST,
    description:
      'Delegate a self-contained task to another local agent managed by Agents Anywhere Connector '
      + '(such as `pi`, `claude`, `codex`, `opencode`) inside a native DSH subagent session. '
      + 'Returns immediately with the child subagent name; results and follow-ups work via `send_message` '
      + 'and the user can also click into the subagent or approve its permissions directly in this conversation.',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        agent: {
          type: 'string',
          description: 'Connector agent id to run (call `list_connector_agents` to discover installed agents; must not be `dsh`).',
        },
        description: {
          type: 'string',
          description: 'Short (3–5 word) display description of the delegated task.',
        },
        prompt: {
          type: 'string',
          description: 'Complete self-contained task instructions for the external agent.',
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent (lowercase letters, digits, hyphens, max 32 chars).',
        },
        model: {
          type: 'string',
          description: 'Optional model id for the target agent (only allowed when enabled in Orches agent settings).',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Optional reasoning effort level (e.g. `low`, `medium`, `high`; only allowed when model selection is enabled in Orches agent settings).',
        },
      },
      required: ['agent', 'description', 'prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          name: { type: 'string' },
          agent: { type: 'string' },
          model: { type: 'string' },
          reasoning_effort: { type: 'string' },
        },
        required: ['kind', 'name', 'agent'],
      },
      render: (_args, value) => {
        if (!isRecord(value) || typeof value.name !== 'string' || typeof value.agent !== 'string') {
          return [{ type: 'text', text: 'started connector subagent' }]
        }
        return [{ type: 'text', text: `started connector subagent ${value.name} (${value.agent})` }]
      },
      presentationMeta: (_args, value) => {
        if (!isRecord(value)) return null
        return { kind: 'activation', name: String(value.name ?? ''), agent: String(value.agent ?? '') }
      },
    },
    isConcurrencySafe: () => true,
    presentCall: (rawArgs) => {
      const args = isRecord(rawArgs) ? rawArgs : {}
      const agent = typeof args.agent === 'string' ? args.agent : 'connector'
      const description = typeof args.description === 'string' ? args.description : ''
      const name = typeof args.name === 'string' && args.name ? args.name : undefined
      const model = typeof args.model === 'string' && args.model ? args.model : undefined
      const effort = typeof args.reasoning_effort === 'string' && args.reasoning_effort ? args.reasoning_effort : undefined
      return {
        card: 'generic',
        title: description ? `Delegate to ${agent}: ${description}` : `Delegate to ${agent}`,
        kind: 'other',
        rawInput: {
          agent,
          ...(name ? { name } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
        },
      }
    },
    async execute(rawArgs, exec) {
      const parent = exec.agent
      if (!parent) {
        throw new Error('connector_subagent requires a calling agent')
      }
      if (
        !isRecord(rawArgs)
        || typeof rawArgs.agent !== 'string' || !rawArgs.agent || rawArgs.agent === 'dsh'
        || typeof rawArgs.description !== 'string' || !rawArgs.description
        || typeof rawArgs.prompt !== 'string' || !rawArgs.prompt
      ) {
        throw new Error('connector_subagent requires non-empty `agent` (not `dsh`), `description`, and `prompt`.')
      }

      const requestedModel = typeof rawArgs.model === 'string' && rawArgs.model.trim()
        ? rawArgs.model.trim()
        : undefined
      const requestedEffort = typeof rawArgs.reasoning_effort === 'string' && rawArgs.reasoning_effort.trim()
        ? rawArgs.reasoning_effort.trim()
        : undefined
      const policy = deps.getAgentPolicy?.(rawArgs.agent)

      if (requestedModel !== undefined || requestedEffort !== undefined) {
        if (!policy?.allowModelSelection) {
          throw new Error(
            `Agent "${rawArgs.agent}" does not allow the main session to choose model or reasoning effort. `
            + 'Enable "Allow main session to choose model and reasoning effort" in Agent Bridge → Orches settings.',
          )
        }
        if (requestedModel !== undefined && !policy.allowedModels.includes(requestedModel)) {
          throw new Error(
            `Model "${requestedModel}" is not authorized for agent "${rawArgs.agent}". `
            + `Allowed models: ${policy.allowedModels.join(', ') || 'none'}.`,
          )
        }
        if (requestedEffort !== undefined && deps.inspectAgentCatalog) {
          const catalog = await deps.inspectAgentCatalog(rawArgs.agent, false).catch(() => undefined)
          if (catalog && catalog.efforts.length > 0) {
            const lowerEffort = requestedEffort.toLowerCase()
            const matchedEffort = catalog.efforts.some(e =>
              e.value === requestedEffort || e.value.toLowerCase() === lowerEffort || e.label.toLowerCase() === lowerEffort,
            )
            if (!matchedEffort) {
              throw new Error(
                `Reasoning effort "${requestedEffort}" is not supported by agent "${rawArgs.agent}". `
                + `Supported levels: ${catalog.efforts.map(e => e.value).join(', ')}.`,
              )
            }
          }
        }
      }

      const effectiveModel = requestedModel ?? policy?.defaultModel
      const effectiveEffort = requestedEffort ?? policy?.defaultReasoningEffort

      const subagents = deps.ctx.get('subagents')
      if (!subagents) {
        throw new Error('subagent runtime (`ctx.subagents`) is unavailable')
      }
      const spawnProvider = subagents.getProvider('spawn')
      if (!spawnProvider) {
        throw new Error('continuable subagent provider `spawn` is unavailable')
      }

      const maxDepth = subagents.resolveMaxDepth()
      const currentDepth = delegationDepthOf(parent)
      if (maxDepth !== undefined && currentDepth >= maxDepth) {
        throw new Error(
          `Delegation depth limit reached (current ${currentDepth}, max ${maxDepth}); do the work directly instead of delegating further.`,
        )
      }

      const optName = typeof rawArgs.name === 'string' && rawArgs.name.trim() ? rawArgs.name.trim() : undefined
      const trimmedDesc = rawArgs.description.trim()
      const childId = randomUUID() as SessionId
      if (effectiveModel || effectiveEffort || trimmedDesc || optName) {
        deps.registerLaunchSelection?.(String(childId), {
          agentId: rawArgs.agent,
          ...(effectiveModel ? { modelId: effectiveModel } : {}),
          ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
          ...(trimmedDesc ? { title: trimmedDesc } : {}),
          ...(optName ? { name: optName } : {}),
        })
      }

      let started
      try {
        started = await subagents.startActivation({
          provider: 'spawn',
          childId,
          label: rawArgs.description,
          ...(optName !== undefined ? { name: optName } : {}),
          prompt: [{ type: 'text', text: rawArgs.prompt }],
          parent,
          agentOptions: {
            provider: CONNECTOR_PROVIDER_ID,
            model: rawArgs.agent,
          },
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          signal: exec.signal,
          delivery: 'parent',
        })
      } catch (error) {
        deps.clearLaunchSelection?.(String(childId))
        throw error
      }

      return {
        kind: 'activation' as const,
        name: started.name,
        agent: rawArgs.agent,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { reasoning_effort: effectiveEffort } : {}),
      }
    },
  })

  return tools
}
