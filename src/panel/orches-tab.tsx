/**
 * Orches (Multi-Agent Connector Proxy & ACP Host) management tab inside Agent Bridge panel.
 * Houses all Connector-discovered local agents (Orches orchestration routes + external ACP commands),
 * Orches proxy toggle, and persistent session bindings.
 */
import { useEffect, useState } from 'react'
import {
  Button, Checkbox, IconChevronDownOutlineRegular, IconRefreshOutlineRegular,
  IconTrashOutlineRegular, StateDot, Switch, Tag, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { CopyActionButton, ExpandableCard } from './controls.js'
import type { ConnectorController } from './connector-section.js'
import { tCount } from './i18n.js'
import { usePanelI18n } from './i18n-context.js'
import { callManagement, managementErrorText } from './management-client.js'
import { detail, field } from './official-styles.js'
import type {
  ConnectorAgentSummary, ConnectorManagementState, ManagementState,
  OrchesAgentCatalogSummary, OrchesAgentModelPolicy, OrchesManagementState, UiMode,
} from '../management-contract.js'

/** Prefix `v` only when the version starts with a digit so `codex-cli 0.172.0` doesn't become `vcodex-cli 0.172.0`. */
function formatVersion(version?: string | null): string {
  const trimmed = version?.trim() ?? ''
  if (!trimmed) return ''
  return /^\d/u.test(trimmed) ? `v${trimmed}` : trimmed
}

function agentDotState(agent: ConnectorAgentSummary): StateDotState {
  if (!agent.installed && agent.kind === 'builtin') return 'warning'
  switch (agent.status) {
    case 'running': return 'done'
    case 'starting': return 'ongoing'
    case 'error': return 'error'
    default: return 'warning'
  }
}

function formatBindingTimestamp(iso: string, language: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  const date = new Date(ms)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleString(language, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function formatBindingCwd(cwd: string): string {
  const trimmed = cwd.trim().replace(/[/\\]+$/u, '')
  if (!trimmed) return ''
  const parts = trimmed.split(/[/\\]+/u).filter(Boolean)
  return parts.length > 2 ? parts.slice(-2).join('/') : trimmed
}

function shortenSessionId(id: string): string {
  const colonIdx = id.indexOf(':')
  if (colonIdx !== -1) {
    const prefix = id.slice(0, colonIdx)
    const rest = id.slice(colonIdx + 1)
    return rest.length > 12 ? `${prefix}:${rest.slice(0, 8)}` : id
  }
  return id.length > 12 ? id.slice(0, 8) : id
}

function normalizePolicy(policy?: OrchesAgentModelPolicy): OrchesAgentModelPolicy {
  return {
    ...(policy?.defaultModel ? { defaultModel: policy.defaultModel } : {}),
    ...(policy?.defaultReasoningEffort ? { defaultReasoningEffort: policy.defaultReasoningEffort } : {}),
    allowModelSelection: policy?.allowModelSelection ?? false,
    allowedModels: [...(policy?.allowedModels ?? [])],
  }
}

function policiesEqual(a: OrchesAgentModelPolicy, b: OrchesAgentModelPolicy): boolean {
  return (a.defaultModel ?? '') === (b.defaultModel ?? '')
    && (a.defaultReasoningEffort ?? '') === (b.defaultReasoningEffort ?? '')
    && a.allowModelSelection === b.allowModelSelection
    && a.allowedModels.length === b.allowedModels.length
    && a.allowedModels.every((id, idx) => id === b.allowedModels[idx])
}

function AgentModelPolicySection({
  agent,
  savedPolicy,
  catalog,
  busyAction,
  disabled,
  onAction,
}: {
  agent: ConnectorAgentSummary
  savedPolicy: OrchesAgentModelPolicy | undefined
  catalog: OrchesAgentCatalogSummary | undefined
  busyAction: string | null
  disabled: boolean
  onAction: (key: string, body: Record<string, unknown>) => Promise<void>
}) {
  const { t } = usePanelI18n()
  const baseline = normalizePolicy(savedPolicy)
  const [draft, setDraft] = useState<OrchesAgentModelPolicy>(() => baseline)
  const savedKey = JSON.stringify(baseline)

  useEffect(() => {
    setDraft(normalizePolicy(savedPolicy))
  }, [savedKey])

  const inspectKey = `inspect:${agent.agentId}`
  const saveKey = `savePolicy:${agent.agentId}`
  const isInspecting = busyAction === inspectKey
  const isSaving = busyAction === saveKey
  const isDirty = !policiesEqual(draft, baseline)
  const missingAllowedModels = draft.allowModelSelection && draft.allowedModels.length === 0

  const modelMap = new Map<string, { id: string; label: string }>()
  for (const m of catalog?.models ?? []) {
    modelMap.set(m.id, { id: m.id, label: m.label || m.id })
  }
  for (const id of [
    ...(draft.defaultModel ? [draft.defaultModel] : []),
    ...draft.allowedModels,
    ...(catalog?.currentModel ? [catalog.currentModel] : []),
  ]) {
    if (id && !modelMap.has(id)) {
      modelMap.set(id, { id, label: id })
    }
  }
  const modelOptions = [...modelMap.values()]

  const effortMap = new Map<string, { value: string; label: string }>()
  for (const e of catalog?.efforts ?? []) {
    effortMap.set(e.value, { value: e.value, label: e.label || e.value })
  }
  if (draft.defaultReasoningEffort && !effortMap.has(draft.defaultReasoningEffort)) {
    effortMap.set(draft.defaultReasoningEffort, {
      value: draft.defaultReasoningEffort,
      label: draft.defaultReasoningEffort,
    })
  }
  const effortOptions = [...effortMap.values()]

  const toggleAllowedModel = (modelId: string, checked: boolean) => {
    setDraft((prev) => {
      const next = checked
        ? (prev.allowedModels.includes(modelId) ? prev.allowedModels : [...prev.allowedModels, modelId])
        : prev.allowedModels.filter(id => id !== modelId)
      return { ...prev, allowedModels: next }
    })
  }

  return (
    <div className="aaBridgePolicySection">
      <div className="aaBridgePolicyHeader">
        <span className="aaBridgePolicyHeading">{t('orches.policy.heading')}</span>
        <Button
          variant="outline"
          size="sm"
          icon={<IconRefreshOutlineRegular size={13} />}
          disabled={disabled || busyAction !== null}
          onClick={() => {
            void onAction(inspectKey, {
              action: 'orchesInspectAgentCatalog',
              agentId: agent.agentId,
              refresh: true,
            })
          }}
        >
          {isInspecting ? t('orches.policy.inspecting') : t('orches.policy.refreshModels')}
        </Button>
      </div>

      {catalog?.error && <p className={detail.reason}>{catalog.error}</p>}

      <div className="aaBridgePolicyRow">
        <div className="aaBridgePolicyCopy">
          <span className="aaBridgePolicyTitle">{t('orches.policy.defaultModel')}</span>
          <span className="aaBridgePolicyHint">
            {t('orches.policy.defaultModelHint')}
          </span>
        </div>
        <select
          className="aaBridgeSelect"
          aria-label={t('orches.policy.defaultModel')}
          value={draft.defaultModel ?? ''}
          disabled={disabled || isSaving}
          onChange={(e) => {
            const val = e.target.value
            setDraft((prev) => {
              const { defaultModel: _, ...rest } = prev
              return val ? { ...rest, defaultModel: val } : rest
            })
          }}
        >
          <option value="">
            {catalog?.currentModel
              ? t('orches.policy.followDefaultWithValue', { value: catalog.currentModel })
              : t('orches.policy.followDefault')}
          </option>
          {modelOptions.map(opt => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
        </select>
      </div>

      {effortOptions.length > 0 && (
        <div className="aaBridgePolicyRow">
          <div className="aaBridgePolicyCopy">
            <span className="aaBridgePolicyTitle">{t('orches.policy.defaultEffort')}</span>
            <span className="aaBridgePolicyHint">
              {t('orches.policy.defaultEffortHint')}
            </span>
          </div>
          <select
            className="aaBridgeSelect"
            aria-label={t('orches.policy.defaultEffort')}
            value={draft.defaultReasoningEffort ?? ''}
            disabled={disabled || isSaving}
            onChange={(e) => {
              const val = e.target.value
              setDraft((prev) => {
                const { defaultReasoningEffort: _, ...rest } = prev
                return val ? { ...rest, defaultReasoningEffort: val } : rest
              })
            }}
          >
            <option value="">
              {catalog?.currentEffort
                ? t('orches.policy.followDefaultWithValue', { value: catalog.currentEffort })
                : t('orches.policy.followDefault')}
            </option>
            {effortOptions.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>
      )}

      <div className="aaBridgePolicyRow">
        <div className="aaBridgePolicyCopy">
          <span className="aaBridgePolicyTitle">{t('orches.policy.allowSelection')}</span>
          <span className="aaBridgePolicyHint">
            {t('orches.policy.allowSelectionHint')}
          </span>
        </div>
        <Switch
          label={t('orches.policy.allowSelection')}
          checked={draft.allowModelSelection}
          disabled={disabled || isSaving}
          onChange={(checked) => {
            setDraft(prev => ({ ...prev, allowModelSelection: checked }))
          }}
        />
      </div>

      {draft.allowModelSelection && (
        <div className="aaBridgeChecklistWrap">
          <div className="aaBridgeChecklistTop">
            <span className="aaBridgeChecklistLabel">
              {t('orches.policy.allowedModels')}
            </span>
            {modelOptions.length > 0 && (
              <div className="aaBridgeChecklistShortcuts">
                <button
                  type="button"
                  className="aaBridgeTextLinkBtn"
                  disabled={disabled || isSaving}
                  onClick={() => setDraft(prev => ({ ...prev, allowedModels: modelOptions.map(m => m.id) }))}
                >
                  {t('orches.policy.selectAll')}
                </button>
                <button
                  type="button"
                  className="aaBridgeTextLinkBtn"
                  disabled={disabled || isSaving}
                  onClick={() => setDraft(prev => ({ ...prev, allowedModels: [] }))}
                >
                  {t('orches.policy.clear')}
                </button>
              </div>
            )}
          </div>

          <div className="aaBridgeChecklistScroll">
            {modelOptions.length === 0 ? (
              <span className="aaBridgePolicyHint">
                {isInspecting
                  ? t('orches.policy.discovering')
                  : t('orches.policy.noModels')}
              </span>
            ) : (
              modelOptions.map(opt => (
                <div key={opt.id} className="aaBridgeChecklistItem">
                  <Checkbox
                    checked={draft.allowedModels.includes(opt.id)}
                    disabled={disabled || isSaving}
                    label={opt.label}
                    onChange={checked => toggleAllowedModel(opt.id, checked)}
                  />
                  <span className="aaBridgeChecklistItemId">{opt.id}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {missingAllowedModels && (
        <p className="aaBridgePolicyValidation">
          {t('orches.policy.validationEmpty')}
        </p>
      )}

      <div className="aaBridgePolicyFooter">
        <Button
          variant="primary"
          size="sm"
          disabled={disabled || busyAction !== null || !isDirty || missingAllowedModels}
          onClick={() => {
            void onAction(saveKey, {
              action: 'orchesSaveAgentPolicy',
              agentId: agent.agentId,
              policy: draft,
            })
          }}
        >
          {isSaving ? t('common.saving') : t('common.save')}
        </Button>
        {isDirty && (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || isSaving}
            onClick={() => setDraft(normalizePolicy(savedPolicy))}
          >
            {t('common.reset')}
          </Button>
        )}
      </div>
    </div>
  )
}

export function OrchesTab({
  orches,
  connector,
  connectorCtrl,
  launcher,
  disabled,
  mode = 'detailed',
  onState,
}: {
  orches: OrchesManagementState | undefined
  connector: ConnectorManagementState | undefined
  connectorCtrl: ConnectorController | undefined
  launcher: string
  disabled: boolean
  mode?: UiMode
  onState: (state: ManagementState) => void
}) {
  const isDetailed = mode === 'detailed'
  const { t, language } = usePanelI18n()
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({})
  const [uninstalledOpen, setUninstalledOpen] = useState(false)
  const [bindingsOpen, setBindingsOpen] = useState(false)

  const runOrchesAction = async (key: string, body: Record<string, unknown>) => {
    setBusyAction(key)
    setError('')
    try {
      const next = await callManagement(body)
      onState(next)
    } catch (caught) {
      setError(managementErrorText(caught, t))
    } finally {
      setBusyAction(null)
    }
  }

  const toggleExpand = (agent: ConnectorAgentSummary) => {
    const nextOpen = !expandedAgents[agent.agentId]
    setExpandedAgents(prev => ({ ...prev, [agent.agentId]: nextOpen }))
    if (
      nextOpen
      && agent.installed
      && agent.enabled
      && !orches?.agentCatalogs?.[agent.agentId]
      && busyAction === null
    ) {
      void runOrchesAction(`inspect:${agent.agentId}`, {
        action: 'orchesInspectAgentCatalog',
        agentId: agent.agentId,
        refresh: false,
      })
    }
  }

  const bindings = orches?.bindings ?? []
  const ownership = connector?.ownership ?? 'none'
  const connectorActive = ownership === 'managed'
    || (ownership === 'delegated' && connector?.desktop?.status !== 'installed')
  const otherAgents = [...(connector?.agents ?? [])]
    .filter(agent => agent.agentId !== 'dsh')
  const installedAgents = otherAgents
    .filter(agent => agent.installed || agent.enabled || agent.kind === 'custom')
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.agentId.localeCompare(b.agentId))
  const uninstalledAgents = otherAgents
    .filter(agent => !agent.installed && !agent.enabled && agent.kind !== 'custom')
    .sort((a, b) => a.agentId.localeCompare(b.agentId))

  const agentNameById = new Map((connector?.agents ?? []).map(agent => [agent.agentId, agent.name]))
  const installedCount = otherAgents.filter(agent => agent.installed).length
  const readyCount = otherAgents.filter(agent => agent.installed && agent.enabled).length
  const connectorBusy = connectorCtrl ? connectorCtrl.busyActions.size > 0 : false
  const isRescanning = connectorCtrl?.isActionBusy('refreshAgents') ?? false

  return (
    <>
      <div className="aaBridgeOrchesToolbar">
        <p className="aaBridgeOrchesSummary">
          {connectorActive
            ? (isDetailed
              ? t('orches.summaryActive', { installedCount, readyCount })
              : t('orches.simpleSummaryActive', { installedCount, readyCount }))
            : (isDetailed
              ? t('orches.summaryInactive')
              : t('orches.simpleSummaryInactive'))}
        </p>
        {connectorCtrl && connectorActive && (
          <Button
            variant="outline"
            size="sm"
            icon={<IconRefreshOutlineRegular size={13} />}
            disabled={disabled || connectorBusy}
            onClick={() => { void connectorCtrl.runAction('refreshAgents', { action: 'connectorRefreshAgents' }) }}
          >
            {isRescanning ? t('orches.rescanning') : t('orches.rescan')}
          </Button>
        )}
      </div>

      {error && <p className={detail.reason}>{error}</p>}

      {connectorActive && otherAgents.length > 0 ? (
        <div className="aaBridgeAccordionList" role="region" aria-label={t('orches.agentsRegion')}>
          {installedAgents.map((agent: ConnectorAgentSummary) => {
            const expanded = Boolean(expandedAgents[agent.agentId])
            const dot = agentDotState(agent)
            const statusLabel = !agent.installed && agent.kind === 'builtin'
              ? t('orches.agent.notInstalled')
              : agent.status === 'running'
                ? t('orches.agent.running')
                : agent.status === 'starting'
                  ? t('orches.agent.starting')
                  : agent.status === 'error'
                    ? t('orches.agent.error')
                    : t('orches.agent.disabled')
            const versionText = formatVersion(agent.version)
            const canToggle = ownership === 'managed' && (agent.installed || agent.kind === 'custom' || agent.enabled)
            const hasEndpoints = agent.installed || agent.enabled
            const route = `connector/${agent.agentId}`
            const acpCommand = `${launcher} --agent ${agent.agentId}`

            return (
              <div key={agent.agentId} className="aaBridgeAccordionGroup">
                <div className="aaBridgeAccordionHeader">
                  <button
                    type="button"
                    className="aaBridgeAccordionTrigger"
                    aria-expanded={expanded}
                    onClick={() => toggleExpand(agent)}
                  >
                    <div className="aaBridgeAccordionCopy">
                      <div className="aaBridgeAccordionTitle">{agent.name}</div>
                      <div className="aaBridgeAccordionMeta">
                        <StateDot state={dot} />
                        <span>{statusLabel}</span>
                        {isDetailed && (
                          <>
                            <span>·</span>
                            <code className="aaBridgeAccordionAgentId">{agent.agentId}</code>
                          </>
                        )}
                        {versionText && (
                          <>
                            <span>·</span>
                            <span>{versionText}</span>
                          </>
                        )}
                        {isDetailed && (
                          <>
                            <span>·</span>
                            <span>{t('orches.agent.protocols')}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </button>

                  <div className="aaBridgeAccordionRight">
                    {canToggle && connectorCtrl && (
                      <Switch
                        label={t('orches.agent.enableLabel', { name: agent.name })}
                        checked={agent.enabled}
                        disabled={disabled || connectorBusy}
                        onChange={checked => {
                          void connectorCtrl.runAction(`toggleAgent:${agent.agentId}`, {
                            action: 'connectorToggleAgent',
                            agentId: agent.agentId,
                            enabled: checked,
                          })
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className="aaBridgeAccordionChevronBtn"
                      aria-label={expanded
                        ? t('orches.agent.collapse', { name: agent.name })
                        : t('orches.agent.expand', { name: agent.name })}
                      aria-expanded={expanded}
                      data-open={expanded ? '' : undefined}
                      onClick={() => toggleExpand(agent)}
                    >
                      <IconChevronDownOutlineRegular size={14} />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="aaBridgeAccordionBody">
                    {hasEndpoints ? (
                      <>
                        {isDetailed && (
                          <>
                            <div className="aaBridgeAccordionSubRow">
                              <div className="aaBridgeAccordionSubCopy">
                                <code className="aaBridgeAccordionSubCode">{route}</code>
                                <span className="aaBridgeAccordionSubHint">
                                  {t('orches.agent.routeHint')}
                                </span>
                              </div>
                              <CopyActionButton
                                text={route}
                                label={t('orches.agent.copyRoute')}
                                copiedLabel={t('common.copied')}
                              />
                            </div>

                            <div className="aaBridgeAccordionSubRow">
                              <div className="aaBridgeAccordionSubCopy">
                                <code className="aaBridgeAccordionSubCode">{acpCommand}</code>
                                <span className="aaBridgeAccordionSubHint">
                                  {t('orches.agent.acpHint')}
                                </span>
                              </div>
                              <CopyActionButton
                                text={acpCommand}
                                label={t('orches.agent.copyAcp')}
                                copiedLabel={t('common.copied')}
                              />
                            </div>
                          </>
                        )}

                        <AgentModelPolicySection
                          agent={agent}
                          savedPolicy={orches?.agentPolicies?.[agent.agentId]}
                          catalog={orches?.agentCatalogs?.[agent.agentId]}
                          busyAction={busyAction}
                          disabled={disabled}
                          onAction={runOrchesAction}
                        />
                      </>
                    ) : (
                      <div className="aaBridgeAccordionSubRow">
                        <span className="aaBridgeAccordionSubHint">
                          {t('orches.agent.notDetectedHint')}
                        </span>
                      </div>
                    )}

                    {agent.lastError && (
                      <div className="aaBridgeAccordionSubRow">
                        <p className={detail.reason}>{agent.lastError}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {uninstalledAgents.length > 0 && (
            <div className="aaBridgeAccordionGroup">
              <div className="aaBridgeAccordionHeader">
                <button
                  type="button"
                  className="aaBridgeAccordionTrigger"
                  aria-expanded={uninstalledOpen}
                  onClick={() => setUninstalledOpen(current => !current)}
                >
                  <div className="aaBridgeAccordionCopy">
                    <div className="aaBridgeAccordionTitle">{t('orches.agent.notInstalled')}</div>
                    <div className="aaBridgeAccordionMeta">
                      <span>
                        {tCount(t, uninstalledAgents.length, 'orches.uninstalledSummary.one', 'orches.uninstalledSummary.other')}
                      </span>
                    </div>
                  </div>
                </button>

                <div className="aaBridgeAccordionRight">
                  <button
                    type="button"
                    className="aaBridgeAccordionChevronBtn"
                    aria-label={uninstalledOpen ? t('orches.collapseUninstalled') : t('orches.expandUninstalled')}
                    aria-expanded={uninstalledOpen}
                    data-open={uninstalledOpen ? '' : undefined}
                    onClick={() => setUninstalledOpen(current => !current)}
                  >
                    <IconChevronDownOutlineRegular size={14} />
                  </button>
                </div>
              </div>

              {uninstalledOpen && (
                <div className="aaBridgeAccordionBody">
                  {uninstalledAgents.map((agent: ConnectorAgentSummary) => (
                    <div key={agent.agentId} className="aaBridgeAccordionSubRow">
                      <div className="aaBridgeAccordionSubCopy">
                        <span className="aaBridgeAccordionSubTitle">{agent.name}</span>
                        <div className="aaBridgeAccordionMeta">
                          <StateDot state="warning" />
                          <span>{t('orches.agent.notInstalled')}</span>
                          {isDetailed && (
                            <>
                              <span>·</span>
                              <code className="aaBridgeAccordionAgentId">{agent.agentId}</code>
                              <span>·</span>
                              <span>{t('orches.agent.protocols')}</span>
                            </>
                          )}
                        </div>
                        {agent.lastError && <p className={detail.reason}>{agent.lastError}</p>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="aaBridgeCard">
          <div className="aaBridgeRowCopy">
            <span className="aaBridgeName">{t('orches.emptyTitle')}</span>
            <span className="aaBridgeSecondary">
              {connectorActive
                ? t('orches.emptyRescanDesc')
                : t('orches.emptySignInDesc')}
            </span>
          </div>
        </div>
      )}

      {isDetailed && (
        <ExpandableCard
          label={t('orches.bindingsTitle')}
          badge={tCount(t, bindings.length, 'orches.bindingsCount.one', 'orches.bindingsCount.other')}
          description={t('orches.bindingsHint')}
          actions={bindings.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              className={detail.danger}
              icon={<IconTrashOutlineRegular size={13} />}
              disabled={disabled || busyAction !== null}
              onClick={() => { void runOrchesAction('clear', { action: 'orchesClearBindings' }) }}
            >
              {busyAction === 'clear' ? t('orches.clearingBindings') : t('orches.clearBindings')}
            </Button>
          ) : undefined}
          open={bindingsOpen}
          onToggle={() => setBindingsOpen(current => !current)}
          expandLabel={t('orches.expandBindings')}
          collapseLabel={t('orches.collapseBindings')}
        >
          {bindings.length === 0 ? (
            <div className="aaBridgeExpandCardRow">
              <div className="aaBridgeExpandCardRowCopy">
                <span className={field.hint}>{t('orches.bindingsEmpty')}</span>
              </div>
            </div>
          ) : (
            bindings.map((binding) => {
              const agentLabel = agentNameById.get(binding.agentId) ?? binding.agentId
              const primaryTitle = binding.title || binding.parentTitle || agentLabel
              const shortCwd = formatBindingCwd(binding.cwd)
              const formattedTime = formatBindingTimestamp(binding.updatedAt, language)
              const parsedTime = Date.parse(binding.updatedAt)
              const fullTime = Number.isNaN(parsedTime)
                ? binding.updatedAt
                : new Date(parsedTime).toLocaleString(language)
              const fromSessionText = binding.parentTitle && binding.parentTitle !== primaryTitle
                ? t('orches.binding.fromSession', { title: binding.parentTitle })
                : ''
              const metaTooltip = [binding.parentTitle, binding.cwd, fullTime].filter(Boolean).join(' · ')
              const metaText = [fromSessionText, shortCwd, formattedTime].filter(Boolean).join(' · ')
              return (
                <div key={binding.dshSessionId} className="aaBridgeExpandCardRow">
                  <div className="aaBridgeExpandCardRowCopy">
                    <span className="aaBridgeControlTitleRow">
                      <span className={field.label}>{primaryTitle}</span>
                      {primaryTitle !== agentLabel && (
                        <Tag tone="neutral" className="aaBridgeStatusTag">{agentLabel}</Tag>
                      )}
                      {binding.name && binding.name !== primaryTitle && (
                        <Tag tone="neutral" className="aaBridgeStatusTag">{binding.name}</Tag>
                      )}
                      {binding.modelId && (
                        <Tag tone="neutral" className="aaBridgeStatusTag">{binding.modelId}</Tag>
                      )}
                      {binding.reasoningEffort && (
                        <Tag tone="neutral" className="aaBridgeStatusTag">{binding.reasoningEffort}</Tag>
                      )}
                    </span>
                    {metaText && (
                      <span className={field.hint} title={metaTooltip || undefined}>
                        {metaText}
                      </span>
                    )}
                    <span
                      className={detail.subjectSpec}
                      title={`DSH: ${binding.dshSessionId} → Connector: ${binding.connectorSessionId}`}
                    >
                      {`DSH ${shortenSessionId(binding.dshSessionId)} → ${shortenSessionId(binding.connectorSessionId)}`}
                    </span>
                  </div>
                  <div className="aaBridgeControlEnd">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={disabled || busyAction !== null}
                      onClick={() => {
                        void runOrchesAction(`remove:${binding.dshSessionId}`, {
                          action: 'orchesRemoveBinding',
                          dshSessionId: binding.dshSessionId,
                        })
                      }}
                    >
                      {t('orches.unbind')}
                    </Button>
                  </div>
                </div>
              )
            })
          )}
        </ExpandableCard>
      )}
    </>
  )
}
