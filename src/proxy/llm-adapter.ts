/**
 * Virtual `LlmAdapter` registered under `'connector'` on `ctx.llm` so DSH
 * subagent activations (`{ provider: 'connector', model: '<agentId>' }`) and
 * DSH's model selector resolve through Connector-hosted external agents.
 * Exposes one entry per enabled external agent showing its current/default
 * model (without expanding all internal models or registering per-agent
 * `connector:<agent>` providers).
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type {
  GenerateOptions, LlmAdapter, LlmImageRequestPricing, LlmModelInfo, LlmProviderInfo,
  LlmResolvedModelInfo, PreparedAdapterCall, ResolvedRetryPolicy, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type {
  ConnectorAgentSummary,
  OrchesAgentCatalogSummary,
  OrchesAgentModelPolicy,
} from '../management-contract.js'
import type { Log } from '../host/log.js'
import { CONNECTOR_PROVIDER_ID, DEFAULT_CONTEXT_WINDOW } from './selections.js'
import type { ConnectorTurnDriver } from './turn-driver.js'

export { CONNECTOR_PROVIDER_ID }

function createAdapterError(message: string, code: string): Error {
  const err = new Error(message) as Error & { code: string; failure: { message: string; code: string } }
  err.name = 'LlmError'
  err.code = code
  err.failure = { message, code }
  return err
}

export interface ConnectorCatalogSource {
  listCachedAgents(): ConnectorAgentSummary[]
  listLiveAgents(): Promise<ConnectorAgentSummary[]>
  getAgentPolicy?(agentId: string): OrchesAgentModelPolicy | undefined
  getCachedAgentCatalog?(agentId: string): OrchesAgentCatalogSummary | undefined
  warmAgentCatalog?(agentId: string): void
}

function summarizeAuxiliaryFallback(options: GenerateOptions): string {
  const user = options.messages.findLast(m => m.role === 'user')
  if (user) {
    const text = user.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text.trim())
      .filter(Boolean)
      .join(' ')
    if (text) {
      return text.length > 48 ? `${text.slice(0, 48)}…` : text
    }
  }
  return `Connector (${options.model})`
}

export class ConnectorLlmAdapter implements LlmAdapter {
  constructor(
    private readonly ctx: Context,
    private readonly catalog: ConnectorCatalogSource,
    private readonly turnDriver: ConnectorTurnDriver,
    private readonly log: Log,
  ) {}

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Orches' }
  }

  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined
  }

  imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  private resolveDisplayModel(agentId: string, agentName?: string): { name: string; hasModel: boolean } {
    const policy = this.catalog.getAgentPolicy?.(agentId)
    const agentCatalog = this.catalog.getCachedAgentCatalog?.(agentId)
    const targetModelId = policy?.defaultModel || agentCatalog?.currentModel
    if (targetModelId) {
      const matched = agentCatalog?.models.find(m => m.id === targetModelId)
      return {
        name: matched?.label || targetModelId,
        hasModel: true,
      }
    }
    return {
      name: agentName || agentId,
      hasModel: false,
    }
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const cached = this.catalog.listCachedAgents()
    const agents = cached.length > 0
      ? cached
      : await this.catalog.listLiveAgents().catch(() => [])
    const enabledExternal = agents
      .filter(a => a.agentId !== 'dsh' && a.installed && a.enabled)
      .sort((a, b) => a.agentId.localeCompare(b.agentId))

    return enabledExternal.map((agent) => {
      if (!this.catalog.getCachedAgentCatalog?.(agent.agentId)) {
        this.catalog.warmAgentCatalog?.(agent.agentId)
      }
      const { name, hasModel } = this.resolveDisplayModel(agent.agentId, agent.name)
      return {
        provider,
        id: agent.agentId,
        name,
        ...(hasModel
          ? {
              description: agent.name,
              badge: { text: agent.name, tone: 'neutral' as const },
            }
          : {}),
        inputModalities: ['text', 'image'] as const,
      }
    })
  }

  async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    if (!model || model === 'dsh') {
      throw createAdapterError('Connector agent "dsh" cannot be proxied back into DSH', 'UNKNOWN_MODEL')
    }
    const cached = this.catalog.listCachedAgents().find(a => a.agentId === model)
    const { name } = this.resolveDisplayModel(model, cached?.name)
    return {
      provider,
      id: model,
      name,
      inputModalities: ['text', 'image'],
      context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
    }
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.purpose !== undefined) {
      yield* this.delegateAuxiliaryRequest(options)
      return
    }
    if (!options.model || options.model === 'dsh') {
      throw createAdapterError('Connector agent "dsh" cannot be proxied back into DSH', 'UNKNOWN_MODEL')
    }
    if (!options.sessionId) {
      throw createAdapterError('Connector proxy adapter requires a DSH sessionId for conversation requests', 'INVALID_REQUEST')
    }
    yield* this.turnDriver.streamStep(options)
  }

  private async resolveAuxiliaryRoute(): Promise<{ provider: string; model: string; reasoningEffort?: GenerateOptions['reasoningEffort'] } | undefined> {
    const defaultModel = this.ctx.get('agentDefaultModel')
    if (defaultModel) {
      try {
        const selection = defaultModel.currentSelection()
        if (selection.provider && selection.provider !== CONNECTOR_PROVIDER_ID && selection.model) {
          return {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
          }
        }
      } catch {
        // Default model selection may not be configured yet; scan other providers below.
      }
    }

    const llm = this.ctx.get('llm')
    if (!llm) return undefined
    for (const info of llm.listProviders()) {
      if (info.id === CONNECTOR_PROVIDER_ID) continue
      const models = await llm.listModels(info.id).catch(() => [])
      const first = models[0]
      if (first) {
        return { provider: info.id, model: first.id }
      }
    }
    return undefined
  }

  private async *delegateAuxiliaryRequest(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const llm = this.ctx.get('llm')
    const route = await this.resolveAuxiliaryRoute()
    if (llm && route) {
      try {
        const {
          provider: _p,
          model: _m,
          reasoningEffort: _r,
          ...rest
        } = options
        const forwarded: GenerateOptions = {
          ...rest,
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
        }
        yield* llm.stream(forwarded)
        return
      } catch (error) {
        this.log.debug(
          `proxy/llm-adapter: auxiliary delegation for purpose "${String(options.purpose)}" failed; using local fallback`,
          error,
        )
      }
    }

    const text = summarizeAuxiliaryFallback(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
