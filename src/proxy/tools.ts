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
import { randomUUID } from 'node:crypto'
import { clipText, renderAapPartsToText } from '../shared/aap-codecs.js'
import type {
  ConnectorAgentSummary,
  OrchesAgentCatalogSummary,
  OrchesAgentModelPolicy,
} from '../management-contract.js'
import { CONNECTOR_PROVIDER_ID } from './selections.js'
import type { ConnectorClientProvider } from './turn-driver.js'

const MAX_READ_TEXT_CHARS = 12_000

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
    environment: 'independent',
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
    environment: 'independent',
    description: 'List existing sessions hosted by local Agents Anywhere Connector agents (read-only).',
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
        },
        required: ['sessions'],
      },
      render: (_args, value) => {
        const sessions = isRecord(value) ? value.sessions : value
        return [{ type: 'text', text: JSON.stringify(sessions, null, 2) }]
      },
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
      const agent = typeof args.agent === 'string' && args.agent ? args.agent : undefined
      const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
      const limit = rawLimit === undefined ? 20 : Math.min(50, Math.max(1, Math.trunc(rawLimit)))
      if (agent === 'dsh') {
        throw new Error('Cannot inspect DSH recursively through Connector session discovery.')
      }
      const conn = await deps.clientProvider.getConnection(exec.signal)
      const aap = conn.openAapClient()
      try {
        const res = await aap.getSessions({
          ...(agent ? { agent } : {}),
          ...(cwd ? { cwd } : {}),
          limit,
        }, { signal: exec.signal })
        const sessions = res.sessions
          .filter(s => s.agent.id !== 'dsh')
          .map(s => ({
            id: s.id,
            agent: s.agent.id,
            title: s.title,
            status: s.status,
            ...(s.cwd ? { cwd: s.cwd } : {}),
            updatedAt: s.updated_at,
            turnCount: s.turn_count ?? 0,
          }))
        return { sessions }
      } finally {
        await aap.close().catch(() => undefined)
      }
    },
  })

  tools.push({
    name: 'read_connector_session',
    environment: 'independent',
    description: 'Read a bounded recent transcript snapshot from an external Connector agent session (read-only).',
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
          description: 'Maximum recent turns to fetch (1–20, default 5).',
        },
      },
      required: ['session_id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          transcript: { type: 'string' },
        },
        required: ['transcript'],
      },
      render: (_args, value) => {
        const transcript = isRecord(value) && typeof value.transcript === 'string' ? value.transcript : ''
        return [{ type: 'text', text: transcript }]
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
      if (!isRecord(rawArgs) || typeof rawArgs.session_id !== 'string' || !rawArgs.session_id) {
        throw new Error('`session_id` must be a non-empty Connector session id.')
      }
      const rawMaxTurns = typeof rawArgs.max_turns === 'number' && Number.isFinite(rawArgs.max_turns)
        ? rawArgs.max_turns
        : undefined
      const maxTurns = rawMaxTurns === undefined ? 5 : Math.min(20, Math.max(1, Math.trunc(rawMaxTurns)))
      const conn = await deps.clientProvider.getConnection(exec.signal)
      const aap = conn.openAapClient()
      try {
        const snap = await aap.getSnapshot({
          session_id: rawArgs.session_id,
          max_turns: maxTurns,
        }, { signal: exec.signal })
        const lines: string[] = [
          `Session: ${snap.session.id} (${snap.session.agent.id}) — ${snap.session.title || 'Untitled'} [${snap.session.status}]`,
          ...(snap.session.cwd ? [`Workspace: ${snap.session.cwd}`] : []),
          '',
        ]
        for (const turn of snap.turns) {
          lines.push(`--- Turn ${turn.seq} (${turn.status}) ---`)
          for (const item of turn.items) {
            if (item.type === 'user') {
              lines.push(`User: ${renderAapPartsToText(item.parts)}`)
            } else if (item.type === 'message') {
              lines.push(`Assistant: ${renderAapPartsToText(item.parts)}`)
            } else if (item.type === 'tool') {
              lines.push(`Tool [${item.kind}] ${item.title}: ${item.status}`)
            } else if (item.type === 'notice') {
              lines.push(`Notice: ${item.title}${item.detail ? ` — ${item.detail}` : ''}`)
            }
          }
          if (turn.error) {
            lines.push(`Error: ${turn.error.message}`)
          }
        }
        return { transcript: clipText(lines.join('\n'), MAX_READ_TEXT_CHARS, 'en') }
      } finally {
        await aap.close().catch(() => undefined)
      }
    },
  })

  tools.push({
    name: 'connector_subagent',
    environment: 'independent',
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
