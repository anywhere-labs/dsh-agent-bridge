/**
 * Connector Proxy Subagent integration for DSH:
 * - Registers the virtual `'connector'` LLM adapter (`connector/<agentId>`) on `ctx.llm`
 *   with `listModels() -> []` so it stays completely isolated from DSH's global model
 *   catalog & Subagent settings while supporting `connector_subagent` delegations.
 * - Mirrors external `ToolItem`s into native DSH tool cards via `connector_tool_mirror`.
 * - Propagates DSH permission presets & plan mode downstream, auto-approving permission
 *   prompts under full-access sessions while bubbling non-full-access approvals & forms.
 * - Provides `connector_subagent`, `list_connector_agents`, `list_connector_sessions`,
 *   and `read_connector_session` tools.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-questions'
import { readFileSync } from 'node:fs'
import { connectConnector, ensureAgentReady, type ConnectorLocalConnection } from '../connector-client.js'
import type { ConnectorSupervisor } from '../connector-supervisor.js'
import type { Log } from '../host/log.js'
import {
  DEFAULT_ORCHES_SETTINGS,
  type ConnectorAgentSummary,
  type OrchesAgentCatalogSummary,
  type OrchesAgentModelPolicy,
  type OrchesSessionBindingSummary,
  type OrchesSettings,
} from '../management-contract.js'
import { orchesSettingsPath, parseOrchesSettings } from '../orches-settings.js'
import { ApprovalBridge } from './approval-bridge.js'
import {
  CONNECTOR_PROVIDER_ID, ConnectorLlmAdapter, type ConnectorCatalogSource,
} from './llm-adapter.js'
import { extractOrchesAgentCatalog } from './selections.js'
import { registerOrchesLocalAgentsSkill } from './skill.js'
import { ConnectorProxyStore } from './store.js'
import {
  CONNECTOR_TOOL_MIRROR_NAME, createConnectorToolMirrorDefinition, ToolMirrorCoordinator,
} from './tool-mirror.js'
import { createConnectorTools } from './tools.js'
import { ConnectorTurnDriver, type ConnectorClientProvider } from './turn-driver.js'

export interface ConnectorProxyOptions {
  readonly home: string
  readonly connector?: ConnectorSupervisor
  readonly connectorDataDir?: string
  readonly log: Log
  /** Optional override for integration tests. */
  readonly clientProvider?: ConnectorClientProvider
  /** Optional override for integration tests. */
  readonly catalog?: ConnectorCatalogSource
}

export interface ConnectorProxyController {
  isEnabled(): boolean
  isActive(): boolean
  registeredTools(): string[]
  lastError(): string | undefined
  setEnabled(enabled: boolean): Promise<void>
  listBindings(): Promise<OrchesSessionBindingSummary[]>
  removeBinding(dshSessionId: string): Promise<boolean>
  clearBindings(): Promise<number>
  getAgentPolicies(): Record<string, OrchesAgentModelPolicy>
  setAgentPolicies(policies: Record<string, OrchesAgentModelPolicy> | undefined): void
  cachedAgentCatalogs(): Record<string, OrchesAgentCatalogSummary>
  inspectAgentCatalog(agentId: string, refresh?: boolean): Promise<OrchesAgentCatalogSummary | undefined>
}

const CATALOG_CACHE_TTL_MS = 60_000
const CATALOG_ERROR_CACHE_TTL_MS = 10_000

function readInitialOrchesSettings(home: string): OrchesSettings {
  try {
    const raw = readFileSync(orchesSettingsPath(home), 'utf8')
    return parseOrchesSettings(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_ORCHES_SETTINGS }
  }
}

function createDefaultClientProvider(
  connectorDataDir: string,
  connector: ConnectorSupervisor | undefined,
): ConnectorClientProvider & { close(): Promise<void> } {
  let activeConn: ConnectorLocalConnection | undefined
  let connectPromise: Promise<ConnectorLocalConnection> | undefined

  const getConnection = async (signal?: AbortSignal): Promise<ConnectorLocalConnection> => {
    if (activeConn) return activeConn
    if (connectPromise) return await connectPromise
    connectPromise = connectConnector({
      dataDir: connector?.dataDir ?? connectorDataDir,
    }).then((conn) => {
      activeConn = conn
      return conn
    }).finally(() => {
      connectPromise = undefined
    })
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    return await connectPromise
  }

  return {
    getConnection,
    resetConnection(conn) {
      if (activeConn === conn) {
        activeConn = undefined
        void conn.close().catch(() => undefined)
      }
    },
    async close() {
      const conn = activeConn
      activeConn = undefined
      if (conn) await conn.close().catch(() => undefined)
    },
  }
}

export function installConnectorProxy(ctx: Context, options: ConnectorProxyOptions): ConnectorProxyController {
  const store = new ConnectorProxyStore(options.home)
  const initialSettings = readInitialOrchesSettings(options.home)
  let enabled = initialSettings.enabled
  let agentPolicies: Record<string, OrchesAgentModelPolicy> = { ...(initialSettings.agentPolicies ?? {}) }
  const catalogCache = new Map<string, { summary: OrchesAgentCatalogSummary; expiresAt: number }>()
  const warmingCatalogs = new Set<string>()
  let notifyModelsUpdated: (() => void) | undefined
  let controllerDisposed = false
  let active = false
  let lastErrorMsg: string | undefined
  let toolNames: string[] = []
  let activeTurnDriver: ConnectorTurnDriver | undefined
  let mountRuntime: (() => void) | undefined
  let unmountRuntime: (() => Promise<void>) | undefined

  const defaultProvider = options.clientProvider
    ? undefined
    : createDefaultClientProvider(
        options.connectorDataDir ?? options.connector?.dataDir ?? '',
        options.connector,
      )
  const clientProvider: ConnectorClientProvider = options.clientProvider ?? defaultProvider!

  const getAgentPolicy = (agentId: string): OrchesAgentModelPolicy | undefined => agentPolicies[agentId]

  const inspectAgentCatalog = async (
    agentId: string,
    refresh = false,
  ): Promise<OrchesAgentCatalogSummary | undefined> => {
    if (!agentId || agentId === 'dsh') return undefined
    const now = Date.now()
    const cached = catalogCache.get(agentId)
    if (!refresh && cached && cached.expiresAt > now) {
      return cached.summary
    }
    const conn = await clientProvider.getConnection()
    await ensureAgentReady(conn, agentId).catch(() => undefined)
    const aap = conn.openAapClient()
    try {
      const inspected = await aap.inspectContext({ agent: agentId, cwd: process.cwd() })
      const summary = extractOrchesAgentCatalog(agentId, inspected)
      catalogCache.set(agentId, { summary, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS })
      if (!controllerDisposed) notifyModelsUpdated?.()
      return summary
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const summary = extractOrchesAgentCatalog(agentId, {}, { error: message })
      catalogCache.set(agentId, { summary, expiresAt: Date.now() + CATALOG_ERROR_CACHE_TTL_MS })
      return summary
    } finally {
      await aap.close().catch(() => undefined)
    }
  }

  const warmAgentCatalog = (agentId: string): void => {
    if (controllerDisposed || !agentId || agentId === 'dsh' || warmingCatalogs.has(agentId)) return
    const cached = catalogCache.get(agentId)
    if (cached && cached.expiresAt > Date.now()) return
    warmingCatalogs.add(agentId)
    void inspectAgentCatalog(agentId, false)
      .catch(() => undefined)
      .finally(() => {
        warmingCatalogs.delete(agentId)
      })
  }

  ctx.inject(['llm', 'tools', 'agents'], (proxyCtx) => {

    const listLiveAgents = async (refresh = false): Promise<ConnectorAgentSummary[]> => {
      if (options.connector) {
        if (refresh) {
          const state = await options.connector.refreshAgents().catch(() => undefined)
          if (state?.agents) return state.agents
        }
        const cached = options.connector.currentAgents()
        if (cached.length > 0 && !refresh) return cached
      }
      const conn = await clientProvider.getConnection()
      try {
        return await conn.listAgents(refresh)
      } catch (error) {
        clientProvider.resetConnection?.(conn)
        throw error
      }
    }

    const catalog: ConnectorCatalogSource = {
      listCachedAgents: () => options.catalog?.listCachedAgents() ?? options.connector?.currentAgents() ?? [],
      listLiveAgents: () => (options.catalog ? options.catalog.listLiveAgents() : listLiveAgents(false)),
      getAgentPolicy: id => options.catalog?.getAgentPolicy?.(id) ?? getAgentPolicy(id),
      getCachedAgentCatalog: id => options.catalog?.getCachedAgentCatalog?.(id) ?? catalogCache.get(id)?.summary,
      warmAgentCatalog: (id) => {
        if (options.catalog?.warmAgentCatalog) options.catalog.warmAgentCatalog(id)
        else warmAgentCatalog(id)
      },
    }

    let cleanupCurrent: (() => Promise<void>) | undefined
    let disposed = false

    const doUnmount = async (): Promise<void> => {
      const cleanup = cleanupCurrent
      cleanupCurrent = undefined
      active = false
      toolNames = []
      activeTurnDriver = undefined
      if (cleanup) {
        await cleanup().catch(() => undefined)
      }
    }

    const doMount = (): void => {
      if (disposed || cleanupCurrent) return
      lastErrorMsg = undefined
      const toolCoordinator = new ToolMirrorCoordinator()
      const approvalBridge = new ApprovalBridge(proxyCtx, options.log)
      const turnDriver = new ConnectorTurnDriver(
        proxyCtx,
        clientProvider,
        store,
        toolCoordinator,
        approvalBridge,
        options.log,
        getAgentPolicy,
      )
      activeTurnDriver = turnDriver

      let disposeAdapter: () => void = () => {}
      let disposeMirrorTool: () => void = () => {}
      let orchestrationDisposers: Array<() => void> = []
      let disposeSkillFork: () => void = () => {}
      const builtTools = createConnectorTools({
        ctx: proxyCtx,
        clientProvider,
        listAgents: listLiveAgents,
        getAgentPolicy,
        inspectAgentCatalog,
        registerLaunchSelection: (id, selection) => turnDriver.registerLaunchSelection(id, selection),
        clearLaunchSelection: id => turnDriver.clearLaunchSelection(id),
      })

      try {
        const adapter = new ConnectorLlmAdapter(proxyCtx, catalog, turnDriver, options.log)
        disposeAdapter = proxyCtx.llm.registerAdapter([CONNECTOR_PROVIDER_ID], adapter)
        disposeMirrorTool = proxyCtx.tools.register(createConnectorToolMirrorDefinition(toolCoordinator))
        orchestrationDisposers = builtTools.map(tool => proxyCtx.tools.register(tool))
        const skillFork = proxyCtx.inject(['skills'], (skillCtx) => {
          const disposeSkill = registerOrchesLocalAgentsSkill(skillCtx, options.log)
          skillCtx.effect(() => disposeSkill, 'orches-local-agents-skill')
        })
        disposeSkillFork = () => { void skillFork.dispose() }
      } catch (error) {
        lastErrorMsg = error instanceof Error ? error.message : String(error)
        options.log.warn('proxy: failed to register Connector proxy subagent capabilities', error)
        disposeSkillFork()
        for (const dispose of orchestrationDisposers) dispose()
        disposeMirrorTool()
        disposeAdapter()
        activeTurnDriver = undefined
        active = false
        toolNames = []
        return
      }

      const mirrorRestrictions = new Map<Agent, { isConnector: boolean; dispose?: () => void }>()

      const syncAgentToolVisibility = (agent: Agent): void => {
        if (agent.ctx.fiber.uid === null) return
        const isConnector = agent.model.current()?.provider === CONNECTOR_PROVIDER_ID
        const existing = mirrorRestrictions.get(agent)
        if (existing && existing.isConnector === isConnector) return
        existing?.dispose?.()
        if (isConnector) {
          mirrorRestrictions.set(agent, { isConnector: true })
          return
        }
        try {
          const dispose = agent.ctx.tools.restrict({ deny: [CONNECTOR_TOOL_MIRROR_NAME] })
          mirrorRestrictions.set(agent, { isConnector: false, dispose })
        } catch (error) {
          options.log.debug(`proxy: failed restricting ${CONNECTOR_TOOL_MIRROR_NAME} on agent ${agent.id}`, error)
        }
      }

      for (const liveAgent of proxyCtx.agents.list()) {
        syncAgentToolVisibility(liveAgent)
      }

      const stopAgentCreated = proxyCtx.on('agent/created', ({ agent }) => {
        syncAgentToolVisibility(agent)
        return undefined
      }, { global: true })

      const stopSessionEvent = proxyCtx.on('session/event', (session, event) => {
        if (event.type !== 'model/selection') return
        const liveAgent = proxyCtx.agents.get(session.id)
        if (liveAgent) syncAgentToolVisibility(liveAgent)
      }, { global: true })

      const stopAgentDisposed = proxyCtx.on('agent/disposed', ({ agent }) => {
        const existing = mirrorRestrictions.get(agent)
        if (existing) {
          existing.dispose?.()
          mirrorRestrictions.delete(agent)
        }
        void turnDriver.disposeTurn(String(agent.id), true).catch(() => undefined)
      }, { global: true })

      const stopAgentsSub = options.connector?.subscribeAgents(() => {
        proxyCtx.emit('llm/models-updated', CONNECTOR_PROVIDER_ID)
      })

      active = true
      toolNames = builtTools.map(t => t.name)
      notifyModelsUpdated = () => {
        if (!disposed) {
          proxyCtx.emit('llm/models-updated', CONNECTOR_PROVIDER_ID)
        }
      }
      for (const agent of catalog.listCachedAgents()) {
        if (agent.agentId !== 'dsh' && agent.installed && agent.enabled) {
          catalog.warmAgentCatalog?.(agent.agentId)
        }
      }

      cleanupCurrent = async () => {
        notifyModelsUpdated = undefined
        stopAgentsSub?.()
        stopAgentCreated()
        stopSessionEvent()
        stopAgentDisposed()
        for (const entry of mirrorRestrictions.values()) {
          entry.dispose?.()
        }
        mirrorRestrictions.clear()
        for (const dispose of orchestrationDisposers) {
          dispose()
        }
        disposeSkillFork()
        disposeMirrorTool()
        disposeAdapter()
        approvalBridge.closeAll()
        await turnDriver.closeAll().catch(() => undefined)
      }
    }

    mountRuntime = doMount
    unmountRuntime = doUnmount

    if (enabled) {
      doMount()
    }

    proxyCtx.effect(() => async () => {
      disposed = true
      controllerDisposed = true
      notifyModelsUpdated = undefined
      mountRuntime = undefined
      unmountRuntime = undefined
      await doUnmount()
      await defaultProvider?.close().catch(() => undefined)
    }, 'connector-proxy-subagent')
  })

  return {
    isEnabled: () => enabled,
    isActive: () => active,
    registeredTools: () => [...toolNames],
    lastError: () => lastErrorMsg,
    async setEnabled(next: boolean): Promise<void> {
      enabled = next
      if (next) {
        mountRuntime?.()
      } else {
        await unmountRuntime?.()
      }
    },
    async listBindings(): Promise<OrchesSessionBindingSummary[]> {
      return await store.list()
    },
    async removeBinding(dshSessionId: string): Promise<boolean> {
      await activeTurnDriver?.disposeTurn(dshSessionId, true).catch(() => undefined)
      return await store.delete(dshSessionId)
    },
    async clearBindings(): Promise<number> {
      const existing = await store.list()
      for (const item of existing) {
        await activeTurnDriver?.disposeTurn(item.dshSessionId, true).catch(() => undefined)
        await store.delete(item.dshSessionId)
      }
      return existing.length
    },
    getAgentPolicies(): Record<string, OrchesAgentModelPolicy> {
      return { ...agentPolicies }
    },
    setAgentPolicies(policies: Record<string, OrchesAgentModelPolicy> | undefined): void {
      agentPolicies = { ...(policies ?? {}) }
      if (!controllerDisposed) notifyModelsUpdated?.()
    },
    cachedAgentCatalogs(): Record<string, OrchesAgentCatalogSummary> {
      const out: Record<string, OrchesAgentCatalogSummary> = {}
      for (const [agentId, entry] of catalogCache.entries()) {
        out[agentId] = entry.summary
      }
      return out
    },
    inspectAgentCatalog,
  }
}

export { ConnectorProxyStore, type ConnectorSessionBinding } from './store.js'
export {
  aapToolItemToMirrorArgs, aapToolItemToMirrorResult, CONNECTOR_TOOL_MIRROR_NAME,
  createConnectorToolMirrorDefinition, presentMirrorCall, presentMirrorResult,
  ToolMirrorCoordinator,
  type ConnectorToolMirrorArgs, type ConnectorToolMirrorMeta, type ConnectorToolMirrorValue,
} from './tool-mirror.js'
export { ApprovalBridge, buildInteractionPlan, pickAutoApproveAction } from './approval-bridge.js'
export { ConnectorTurnDriver, type ConnectorClientProvider } from './turn-driver.js'
export {
  CONNECTOR_PROVIDER_ID, ConnectorLlmAdapter, type ConnectorCatalogSource,
} from './llm-adapter.js'
export {
  buildAapPermissionPatch, buildAapSelectionPatch, DEFAULT_CONTEXT_WINDOW,
  extractOrchesAgentCatalog, findModelSelection, findPermissionSelection,
  findReasoningEffortSelection, isFullAccessPermission, isFullAccessPermissionPreset,
  resolveEffectivePermissionPreset, resolvePlanActive,
  type DesiredAapPermissionState, type DesiredAapSelections,
} from './selections.js'
export { createConnectorTools, type ConnectorToolsDeps } from './tools.js'
