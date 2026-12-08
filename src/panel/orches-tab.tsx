/**
 * Orches (Multi-Agent Connector Proxy & ACP Host) management tab inside Agent Bridge panel.
 * Houses all Connector-discovered local agents (Orches model routes + external ACP commands),
 * Orches proxy toggle, and persistent child session bindings.
 */
import { useEffect, useState } from 'react'
import {
  Button, Checkbox, DisclosureRow, IconChevronDownOutlineRegular, IconRefreshOutlineRegular,
  IconTrashOutlineRegular, StateDot, Switch, Tag, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { CopyActionButton, ToggleRow } from './controls.js'
import type { ConnectorController } from './connector-section.js'
import { callManagement, managementErrorText } from './management-client.js'
import { detail, field } from './official-styles.js'
import type {
  ConnectorAgentSummary, ConnectorManagementState, ManagementState,
  OrchesAgentCatalogSummary, OrchesAgentModelPolicy, OrchesManagementState,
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
  t,
  onAction,
}: {
  agent: ConnectorAgentSummary
  savedPolicy: OrchesAgentModelPolicy | undefined
  catalog: OrchesAgentCatalogSummary | undefined
  busyAction: string | null
  disabled: boolean
  t: (chinese: string, english: string) => string
  onAction: (key: string, body: Record<string, unknown>) => Promise<void>
}) {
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
        <span className="aaBridgePolicyHeading">{t('模型选择', 'Model Selection')}</span>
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
          {isInspecting ? t('加载中…', 'Loading…') : t('刷新模型', 'Refresh models')}
        </Button>
      </div>

      {catalog?.error && <p className={detail.reason}>{catalog.error}</p>}

      <div className="aaBridgePolicyRow">
        <div className="aaBridgePolicyCopy">
          <span className="aaBridgePolicyTitle">{t('默认模型', 'Default model')}</span>
          <span className="aaBridgePolicyHint">
            {t('主会话未指定模型时使用此项。', 'Used when the main conversation does not specify a model.')}
          </span>
        </div>
        <select
          className="aaBridgeSelect"
          aria-label={t('默认模型', 'Default model')}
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
              ? t(`跟随 Agent 默认 (${catalog.currentModel})`, `Follow agent default (${catalog.currentModel})`)
              : t('跟随 Agent 默认', 'Follow agent default')}
          </option>
          {modelOptions.map(opt => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
        </select>
      </div>

      {effortOptions.length > 0 && (
        <div className="aaBridgePolicyRow">
          <div className="aaBridgePolicyCopy">
            <span className="aaBridgePolicyTitle">{t('默认思考程度', 'Default reasoning effort')}</span>
            <span className="aaBridgePolicyHint">
              {t('主会话未指定思考程度时使用此项。', 'Used when the main conversation does not specify a reasoning effort.')}
            </span>
          </div>
          <select
            className="aaBridgeSelect"
            aria-label={t('默认思考程度', 'Default reasoning effort')}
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
                ? t(`跟随 Agent 默认 (${catalog.currentEffort})`, `Follow agent default (${catalog.currentEffort})`)
                : t('跟随 Agent 默认', 'Follow agent default')}
            </option>
            {effortOptions.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>
      )}

      <div className="aaBridgePolicyRow">
        <div className="aaBridgePolicyCopy">
          <span className="aaBridgePolicyTitle">{t('允许主会话选择模型与思考程度', 'Allow main session to choose model and effort')}</span>
          <span className="aaBridgePolicyHint">
            {t(
              '开启后，主会话可从下方授权模型中，为委派给此 Agent 的任务选择模型和思考程度。保存后立即对新任务生效。',
              'When enabled, the main conversation can choose a model and reasoning effort from the authorized list below. Applies immediately to new delegations after saving.',
            )}
          </span>
        </div>
        <Switch
          label={t('允许主会话选择模型与思考程度', 'Allow main session to choose model and effort')}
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
              {t('主会话可选择的模型', 'Models available to main session')}
            </span>
            {modelOptions.length > 0 && (
              <div className="aaBridgeChecklistShortcuts">
                <button
                  type="button"
                  className="aaBridgeTextLinkBtn"
                  disabled={disabled || isSaving}
                  onClick={() => setDraft(prev => ({ ...prev, allowedModels: modelOptions.map(m => m.id) }))}
                >
                  {t('全选', 'Select all')}
                </button>
                <button
                  type="button"
                  className="aaBridgeTextLinkBtn"
                  disabled={disabled || isSaving}
                  onClick={() => setDraft(prev => ({ ...prev, allowedModels: [] }))}
                >
                  {t('清空', 'Clear')}
                </button>
              </div>
            )}
          </div>

          <div className="aaBridgeChecklistScroll">
            {modelOptions.length === 0 ? (
              <span className="aaBridgePolicyHint">
                {isInspecting
                  ? t('正在读取该 Agent 支持的模型列表…', 'Discovering models exposed by this agent…')
                  : t('暂未发现可选模型；点击右上角「刷新模型」获取。', 'No models discovered yet; click Refresh models above.')}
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
          {t('保存前请至少选择一个模型。', 'Select at least one model before saving.')}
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
          {isSaving ? t('保存中…', 'Saving…') : t('保存', 'Save')}
        </Button>
        {isDirty && (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || isSaving}
            onClick={() => setDraft(normalizePolicy(savedPolicy))}
          >
            {t('重置', 'Reset')}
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
  language,
  disabled,
  onState,
}: {
  orches: OrchesManagementState | undefined
  connector: ConnectorManagementState | undefined
  connectorCtrl: ConnectorController | undefined
  launcher: string
  language: string
  disabled: boolean
  onState: (state: ManagementState) => void
}) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [busyAction, setBusyAction] = useState<'toggle' | 'clear' | string | null>(null)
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
      setError(managementErrorText(caught, language))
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

  const orchesEnabled = orches?.enabled ?? true
  const bindings = orches?.bindings ?? []
  const ownership = connector?.ownership ?? 'none'
  const otherAgents = [...(connector?.agents ?? [])]
    .filter(agent => agent.agentId !== 'dsh')
  const installedAgents = otherAgents
    .filter(agent => agent.installed || agent.enabled || agent.kind === 'custom')
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.agentId.localeCompare(b.agentId))
  const uninstalledAgents = otherAgents
    .filter(agent => !agent.installed && !agent.enabled && agent.kind !== 'custom')
    .sort((a, b) => a.agentId.localeCompare(b.agentId))

  const installedCount = otherAgents.filter(agent => agent.installed).length
  const readyCount = otherAgents.filter(agent => agent.installed && agent.enabled).length
  const connectorBusy = connectorCtrl ? connectorCtrl.busyActions.size > 0 : false
  const isRescanning = connectorCtrl?.isActionBusy('refreshAgents') ?? false

  return (
    <>
      <div className="aaBridgeOrchesToolbar">
        <p className="aaBridgeOrchesSummary">
          {ownership === 'managed' || ownership === 'delegated'
            ? t(
                `本机已发现 ${installedCount} 个 Agent（${readyCount} 个已启用），支持 Orches 子 Agent 协同与 ACP 客户端连接。`,
                `Detected ${installedCount} local agents (${readyCount} enabled) for Orches orchestration and ACP access.`,
              )
            : t(
                'Connector 未激活，请在「连接」页登录或等待 Agents Anywhere Connector 就绪。',
                'Connector is inactive. Sign in on the Connections tab or wait for Connector to become ready.',
              )}
        </p>
        {connectorCtrl && (ownership === 'managed' || ownership === 'delegated') && (
          <Button
            variant="outline"
            size="sm"
            icon={<IconRefreshOutlineRegular size={13} />}
            disabled={disabled || connectorBusy}
            onClick={() => { void connectorCtrl.runAction('refreshAgents', { action: 'connectorRefreshAgents' }) }}
          >
            {isRescanning ? t('扫描中…', 'Rescanning…') : t('重新扫描', 'Rescan')}
          </Button>
        )}
      </div>

      <ToggleRow
        label={t('启用 Orches 多 Agent 协同', 'Enable Orches multi-agent orchestration')}
        badge={
          orchesEnabled
            ? t(`${readyCount} 个可用`, `${readyCount} ready`)
            : t('已停用', 'Disabled')
        }
        description={t(
          '在 DSH 内以原生子 Agent 形态协同其他本机 Agent，支持实时流式查看、原生工具卡片与审批冒泡；同时可通过下方 ACP 命令接入支持 ACP 协议的外部客户端。',
          'Orchestrate other local agents inside DSH as native subagents with live output, tool cards, and approval bubbling, or connect external ACP clients via the commands below.',
        )}
        checked={orchesEnabled}
        disabled={disabled || busyAction !== null}
        onChange={checked => { void runOrchesAction('toggle', { action: 'orchesToggle', enabled: checked }) }}
      />

      {error && <p className={detail.reason}>{error}</p>}

      {(ownership === 'managed' || ownership === 'delegated') && otherAgents.length > 0 ? (
        <div className="aaBridgeAccordionList" role="region" aria-label={t('本机 Agent 列表', 'Local agents list')}>
          {installedAgents.map((agent: ConnectorAgentSummary) => {
            const expanded = Boolean(expandedAgents[agent.agentId])
            const dot = agentDotState(agent)
            const statusLabel = !agent.installed && agent.kind === 'builtin'
              ? t('未安装', 'Not installed')
              : agent.status === 'running'
                ? t('运行中', 'Running')
                : agent.status === 'starting'
                  ? t('启动中', 'Starting')
                  : agent.status === 'error'
                    ? t('异常', 'Error')
                    : t('未启用', 'Disabled')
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
                        <span>·</span>
                        <code className="aaBridgeAccordionAgentId">{agent.agentId}</code>
                        {versionText && (
                          <>
                            <span>·</span>
                            <span>{versionText}</span>
                          </>
                        )}
                        <span>·</span>
                        <span>{t('AAP / ACP', 'AAP / ACP')}</span>
                      </div>
                    </div>
                  </button>

                  <div className="aaBridgeAccordionRight">
                    {canToggle && connectorCtrl && (
                      <Switch
                        label={t(`启用 ${agent.name}`, `Enable ${agent.name}`)}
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
                      aria-label={expanded ? t(`收起 ${agent.name} 详情`, `Collapse ${agent.name}`) : t(`展开 ${agent.name} 详情`, `Expand ${agent.name}`)}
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
                        <div className="aaBridgeAccordionSubRow">
                          <div className="aaBridgeAccordionSubCopy">
                            <code className="aaBridgeAccordionSubCode">{route}</code>
                            <span className="aaBridgeAccordionSubHint">
                              {t(
                                'Orches 协作路由 · 可在主会话中将任务委派给此 Agent',
                                'Orches route · Delegate tasks to this agent from DSH conversations',
                              )}
                            </span>
                          </div>
                          <CopyActionButton
                            text={route}
                            label={t('复制路由', 'Copy route')}
                            copiedLabel={t('已复制', 'Copied')}
                          />
                        </div>

                        <div className="aaBridgeAccordionSubRow">
                          <div className="aaBridgeAccordionSubCopy">
                            <code className="aaBridgeAccordionSubCode">{acpCommand}</code>
                            <span className="aaBridgeAccordionSubHint">
                              {t(
                                'ACP 客户端命令 · 在外部 ACP 客户端中填入此命令，通过 Connector 连接此 Agent',
                                'ACP client command · Configure in external ACP clients to connect via Connector',
                              )}
                            </span>
                          </div>
                          <CopyActionButton
                            text={acpCommand}
                            label={t('复制 ACP 命令', 'Copy ACP')}
                            copiedLabel={t('已复制', 'Copied')}
                          />
                        </div>

                        <AgentModelPolicySection
                          agent={agent}
                          savedPolicy={orches?.agentPolicies?.[agent.agentId]}
                          catalog={orches?.agentCatalogs?.[agent.agentId]}
                          busyAction={busyAction}
                          disabled={disabled}
                          t={t}
                          onAction={runOrchesAction}
                        />
                      </>
                    ) : (
                      <div className="aaBridgeAccordionSubRow">
                        <span className="aaBridgeAccordionSubHint">
                          {t(
                            '本机暂未检测到该 Agent；安装后点击右上角「重新扫描」即可识别并启用。',
                            'Not detected locally yet; install it and click Rescan above to enable.',
                          )}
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
                    <div className="aaBridgeAccordionTitle">{t('未安装', 'Not installed')}</div>
                    <div className="aaBridgeAccordionMeta">
                      <span>
                        {t(
                          `${uninstalledAgents.length} 个 Agent · 安装后点击右上角「重新扫描」即可启用`,
                          `${uninstalledAgents.length} agents · Install and click Rescan to enable`,
                        )}
                      </span>
                    </div>
                  </div>
                </button>

                <div className="aaBridgeAccordionRight">
                  <button
                    type="button"
                    className="aaBridgeAccordionChevronBtn"
                    aria-label={uninstalledOpen ? t('收起未安装 Agent', 'Collapse uninstalled agents') : t('展开未安装 Agent', 'Expand uninstalled agents')}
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
                          <span>{t('未安装', 'Not installed')}</span>
                          <span>·</span>
                          <code className="aaBridgeAccordionAgentId">{agent.agentId}</code>
                          <span>·</span>
                          <span>{t('AAP / ACP', 'AAP / ACP')}</span>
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
            <span className="aaBridgeName">{t('暂无本机 Agent', 'No local agents found')}</span>
            <span className="aaBridgeSecondary">
              {ownership === 'managed' || ownership === 'delegated'
                ? t(
                    '安装外部 Agent CLI 后，点击右上角「重新扫描」即可在列表中看到它们。',
                    'Install supported local agent CLIs and click Rescan above.',
                  )
                : t(
                    '完成 Connector 授权后，即可在此统一管理本机发现的所有 Agent。',
                    'Sign in to Connector to discover and manage local agents here.',
                  )}
            </span>
          </div>
        </div>
      )}

      <DisclosureRow
        title={t('会话绑定（持久化上下文）', 'Session bindings (persistent context)')}
        icon={<IconChevronDownOutlineRegular />}
        previewChevron={false}
        open={bindingsOpen}
        expandable
        expandOnRowClick
        collapsedContent={
          <span className="aaBridgeDisclosureSummary">
            {t(`${bindings.length} 条绑定`, `${bindings.length} bindings`)}
          </span>
        }
        onToggle={() => setBindingsOpen(current => !current)}
      >
        <div className="aaBridgeDisclosureBody">
          {bindings.length > 0 && (
            <div className="aaBridgeActions">
              <Button
                variant="outline"
                size="sm"
                icon={<IconTrashOutlineRegular size={13} />}
                disabled={disabled || busyAction !== null}
                onClick={() => { void runOrchesAction('clear', { action: 'orchesClearBindings' }) }}
              >
                {busyAction === 'clear' ? t('清空中…', 'Clearing…') : t('清空全部绑定', 'Clear all')}
              </Button>
            </div>
          )}
          <p className={field.hint}>{t(
            '每个 DSH 子 Agent 会话（或工具委派会话）都会持久绑定对应的外部 Connector 会话，重启插件后仍可继续多轮追问。',
            'Each DSH child session (or delegated task) stays mapped to its external Connector session across restarts for multi-turn follow-ups.',
          )}</p>
          {bindings.length === 0 ? (
            <p className={field.hint}>{t('尚无会话绑定。通过 connector/<agentId> 发起协作后会自动记录。', 'No bindings yet. Delegating to connector/<agentId> records one automatically.')}</p>
          ) : (
            bindings.map(binding => (
              <div key={binding.dshSessionId} className={field.field}>
                <div className={field.head}>
                  <span className={field.label}>
                    <code>{binding.agentId}</code>
                    {binding.modelId && (
                      <Tag tone="neutral" className="aaBridgeStatusTag">
                        {binding.modelId}
                      </Tag>
                    )}
                    {binding.reasoningEffort && (
                      <Tag tone="neutral" className="aaBridgeStatusTag">
                        {binding.reasoningEffort}
                      </Tag>
                    )}
                    <Tag tone="neutral" className="aaBridgeStatusTag">
                      {binding.updatedAt}
                    </Tag>
                  </span>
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
                    {t('解除绑定', 'Unbind')}
                  </Button>
                </div>
                <p className={field.hint}>
                  DSH: <code>{binding.dshSessionId}</code> → Connector: <code>{binding.connectorSessionId}</code>
                </p>
              </div>
            ))
          )}
        </div>
      </DisclosureRow>
    </>
  )
}
