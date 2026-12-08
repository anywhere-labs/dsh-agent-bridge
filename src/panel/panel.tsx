/**
 * Agent Bridge management UI styled after Tokens Anywhere with official `@deepseek-ai/dsh-client-ui-primitives`
 * components: Hero card at the top, followed by `SegmentedTabs` switching official `field.*`, `DisclosureRow`,
 * `SettingsForm` / `SettingsValueField`, `Switch`, `Tag`, and `detail.*` blocks.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button, IconRefreshOutlineRegular, IconTrashOutlineRegular,
  SegmentedTabs, SettingsForm, SettingsValueField, StateDot, Switch, Tag, type SegmentedTab,
} from '@deepseek-ai/dsh-client-ui-primitives'
import nextIcon from './icons/next.png'
import betaIcon from './icons/beta.png'
import officialIcon from './icons/official.png'
import { applicationDisplay, applicationTooltip, formatApplicationIssue, formatDetectionSummary } from './applications-view.js'
import { latestConnectionState, watchConnections, type LiveStatus } from './connections.js'
import {
  ConnectorHeroCard, ConnectorPairingsCard, ConnectorResourcesGroup, ConnectorSettingsGroup,
  useConnectorController, type ConnectorStateMode,
} from './connector-section.js'
import {
  ControlRow, CopyActionButton, ExpandableCard, ExpandableRow, FactRow, RefreshIconButton,
  SettingsGroup, ToggleRow,
} from './controls.js'
import { LogSourceTabs, LogsSection, type LogViewMode } from './logs-section.js'
import { callManagement, ManagementError, managementErrorText, readManagementWhenReady } from './management-client.js'
import { OrchesTab } from './orches-tab.js'
import { cua, detail, field } from './official-styles.js'
import type { BridgePlacement, PlacementSettings } from './placement.js'
import {
  CONNECTIONS_PATH, type ApplicationDetectionSummary, type ConnectionState, type ManagementState,
  type StartupSettings,
} from '../management-contract.js'

type Translate = (zh: string, en: string) => string
type Action = 'check' | 'save' | 'saveRouter' | 'repair' | 'preference' | 'application' | 'detectApplications' | 'removeApplication'
type BridgeTab = 'connections' | 'autostart' | 'settings' | 'logs' | 'orches'
export type PanelFrame = 'section' | 'page' | 'view'

const applicationIcons = { next: nextIcon, beta: betaIcon, official: officialIcon, other: undefined }

const CHECK_LABELS: Record<string, string> = {
  Launcher: '启动脚本', Plugin: '插件文件', Runtime: '运行环境',
  'Startup settings': '启动设置', 'Router settings': '监听端口设置', 'Connector settings': 'Connector 设置',
}

function validPortInput(text: string): { valid: boolean; port: number } {
  const trimmed = text.trim()
  if (trimmed === '') return { valid: true, port: 0 }
  const port = Number(trimmed)
  const valid = Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65535))
  return { valid, port }
}

function extractUrlPort(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).port || undefined
  } catch {
    return undefined
  }
}

const SETTINGS_SYNC_ACTIONS = new Set<Action>(['preference', 'application', 'save', 'removeApplication', 'check'])

function actionLocks(action: Action): readonly string[] {
  switch (action) {
    case 'preference':
    case 'application':
    case 'save':
      return ['autostart-settings']
    case 'detectApplications':
      return ['autostart-apps']
    case 'removeApplication':
      return ['autostart-apps', 'autostart-settings']
    case 'saveRouter':
      return ['router']
    case 'check':
    case 'repair':
      return ['diagnostics']
  }
}

function mergeManagementActionState(
  action: Action,
  previous: ManagementState | undefined,
  value: ManagementState,
): ManagementState {
  if (!previous) return value
  switch (action) {
    case 'saveRouter': {
      const { routerPortOverridden: _ro, aap: _aap, ...rest } = previous
      return {
        ...rest,
        routerSettings: value.routerSettings,
        checks: value.checks,
        ...(value.routerPortOverridden !== undefined ? { routerPortOverridden: value.routerPortOverridden } : {}),
        ...(value.aap !== undefined ? { aap: value.aap } : {}),
      }
    }
    case 'preference':
    case 'application':
    case 'save': {
      const { defaultApp: _da, applications: _apps, ...rest } = previous
      return {
        ...rest,
        settings: value.settings,
        checks: value.checks,
        desktopAvailable: value.desktopAvailable,
        cliAvailable: value.cliAvailable,
        ...(value.applications !== undefined ? { applications: value.applications } : {}),
        ...(value.defaultApp !== undefined ? { defaultApp: value.defaultApp } : {}),
      }
    }
    case 'detectApplications':
    case 'removeApplication': {
      const { defaultApp: _da, applications: _apps, applicationDetection: _ad, ...rest } = previous
      return {
        ...rest,
        settings: value.settings,
        checks: value.checks,
        ...(value.applications !== undefined ? { applications: value.applications } : {}),
        ...(value.defaultApp !== undefined ? { defaultApp: value.defaultApp } : {}),
        ...(value.applicationDetection !== undefined ? { applicationDetection: value.applicationDetection } : {}),
      }
    }
    case 'check':
    case 'repair':
      return {
        ...value,
        live: latestConnectionState(previous.live, value.live),
      }
  }
}

export function Panel({ language, frame = 'section', placement }: {
  language: string
  frame?: PanelFrame
  placement?: BridgePlacement
}) {
  const zh = language.startsWith('zh')
  const t: Translate = (chinese, english) => zh ? chinese : english
  const navId = useId()

  const [state, setState] = useState<ManagementState>()
  const [draft, setDraft] = useState<StartupSettings>()
  const [routerPortText, setRouterPortText] = useState('')
  const [busy, setBusy] = useState<ReadonlySet<Action>>(new Set())
  const [error, setError] = useState<unknown>('')
  const [saveError, setSaveError] = useState('')
  const [routerSaveError, setRouterSaveError] = useState('')
  const [preferenceError, setPreferenceError] = useState('')
  const [applicationError, setApplicationError] = useState('')
  const [detection, setDetection] = useState<ApplicationDetectionSummary>()
  const [removingId, setRemovingId] = useState<string>()
  const [managingApps, setManagingApps] = useState(false)
  const [pendingEnabled, setPendingEnabled] = useState<boolean>()
  const [pendingDefaultApp, setPendingDefaultApp] = useState<string>()
  const [selectedTab, setSelectedTab] = useState<BridgeTab>('connections')
  const [logView, setLogView] = useState<LogViewMode>('all')
  const [aapDetailsOpen, setAapDetailsOpen] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState<boolean | undefined>(undefined)
  const [live, setLive] = useState<ConnectionState>()
  const [liveStatus, setLiveStatus] = useState<LiveStatus>('connecting')
  const [refreshError, setRefreshError] = useState('')
  const [refreshing, setRefreshing] = useState(false)

  const liveSequence = useRef(0)
  const refreshRequest = useRef<AbortController | undefined>(undefined)
  const running = useRef(new Set<Action>())
  const runningLocks = useRef(new Set<string>())
  const latestStateRef = useRef<ManagementState | undefined>(undefined)
  latestStateRef.current = state
  const mounted = useRef(true)
  const managementLoaded = useRef(false)

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    managementLoaded.current = false
    let loading = false
    let retryOnConnection = true
    async function load() {
      if (managementLoaded.current || loading || controller.signal.aborted) return
      loading = true
      setError('')
      try {
        const value = await readManagementWhenReady(controller.signal)
        if (!controller.signal.aborted) {
          managementLoaded.current = true
          setState(value)
          setDraft(value.settings)
          setRouterPortText(value.routerSettings.port === 0 ? '' : String(value.routerSettings.port))
        }
      } catch (cause) {
        retryOnConnection = cause instanceof ManagementError && cause.kind === 'unavailable'
        if (cause instanceof ManagementError && cause.kind === 'unavailable' && cause.status === 404) {
          placement?.clear()
        }
        if (!controller.signal.aborted) setError(cause)
      } finally { loading = false }
    }
    const unwatch = watchConnections(value => {
      liveSequence.current++
      setLive(previous => latestConnectionState(previous, value))
      setRefreshError('')
      if (retryOnConnection) void load()
    }, setLiveStatus, () => { placement?.clear() })
    void load()
    return () => { mounted.current = false; controller.abort(); unwatch(); refreshRequest.current?.abort() }
  }, [])

  const applyConnectorState = useCallback((next: ManagementState, mode: ConnectorStateMode) => {
    setState(previous => {
      if (!previous) return next
      const aapChanged = next.aap?.instanceId !== previous.aap?.instanceId
        || next.aap?.routerUrl !== previous.aap?.routerUrl
      if (mode === 'poll') {
        if (!aapChanged && JSON.stringify(previous.connector) === JSON.stringify(next.connector)) return previous
        const { connector: _prev, aap: _prevAap, ...rest } = previous
        return {
          ...rest,
          ...(next.connector ? { connector: next.connector } : {}),
          ...(next.aap ? { aap: next.aap } : {}),
          ...(aapChanged ? { live: latestConnectionState(previous.live, next.live) } : {}),
        }
      }
      const { connector: _prev, aap: _prevAap, ...rest } = previous
      return {
        ...rest,
        ...(next.connector ? { connector: next.connector } : {}),
        ...(next.aap ? { aap: next.aap } : {}),
        checks: next.checks,
        live: latestConnectionState(previous.live, next.live),
      }
    })
  }, [])

  const connectorCtrl = useConnectorController(state?.connector, language, applyConnectorState)
  const appCount = state?.applications?.length ?? 0
  const autoStartActive = pendingEnabled ?? state?.settings.enabled ?? false

  useEffect(() => {
    if (appCount === 0 || !autoStartActive) setManagingApps(false)
  }, [appCount, autoStartActive])

  async function refreshConnections() {
    if (refreshRequest.current) return
    const controller = new AbortController()
    refreshRequest.current = controller
    const sequence = liveSequence.current
    setRefreshing(true)
    setRefreshError('')
    try {
      const response = await fetch(CONNECTIONS_PATH, { cache: 'no-store', signal: controller.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const value = await response.json() as ConnectionState
      if (mounted.current && sequence === liveSequence.current) setLive(previous => latestConnectionState(previous, value))
    } catch (cause) {
      if (!controller.signal.aborted) setRefreshError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      refreshRequest.current = undefined
      if (mounted.current) setRefreshing(false)
    }
  }

  async function act(action: Action, settings?: StartupSettings, applicationId?: string) {
    const locks = actionLocks(action)
    if (locks.some(lock => runningLocks.current.has(lock))) return
    running.current.add(action)
    for (const lock of locks) runningLocks.current.add(lock)
    setBusy(new Set(running.current))
    const setActionError = action === 'preference' ? setPreferenceError
      : action === 'application' || action === 'detectApplications' || action === 'removeApplication' ? setApplicationError
        : action === 'save' ? setSaveError
          : action === 'saveRouter' ? setRouterSaveError : setError
    setActionError('')
    if (action === 'preference') setPendingEnabled(settings?.enabled)
    if (action === 'application') setPendingDefaultApp(settings?.defaultApp)
    if (action === 'removeApplication') setRemovingId(applicationId)
    const autosave = action === 'preference' || action === 'application'
    try {
      const value = await callManagement(action === 'check' ? undefined
        : action === 'detectApplications' ? { action: 'detectApplications' }
          : action === 'removeApplication' ? { action: 'removeApplication', applicationId }
            : action === 'saveRouter' ? { action: 'saveRouter', routerSettings: { port: validPortInput(routerPortText).port } }
              : action === 'save' || autosave ? { action: 'save', settings: settings ?? draft } : { action })
      if (!mounted.current) return
      managementLoaded.current = true
      const prevSavedTimeout = latestStateRef.current?.settings.timeoutSeconds
      setState(previous => mergeManagementActionState(action, previous, value))
      if (action === 'detectApplications') {
        setDetection(value.applicationDetection)
      } else if (action === 'removeApplication' && applicationId) {
        setDetection(previous => previous ? { ...previous, results: previous.results.filter(result => result.id !== applicationId) } : undefined)
      } else if (action === 'check') {
        const present = new Set((value.applications ?? []).map(app => app.id))
        setDetection(previous => previous ? { ...previous, results: previous.results.filter(result => present.has(result.id)) } : undefined)
      }
      if (action === 'saveRouter') {
        setRouterPortText(value.routerSettings.port === 0 ? '' : String(value.routerSettings.port))
      }
      if (SETTINGS_SYNC_ACTIONS.has(action)) {
        setDraft(previous => {
          if (!previous || action === 'save') return value.settings
          const timeoutSeconds = previous.timeoutSeconds === prevSavedTimeout
            ? value.settings.timeoutSeconds : previous.timeoutSeconds
          return { ...value.settings, timeoutSeconds }
        })
      }
    } catch (cause) {
      if (!mounted.current) return
      setActionError(managementErrorText(cause, language))
    } finally {
      running.current.delete(action)
      for (const lock of locks) runningLocks.current.delete(lock)
      if (mounted.current) {
        if (action === 'preference') setPendingEnabled(undefined)
        if (action === 'application') setPendingDefaultApp(undefined)
        if (action === 'removeApplication') setRemovingId(undefined)
        setBusy(new Set(running.current))
      }
    }
  }

  const connections = state ? (live ? latestConnectionState(state.live, live) : state.live) : undefined
  const headerTag = !connections
    ? undefined
    : connections.ready && state?.checks.every(check => check.ok)
      ? { tone: 'success' as const, label: t('已就绪', 'Ready') }
      : { tone: 'warning' as const, label: t('需注意', 'Attention') }

  const header = frame !== 'view' && (
    <header className="aaBridgeHeader" data-window-drag={frame === 'page' ? '' : undefined}>
      {frame === 'page' ? <h1>Agent Bridge</h1> : <h2>Agent Bridge</h2>}
      {state && <Tag className="aaBridgeStatusTag" tone="neutral">{`v${state.bridgeVersion}`}</Tag>}
      {headerTag && <Tag className="aaBridgeStatusTag" tone={headerTag.tone}>{headerTag.label}</Tag>}
    </header>
  )

  if (!state || !draft || !connections) {
    if (frame === 'section' && error instanceof ManagementError && error.kind === 'unavailable') return null
    return (
      <div className="aaBridgePage" data-agent-bridge="" data-frame={frame}>
        {header}
        <div className="aaBridgeSection">
          {Boolean(error) ? (
            <>
              <p className="aaBridgeError" role="alert">{managementErrorText(error, language)}</p>
              <div className="aaBridgeActions">
                <Button variant="primary" size="sm" disabled={busy.has('check')} onClick={() => { void act('check') }}>
                  {t('重试', 'Retry')}
                </Button>
              </div>
            </>
          ) : (
            <p className="aaBridgeSecondary" role="status">{t('正在读取…', 'Loading…')}</p>
          )}
        </div>
      </div>
    )
  }

  const checkLabel = (label: string) => zh ? CHECK_LABELS[label] ?? label : label
  const count = (value: number, unit: string, noun: string) => zh ? `${value} 个${unit}` : `${value} ${noun}${value === 1 ? '' : 's'}`
  const timeoutValid = Number.isInteger(draft.timeoutSeconds) && draft.timeoutSeconds >= 1 && draft.timeoutSeconds <= 600
  const parsedRouterPort = validPortInput(routerPortText)
  const routerDamaged = state.checks.some(check => check.label === 'Router settings' && !check.ok)
  const routerDirty = routerDamaged || parsedRouterPort.port !== state.routerSettings.port
  const savingPreference = busy.has('preference')
  const savingApplication = busy.has('application')
  const detectingApplications = busy.has('detectApplications')
  const removingApplication = busy.has('removeApplication')
  const saving = busy.has('save')
  const savingRouter = busy.has('saveRouter')
  const checkingDiagnostics = busy.has('check')
  const repairingLauncher = busy.has('repair')
  const selected = state.profiles.find(profile => profile.name === draft.profile)
  const applications = state.applications ?? []
  const selectedApp = applications.find(app => app.id === state.settings.defaultApp) ?? applications.find(app => app.id === state.defaultApp)
  const activeDefaultAppId = pendingDefaultApp ?? selectedApp?.id
  const detectionById = new Map(detection?.results.map(result => [result.id, result]) ?? [])
  const detectionSummary = detection ? formatDetectionSummary(detection, language) : undefined
  const launchable = Boolean(selectedApp) || (draft.mode === 'desktop' ? state.desktopAvailable : state.cliAvailable && selected?.valid === true)
  const dirty = state.checks.some(check => check.label === 'Startup settings' && !check.ok)
    || JSON.stringify(state.settings) !== JSON.stringify(draft)
  const failedChecks = state.checks.filter(check => !check.ok)
  const settingsDamaged = failedChecks.some(check => check.label === 'Startup settings')
  const healthy = connections.ready && failedChecks.length === 0
  const autoStartEnabled = pendingEnabled ?? state.settings.enabled
  const passedChecks = state.checks.filter(check => check.ok).length
  const aapPort = extractUrlPort(state.aap?.routerUrl)
  const showDiagnostics = diagnosticsOpen ?? (!healthy || Boolean(error))
  const aapSummary = state.aap
    ? [
      `v${state.aap.protocolVersion}`,
      aapPort ? t(`端口 ${aapPort}`, `Port ${aapPort}`) : null,
      connections.aap ? `${count(connections.aap.activeWatchers, '订阅', 'watcher')} · ${count(connections.aap.trackedSessions, '会话', 'session')}` : null,
    ].filter(Boolean).join(' · ')
    : ''

  const showPlatformWindowHint = Boolean(
    selectedApp && !selectedApp.background && state.platform !== 'win32' && state.platform !== 'darwin' && autoStartEnabled,
  )
  const hasAutoStartAppFeedback = Boolean(
    detectionSummary || applicationError || (autoStartEnabled && !launchable) || showPlatformWindowHint,
  )

  const tabItem = (value: BridgeTab, label: string): SegmentedTab<BridgeTab> => ({
    value,
    label,
    id: `${navId}-${value}`,
    panelId: `${navId}-${value}-panel`,
  })
  const tabs: [SegmentedTab<BridgeTab>, ...SegmentedTab<BridgeTab>[]] = [
    tabItem('connections', t('连接', 'Connections')),
    tabItem('autostart', t('自启', 'Auto-start')),
    tabItem('settings', t('设置', 'Settings')),
    tabItem('logs', t('日志', 'Logs')),
    tabItem('orches', 'Orches'),
  ]
  const tab: BridgeTab = tabs.some(item => item.value === selectedTab) ? selectedTab : 'connections'

  return (
    <div className="aaBridgePage" data-agent-bridge="" data-frame={frame}>
      {header}
      <div className="aaBridgeSection">
        {connectorCtrl && <ConnectorHeroCard ctrl={connectorCtrl} language={language} />}
        {connectorCtrl && <ConnectorPairingsCard ctrl={connectorCtrl} language={language} />}

        <div className="aaBridgeTabsBar">
          <SegmentedTabs
            className="aaBridgeTabs"
            label={t('功能分区', 'Bridge sections')}
            value={tab}
            items={tabs}
            onChange={setSelectedTab}
          />
          {tab === 'logs' && (
            <LogSourceTabs language={language} view={logView} onChange={setLogView} />
          )}
        </div>

        <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-connections-panel`} aria-labelledby={`${navId}-connections`} hidden={tab !== 'connections'}>
          {liveStatus !== 'live' && (
            <p className="aaBridgeNotice" role="status">
              <span>{liveStatus === 'connecting'
                ? t('正在连接实时状态流…', 'Connecting to live status updates…')
                : t('实时更新已中断，正在重连；当前显示上次状态。', 'Live updates interrupted. Reconnecting; showing last snapshot.')}</span>
            </p>
          )}
          {refreshError && <p className="aaBridgeError" role="alert">{refreshError}</p>}
          {state.aap?.portFallbackReason && (
            <p className="aaBridgeNotice" role="status">
              <span>{t(
                `配置的端口 ${state.aap.requestedPort ?? ''} 不可用（${state.aap.portFallbackReason}），已自动改用当前端口。`,
                `Configured port ${state.aap.requestedPort ?? ''} was unavailable (${state.aap.portFallbackReason}); fell back to the active port.`,
              )}</span>
            </p>
          )}

          {connectorCtrl && <ConnectorSettingsGroup ctrl={connectorCtrl} language={language} />}

          <SettingsGroup title={t('本地服务', 'Local service')}>
            <ControlRow
              label={t('运行状态', 'Service status')}
              badge={`${count(connections.connections, '连接', 'connection')} · ${count(connections.sessions, '会话', 'session')}`}
              description={t('DSH ACP 与原生 AAP v0.1 协议网关状态', 'Local DSH ACP & native AAP v0.1 bridge status')}
            >
              <span className="aaBridgeStatusInline">
                <StateDot state={connections.ready ? 'done' : 'error'} />
                <span>{connections.ready ? t('已就绪', 'Ready') : t('未就绪', 'Not ready')}</span>
              </span>
              <RefreshIconButton
                label={t('刷新连接状态', 'Refresh connections')}
                spinning={refreshing}
                disabled={refreshing}
                onClick={() => { void refreshConnections() }}
              />
            </ControlRow>

            <ControlRow
              label={t('连接命令', 'Connection command')}
              description={<code className="aaBridgeCode aaBridgeCommandCode">{state.launcher}</code>}
            >
              <CopyActionButton text={state.launcher} label={t('复制命令', 'Copy')} copiedLabel={t('已复制', 'Copied')} />
            </ControlRow>

            {state.aap && (
              <ExpandableRow
                label={t('AAP 协议端点', 'AAP endpoints')}
                description={t('查看实例标识、本地 MeshCall 路由与 stdio 命令', 'Inspect instance ID, local MeshCall endpoints, and stdio command')}
                summary={aapSummary}
                open={aapDetailsOpen}
                onToggle={() => setAapDetailsOpen(current => !current)}
                expandLabel={t('展开 AAP 协议端点', 'Expand AAP endpoints')}
                collapseLabel={t('收起 AAP 协议端点', 'Collapse AAP endpoints')}
              >
                <FactRow label={t('实例 ID', 'Instance ID')} value={state.aap.instanceId} />
                <FactRow label={t('MeshCall 服务', 'MeshCall services')} value={state.aap.services.join(', ')} />
                <FactRow label={t('MeshCall Router', 'MeshCall Router')} value={state.aap.routerUrl} />
                <FactRow label={t('MeshCall HTTP', 'MeshCall HTTP')} value={state.aap.httpUrl} />
                <div className="aaBridgeFactRow aaBridgeFactCommandRow">
                  <div className="aaBridgeFactCommandCopy">
                    <span className="aaBridgeFactLabel">{t('AAP stdio 命令', 'AAP stdio command')}</span>
                    <code className="aaBridgeCode aaBridgeCommandCode">{state.aap.stdioCommand}</code>
                  </div>
                  <div className="aaBridgeControlEnd">
                    <CopyActionButton text={state.aap.stdioCommand} label={t('复制 AAP 命令', 'Copy AAP')} copiedLabel={t('已复制', 'Copied')} />
                  </div>
                </div>
              </ExpandableRow>
            )}
          </SettingsGroup>

          {state.aap && (
            <SettingsGroup title={t('网络与端口', 'Network & port')}>
              <div className="aaBridgeFormCardBody">
                <SettingsForm
                  state={{ available: true, writable: true, dirty: routerDirty, invalid: savingRouter || !parsedRouterPort.valid, saving: savingRouter, failed: routerSaveError !== '' }}
                  labels={{ unavailable: '', readOnly: '', saveFailed: routerSaveError, save: t('保存', 'Save'), saving: t('保存中…', 'Saving…') }}
                  onSave={() => { void act('saveRouter') }}
                  onDiscard={() => {}}
                >
                  <SettingsValueField
                    id="agent-bridge-router-port"
                    label={t('监听端口', 'Listen port')}
                    numeric
                    hint={t(
                      '0 或留空为自动分配，1024–65535 为固定端口；下次重启插件或 DSH 后生效，端口占用时自动回退随机端口',
                      '0 or blank for automatic, 1024–65535 for a fixed port; takes effect on restart and falls back automatically if busy',
                    )}
                    text={routerPortText}
                    invalid={!parsedRouterPort.valid}
                    invalidLabel={t('请输入 0 或 1024–65535 之间的整数', 'Enter 0 or a whole number from 1024 to 65535')}
                    overridden={Boolean(state.routerPortOverridden)}
                    overriddenLabel={t('已由环境变量或插件配置覆盖', 'Overridden by env var or plugin config')}
                    resetLabel=""
                    onReset={() => {}}
                    disabled={savingRouter}
                    onEdit={setRouterPortText}
                  />
                </SettingsForm>
              </div>
            </SettingsGroup>
          )}
        </div>

        <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-autostart-panel`} aria-labelledby={`${navId}-autostart`} hidden={tab !== 'autostart'}>
          <SettingsGroup
            title={t('自动启动', 'Auto-start')}
            bare
            footer={preferenceError ? <p className={detail.reason} role="alert">{preferenceError}</p> : undefined}
          >
            <div className="aaBridgeExpandCard" data-open={autoStartEnabled || settingsDamaged ? '' : undefined}>
              <div className="aaBridgeSubsetHead">
                <ToggleRow
                  label={t('自动启动 DSH', 'Automatically start DSH')}
                  description={t('客户端连接时，若 DSH 未运行则自动启动。', 'Start DSH when a client connects if it is not running.')}
                  checked={autoStartEnabled}
                  disabled={savingPreference || removingApplication}
                  onChange={enabled => { void act('preference', { ...state.settings, enabled }) }}
                />
              </div>

              {(autoStartEnabled || settingsDamaged) && (
                <div className="aaBridgeExpandCardBody">
                  {autoStartEnabled && (
                    <>
                      <div className="aaBridgeAppGrid aaBridgeSubsetAppGrid" data-managing={managingApps ? '' : undefined}>
                        <div className="aaBridgeSubsetSubHead">
                          <span className={field.labelGroup}>
                            <span className={field.label}>{t('启动配置', 'Startup configurations')}</span>
                            {applications.length > 0 && (
                              <Tag tone="neutral" className="aaBridgeStatusTag">{count(applications.length, '配置', 'config')}</Tag>
                            )}
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<IconRefreshOutlineRegular size={13} />}
                            disabled={detectingApplications || removingApplication}
                            onClick={() => { void act('detectApplications') }}
                          >
                            {detectingApplications ? t('检测中…', 'Checking…') : t('检测', 'Check')}
                          </Button>
                          <Button
                            variant={managingApps ? 'primary' : 'outline'}
                            size="sm"
                            disabled={detectingApplications || removingApplication || applications.length === 0}
                            onClick={() => setManagingApps(current => !current)}
                          >
                            <span className="aaBridgeStableLabel">
                              <span>{managingApps ? t('完成', 'Done') : t('管理', 'Manage')}</span>
                              <span className="aaBridgeStableLabelReserve" aria-hidden="true">{t('管理', 'Manage')}</span>
                              <span className="aaBridgeStableLabelReserve" aria-hidden="true">{t('完成', 'Done')}</span>
                            </span>
                          </Button>
                        </div>

                        {applications.map(app => {
                          const display = applicationDisplay(app, applications)
                          const icon = applicationIcons[app.kind]
                          const isDefault = activeDefaultAppId === app.id
                          const isCurrent = state.currentApp === app.id
                          const check = detectionById.get(app.id)
                          return (
                            <div key={app.id} className="aaBridgeAppRow">
                              <span className={cua.application} style={{ minWidth: 0 }} title={applicationTooltip(app, language)}>
                                {icon ? <img src={icon} width={32} height={32} alt="" draggable={false} /> : <span className={cua.iconPlaceholder} aria-hidden />}
                                <span className="aaBridgeAppCopy">
                                  <span className="aaBridgeAppTitleRow">
                                    <span className={field.label}>{display.title}</span>
                                    {isCurrent && <Tag tone="info" className={detail.statusTag}>{t('当前', 'Current')}</Tag>}
                                    {check && (!check.ok
                                      ? <Tag tone="danger" className={detail.statusTag}>{t('不可用', 'Unavailable')}</Tag>
                                      : <Tag tone="success" className={detail.statusTag}>{check.running ? t('运行中', 'Running') : t('可用', 'Available')}</Tag>)}
                                  </span>
                                  {display.disambiguator && <span className={detail.subjectSpec}>{display.disambiguator}</span>}
                                  {check && !check.ok && check.issues.length > 0 && (
                                    <span className={detail.reason}>{check.issues.map(issue => formatApplicationIssue(issue, language)).join(zh ? '；' : '; ')}</span>
                                  )}
                                </span>
                              </span>
                              {managingApps ? (
                                <Button
                                  key="remove"
                                  variant="outline"
                                  size="sm"
                                  className={detail.danger}
                                  icon={<IconTrashOutlineRegular size={13} />}
                                  disabled={removingApplication || detectingApplications || isCurrent}
                                  title={isCurrent ? t('无法移除当前运行中的应用', 'Cannot remove the currently running application') : t('移除此启动配置', 'Remove this startup configuration')}
                                  onClick={() => { void act('removeApplication', undefined, app.id) }}
                                >
                                  {removingId === app.id ? t('移除中…', 'Removing…') : t('移除', 'Remove')}
                                </Button>
                              ) : (
                                <CopyActionButton key="copy" text={`--app ${app.id}`} label={t('复制参数', 'Copy args')} copiedLabel={t('已复制', 'Copied')} />
                              )}
                              <Switch
                                className="aaBridgeAppDefault"
                                label={isDefault
                                  ? t(`${display.title}（默认启动配置）`, `${display.title} (default startup configuration)`)
                                  : t(`将 ${display.title} 设为默认启动配置`, `Set ${display.title} as default startup configuration`)}
                                title={isDefault
                                  ? t('当前默认启动配置', 'Current default startup configuration')
                                  : t('设为默认启动配置', 'Set as default startup configuration')}
                                checked={isDefault}
                                disabled={savingApplication || removingApplication}
                                onChange={next => {
                                  if (next && !isDefault) {
                                    void act('application', { ...state.settings, defaultApp: app.id, mode: 'desktop', profile: '' })
                                  }
                                }}
                              />
                            </div>
                          )
                        })}
                      </div>

                      {applications.length === 0 && (
                        <div className="aaBridgeExpandCardRow">
                          <div className="aaBridgeExpandCardRowCopy">
                            <span className={field.label}>{t('默认应用', 'Default application')}</span>
                            <span className={field.hint}>{t('暂无可用应用，请先手动启动 DSH。', 'No application detected yet. Start DSH manually first.')}</span>
                          </div>
                        </div>
                      )}

                      {hasAutoStartAppFeedback && (
                        <div className="aaBridgeExpandCardFooter">
                          {detectionSummary && <p className={detectionSummary.ok ? detail.status : detail.reason} role="status">{detectionSummary.text}</p>}
                          {applicationError && <p className={detail.reason} role="alert">{applicationError}</p>}
                          {!launchable && (
                            <p className={detail.reason} role="status">{t('暂无可用的启动配置，请先手动启动 DSH。', 'No startup configuration is available. Start DSH manually.')}</p>
                          )}
                          {showPlatformWindowHint && (
                            <p className={field.hint}>{t('当前平台启动时可能打开窗口。', 'Startup may open a window on this platform.')}</p>
                          )}
                        </div>
                      )}
                    </>
                  )}

                  <div className="aaBridgeSubsetFormRow">
                    <SettingsForm
                      state={{ available: true, writable: true, dirty, invalid: saving || !timeoutValid || (draft.enabled && !launchable), saving, failed: saveError !== '' }}
                      labels={{ unavailable: '', readOnly: '', saveFailed: saveError, save: t('保存', 'Save'), saving: t('保存中…', 'Saving…') }}
                      onSave={() => { void act('save') }}
                      onDiscard={() => {}}
                    >
                      <SettingsValueField
                        id="agent-bridge-start-timeout"
                        label={t('启动等待时间（秒）', 'Startup timeout (seconds)')}
                        numeric
                        hint={t('1–600，默认 90', '1–600, 90 by default')}
                        text={Number.isNaN(draft.timeoutSeconds) ? '' : String(draft.timeoutSeconds)}
                        invalid={!timeoutValid}
                        invalidLabel={t('请输入 1–600 之间的整数', 'Enter a whole number from 1 to 600')}
                        overridden={false}
                        overriddenLabel=""
                        resetLabel=""
                        onReset={() => {}}
                        disabled={saving}
                        onEdit={text => { setDraft({ ...draft, timeoutSeconds: text.trim() === '' ? Number.NaN : Number(text) }) }}
                      />
                    </SettingsForm>
                  </div>
                </div>
              )}
            </div>
          </SettingsGroup>
        </div>

        <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-settings-panel`} aria-labelledby={`${navId}-settings`} hidden={tab !== 'settings'}>
          {Boolean(error) && <p className="aaBridgeError" role="alert">{managementErrorText(error, language)}</p>}

          {placement !== undefined && <PlacementSection placement={placement} t={t} />}

          <SettingsGroup
            title={t('诊断与环境', 'Diagnostics')}
            badge={`${passedChecks}/${state.checks.length} ${t('项通过', 'passed')}`}
            bare
          >
            <ExpandableCard
              label={t('本地运行环境', 'Local runtime environment')}
              description={healthy
                ? t('所有本地运行环境、启动脚本与配置均正常。', 'All local runtime, launcher, and configuration checks passed.')
                : (failedChecks[0] ? `${checkLabel(failedChecks[0].label)}${zh ? '：' : ': '}${failedChecks[0].detail}` : t('ACP / AAP 服务尚未就绪。', 'Service is not ready.'))}
              actions={(
                <>
                  <span className="aaBridgeStatusInline">
                    <StateDot state={healthy ? 'done' : 'error'} />
                    <span>{healthy ? t('正常', 'OK') : t('异常', 'Needs attention')}</span>
                  </span>
                  <RefreshIconButton
                    label={t('重新检查', 'Check again')}
                    spinning={checkingDiagnostics}
                    disabled={checkingDiagnostics || repairingLauncher}
                    onClick={() => { void act('check') }}
                  />
                  {failedChecks.some(check => check.label === 'Launcher') && (
                    <Button variant="primary" size="sm" disabled={repairingLauncher || checkingDiagnostics || !connections.ready}
                      onClick={() => { void act('repair') }}>
                      {repairingLauncher ? t('修复中…', 'Repairing…') : t('修复启动脚本', 'Repair launcher')}
                    </Button>
                  )}
                  <CopyActionButton
                    text={JSON.stringify({
                      ...state, live: connections, ready: connections.ready,
                      connections: connections.connections, sessions: connections.sessions,
                    }, null, 2)}
                    label={t('复制诊断', 'Copy')}
                    copiedLabel={t('已复制', 'Copied')}
                  />
                  {!healthy && (
                    <Button variant="outline" size="sm" onClick={() => setSelectedTab('logs')}>
                      {t('查看日志', 'View logs')}
                    </Button>
                  )}
                </>
              )}
              open={showDiagnostics}
              onToggle={() => setDiagnosticsOpen(!showDiagnostics)}
              expandLabel={t('展开诊断详情', 'Expand diagnostic details')}
              collapseLabel={t('收起诊断详情', 'Collapse diagnostic details')}
            >
              {settingsDamaged && (
                <div className="aaBridgeExpandCardRow">
                  <p className={detail.reason}>
                    {t('请在「自启 → 启动等待时间」中点击「保存」。', 'Click Save under Auto-start → Startup timeout to save the configuration again.')}
                  </p>
                </div>
              )}
              {state.checks.map(check => (
                <div key={check.label} className="aaBridgeExpandCardRow">
                  <div className="aaBridgeExpandCardRowCopy">
                    <span className={field.label}>{checkLabel(check.label)}</span>
                    <span className={detail.subjectSpec}>{check.detail}</span>
                  </div>
                  <span className={detail.rowState}>
                    <StateDot state={check.ok ? 'done' : 'error'} />
                    {check.ok ? t('正常', 'OK') : t('异常', 'Failed')}
                  </span>
                </div>
              ))}
              {state.lastStart && (
                <div className="aaBridgeExpandCardRow">
                  <div className="aaBridgeExpandCardRowCopy">
                    <span className={field.label}>{t('最近一次启动', 'Last start')}</span>
                    <span className={field.hint}>{new Date(state.lastStart.at).toLocaleString(language)}</span>
                    <span className={detail.subjectMeta}>{state.lastStart.message}</span>
                  </div>
                  <span className={detail.rowState}>
                    <StateDot state={state.lastStart.ok ? 'done' : 'error'} />
                    {state.lastStart.ok ? t('成功', 'Succeeded') : t('失败', 'Failed')}
                  </span>
                </div>
              )}
              <div className="aaBridgeExpandCardFooter">
                <p className={field.hint}>{t('复制诊断信息含本机路径、客户端信息和会话标题。', 'Diagnostics JSON includes local paths, client information, and session titles.')}</p>
              </div>
            </ExpandableCard>
          </SettingsGroup>

          {connectorCtrl && <ConnectorResourcesGroup language={language} />}
        </div>

        <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-logs-panel`} aria-labelledby={`${navId}-logs`} hidden={tab !== 'logs'}>
          <LogsSection language={language} active={tab === 'logs'} view={logView} onViewChange={setLogView} />
        </div>

        <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-orches-panel`} aria-labelledby={`${navId}-orches`} hidden={tab !== 'orches'}>
          <OrchesTab
            orches={state.orches}
            connector={state.connector}
            connectorCtrl={connectorCtrl}
            launcher={state.launcher}
            language={language}
            disabled={busy.size > 0}
            onState={next => { setState(next) }}
          />
        </div>
      </div>
    </div>
  )
}

function PlacementSection({ placement, t }: { placement: BridgePlacement; t: Translate }) {
  const value = useSyncExternalStore(placement.subscribe, placement.getSnapshot, placement.getSnapshot)
  const [pending, setPending] = useState<Partial<PlacementSettings>>({})
  const [saveError, setSaveError] = useState('')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const update = async (key: keyof PlacementSettings, next: boolean) => {
    setPending(current => ({ ...current, [key]: next }))
    setSaveError('')
    try {
      await placement.set({ [key]: next })
    } catch (cause) {
      if (mounted.current) setSaveError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mounted.current) {
        setPending(current => {
          const copy = { ...current }
          delete copy[key]
          return copy
        })
      }
    }
  }

  return (
    <SettingsGroup
      title={t('显示', 'Display')}
      footer={saveError ? <p className={detail.reason} role="alert">{saveError}</p> : undefined}
    >
      {!value ? (
        <p className="aaBridgeCardEmpty" role="status">{t('正在读取…', 'Loading…')}</p>
      ) : (
        <>
          <ToggleRow
            label={t('在左侧边栏显示', 'Show in the left sidebar')}
            description={t('左侧边栏加一个 Agent Bridge 入口，点开直接进入这个页面。', 'Adds an Agent Bridge entry to the left sidebar that opens this page.')}
            checked={pending.sidebar ?? value.sidebar}
            disabled={pending.sidebar !== undefined}
            onChange={next => { void update('sidebar', next) }}
          />
          <ToggleRow
            label={t('在会话区显示', 'Show in conversations')}
            description={t('会话的视图标签里加一个 Agent Bridge，不离开会话就能查看与管理连接。', 'Adds an Agent Bridge tab beside each conversation to manage connections without leaving it.')}
            checked={pending.conversation ?? value.conversation}
            disabled={pending.conversation !== undefined}
            onChange={next => { void update('conversation', next) }}
          />
        </>
      )}
    </SettingsGroup>
  )
}
