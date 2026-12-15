/**
 * Agent Bridge management UI styled after Tokens Anywhere with official `@deepseek-ai/dsh-client-ui-primitives`
 * components: Hero card at the top, followed by `SegmentedTabs` switching official `field.*`, `DisclosureRow`,
 * `SettingsForm` / `SettingsValueField`, `Switch`, `Tag`, and `detail.*` blocks.
 */
import { Fragment, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconRefreshOutlineRegular, IconTrashOutlineRegular,
  SegmentedTabs, SettingsForm, SettingsValueField, StateDot, Switch, Tag, type SegmentedTab,
} from '@deepseek-ai/dsh-client-ui-primitives'
import nextIcon from './icons/next.png'
import betaIcon from './icons/beta.png'
import officialIcon from './icons/official.png'
import {
  applicationDisplay, applicationTooltip, buildAutoStartPreferenceSettings, formatApplicationIssue,
  formatDetectionSummary,
} from './applications-view.js'
import { latestConnectionState, watchConnections, type LiveStatus } from './connections.js'
import {
  ConnectorHeroCard, ConnectorPairingsCard, ConnectorResourcesGroup, ConnectorSettingsGroup,
  ConnectorSimpleUpdates, useConnectorController, type ConnectorStateMode,
} from './connector-section.js'
import {
  ControlRow, CopyActionButton, ExpandableCard, ExpandableRow, FactRow, RefreshIconButton,
  SettingsGroup, ToggleRow,
} from './controls.js'
import { LogSourceTabs, LogsSection, type LogViewMode } from './logs-section.js'
import { CHECK_LABEL_KEYS, createPanelTranslator, tCount, type PanelTranslate } from './i18n.js'
import { PanelI18nProvider, usePanelI18n } from './i18n-context.js'
import { callManagement, ManagementError, managementErrorText, readManagementWhenReady } from './management-client.js'
import { OrchesTab } from './orches-tab.js'
import { cua, detail, field } from './official-styles.js'
import {
  hasCustomAutoStartOverrides, resolveActiveTab, visibleTabsForMode, type BridgeTab,
} from './panel-mode.js'
import type { BridgePlacement, PlacementSettings } from './placement.js'
import { applyCliWebDraft, parsePortInput, validateCliWebCommand, validateCliWebHost } from '../cli-web-options.js'
import {
  CONNECTIONS_PATH, DEFAULT_ORCHES_SETTINGS, DEFAULT_UI_SETTINGS,
  type ApplicationDetectionSummary, type CliWebStartupOptions, type ConnectionState,
  type ManagementState, type StartupSettings, type StreamSettings, type UiMode,
} from '../management-contract.js'

type Action =
  | 'check'
  | 'save'
  | 'saveCliWeb'
  | 'saveRouter'
  | 'saveStream'
  | 'saveUiSettings'
  | 'orchesToggle'
  | 'repair'
  | 'preference'
  | 'application'
  | 'detectApplications'
  | 'removeApplication'
export type PanelFrame = 'section' | 'page' | 'view'

const applicationIcons: Record<'next' | 'beta' | 'official' | 'cli' | 'other', string | undefined> = {
  next: nextIcon,
  beta: betaIcon,
  official: officialIcon,
  cli: undefined,
  other: undefined,
}

function CliAppIcon() {
  return (
    <svg width={32} height={32} viewBox="0 0 32 32" fill="none" aria-hidden style={{ flexShrink: 0 }}>
      <rect width={32} height={32} rx={7} fill="#1e2430" />
      <rect x={0.5} y={0.5} width={31} height={31} rx={6.5} stroke="currentColor" strokeOpacity={0.14} />
      <path d="M9.5 11.5L14.5 16L9.5 20.5" stroke="#e2e8f0" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
      <path d="M16 20.5H22.5" stroke="#38bdf8" strokeWidth={2} strokeLinecap="round" />
    </svg>
  )
}

function extractUrlPort(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).port || undefined
  } catch {
    return undefined
  }
}

const SETTINGS_SYNC_ACTIONS = new Set<Action>(['preference', 'application', 'save', 'saveCliWeb', 'removeApplication', 'check'])

function actionLocks(action: Action): readonly string[] {
  switch (action) {
    case 'preference':
    case 'application':
    case 'save':
    case 'saveCliWeb':
      return ['autostart-settings']
    case 'detectApplications':
      return ['autostart-apps']
    case 'removeApplication':
      return ['autostart-apps', 'autostart-settings']
    case 'saveRouter':
      return ['router']
    case 'saveStream':
      return ['stream']
    case 'saveUiSettings':
      return ['ui-settings']
    case 'orchesToggle':
      return ['orches-toggle']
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
    case 'saveStream':
      return {
        ...previous,
        ...(value.streamSettings !== undefined ? { streamSettings: value.streamSettings } : {}),
        checks: value.checks,
      }
    case 'saveUiSettings': {
      const { uiSettings: _ui, ...rest } = previous
      return {
        ...rest,
        ...(value.uiSettings !== undefined ? { uiSettings: value.uiSettings } : {}),
      }
    }
    case 'orchesToggle': {
      const { orches: _or, ...rest } = previous
      return {
        ...rest,
        ...(value.orches !== undefined ? { orches: value.orches } : {}),
      }
    }
    case 'preference':
    case 'application':
    case 'save':
    case 'saveCliWeb': {
      const { defaultApp: _da, applications: _apps, currentApp: _ca, ...rest } = previous
      return {
        ...rest,
        settings: value.settings,
        checks: value.checks,
        desktopAvailable: value.desktopAvailable,
        cliAvailable: value.cliAvailable,
        ...(value.applications !== undefined ? { applications: value.applications } : {}),
        ...(value.defaultApp !== undefined ? { defaultApp: value.defaultApp } : {}),
        ...(value.currentApp !== undefined ? { currentApp: value.currentApp } : {}),
      }
    }
    case 'detectApplications':
    case 'removeApplication': {
      const { defaultApp: _da, applications: _apps, currentApp: _ca, applicationDetection: _ad, ...rest } = previous
      return {
        ...rest,
        settings: value.settings,
        checks: value.checks,
        ...(value.applications !== undefined ? { applications: value.applications } : {}),
        ...(value.defaultApp !== undefined ? { defaultApp: value.defaultApp } : {}),
        ...(value.currentApp !== undefined ? { currentApp: value.currentApp } : {}),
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

export function Panel({ t, language, frame = 'section', placement }: {
  t?: PanelTranslate
  language: string
  frame?: PanelFrame
  placement?: BridgePlacement
}) {
  const translate = t ?? createPanelTranslator(language)
  return (
    <PanelI18nProvider t={translate} language={language}>
      <PanelContent frame={frame} placement={placement} />
    </PanelI18nProvider>
  )
}

function PanelContent({ frame, placement }: {
  frame: PanelFrame
  placement?: BridgePlacement | undefined
}) {
  const { t, language } = usePanelI18n()
  const navId = useId()

  const [state, setState] = useState<ManagementState>()
  const [draft, setDraft] = useState<StartupSettings>()
  const [routerPortText, setRouterPortText] = useState('')
  const [busy, setBusy] = useState<ReadonlySet<Action>>(new Set())
  const [error, setError] = useState<unknown>('')
  const [saveError, setSaveError] = useState('')
  const [cliWebSaveError, setCliWebSaveError] = useState('')
  const [routerSaveError, setRouterSaveError] = useState('')
  const [streamSaveError, setStreamSaveError] = useState('')
  const [uiModeError, setUiModeError] = useState('')
  const [orchesToggleError, setOrchesToggleError] = useState('')
  const [preferenceError, setPreferenceError] = useState('')
  const [applicationError, setApplicationError] = useState('')
  const [detection, setDetection] = useState<ApplicationDetectionSummary>()
  const [removingId, setRemovingId] = useState<string>()
  const [expandedAppId, setExpandedAppId] = useState<string>()
  const [pendingEnabled, setPendingEnabled] = useState<boolean>()
  const [pendingStreamOptimize, setPendingStreamOptimize] = useState<boolean>()
  const [pendingDefaultApp, setPendingDefaultApp] = useState<string>()
  const [pendingUiMode, setPendingUiMode] = useState<UiMode>()
  const [pendingOrchesEnabled, setPendingOrchesEnabled] = useState<boolean>()
  const [selectedTab, setSelectedTab] = useState<BridgeTab>('overview')
  const [logView, setLogView] = useState<LogViewMode>('all')
  const [aapDetailsOpen, setAapDetailsOpen] = useState(false)
  const [activeClientsOpen, setActiveClientsOpen] = useState(false)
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

  const connectorCtrl = useConnectorController(state?.connector, applyConnectorState)
  const autoStartActive = pendingEnabled ?? state?.settings.enabled ?? false
  const applications = state?.applications ?? []
  const selectedApp = applications.find(app => app.id === state?.settings.defaultApp) ?? applications.find(app => app.id === state?.defaultApp)

  useEffect(() => {
    if (expandedAppId && (!autoStartActive || !applications.some(app => app.id === expandedAppId))) {
      setExpandedAppId(undefined)
    }
  }, [autoStartActive, expandedAppId, applications])

  useEffect(() => {
    setCliWebSaveError('')
  }, [expandedAppId])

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

  async function act(
    action: Action,
    settings?: StartupSettings,
    applicationId?: string,
    extra?: { uiMode?: UiMode; orchesEnabled?: boolean; targetTab?: BridgeTab; streamSettings?: StreamSettings },
  ) {
    const locks = actionLocks(action)
    if (locks.some(lock => runningLocks.current.has(lock))) return
    running.current.add(action)
    for (const lock of locks) runningLocks.current.add(lock)
    setBusy(new Set(running.current))
    const setActionError = action === 'preference' ? setPreferenceError
      : action === 'application' || action === 'detectApplications' || action === 'removeApplication' ? setApplicationError
        : action === 'saveCliWeb' ? setCliWebSaveError
          : action === 'save' ? setSaveError
            : action === 'saveRouter' ? setRouterSaveError
              : action === 'saveStream' ? setStreamSaveError
                : action === 'saveUiSettings' ? setUiModeError
                  : action === 'orchesToggle' ? setOrchesToggleError : setError
    setActionError('')
    if (action === 'preference') setPendingEnabled(settings?.enabled)
    if (action === 'saveStream') setPendingStreamOptimize(extra?.streamSettings?.optimizeLargeOutput)
    if (action === 'application') setPendingDefaultApp(settings?.defaultApp)
    if (action === 'removeApplication') setRemovingId(applicationId)
    if (action === 'saveUiSettings' && extra?.uiMode) {
      setPendingUiMode(extra.uiMode)
      if (extra.targetTab) setSelectedTab(extra.targetTab)
    }
    if (action === 'orchesToggle') setPendingOrchesEnabled(extra?.orchesEnabled)
    const autosave = action === 'preference' || action === 'application'
    try {
      const value = await callManagement(action === 'check' ? undefined
        : action === 'detectApplications' ? { action: 'detectApplications' }
          : action === 'removeApplication' ? { action: 'removeApplication', applicationId }
            : action === 'saveRouter' ? { action: 'saveRouter', routerSettings: { port: parsePortInput(routerPortText).port ?? 0 } }
              : action === 'saveStream' ? { action: 'saveStream', streamSettings: extra?.streamSettings }
                : action === 'saveUiSettings' ? { action: 'saveUiSettings', uiSettings: { mode: extra?.uiMode } }
                  : action === 'orchesToggle' ? { action: 'orchesToggle', enabled: extra?.orchesEnabled }
                    : action === 'save' || action === 'saveCliWeb' || autosave ? { action: 'save', settings: settings ?? draft } : { action })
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
      setActionError(managementErrorText(cause, t))
    } finally {
      running.current.delete(action)
      for (const lock of locks) runningLocks.current.delete(lock)
      if (mounted.current) {
        if (action === 'preference') setPendingEnabled(undefined)
        if (action === 'saveStream') setPendingStreamOptimize(undefined)
        if (action === 'application') setPendingDefaultApp(undefined)
        if (action === 'removeApplication') setRemovingId(undefined)
        if (action === 'saveUiSettings') setPendingUiMode(undefined)
        if (action === 'orchesToggle') setPendingOrchesEnabled(undefined)
        setBusy(new Set(running.current))
      }
    }
  }

  const uiMode: UiMode = pendingUiMode ?? state?.uiSettings?.mode ?? DEFAULT_UI_SETTINGS.mode
  const isDetailed = uiMode === 'detailed'
  const connections = state ? (live ? latestConnectionState(state.live, live) : state.live) : undefined
  const headerTag = !connections
    ? undefined
    : connections.ready && state?.checks.every(check => check.ok)
      ? { tone: 'success' as const, label: t('common.ready') }
      : { tone: 'warning' as const, label: t('common.attention') }

  const header = frame !== 'view' && (
    <header className="aaBridgeHeader" data-window-drag={frame === 'page' ? '' : undefined}>
      {frame === 'page' ? <h1>{t('title')}</h1> : <h2>{t('title')}</h2>}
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
              <p className="aaBridgeError" role="alert">{managementErrorText(error, t)}</p>
              <div className="aaBridgeActions">
                <Button variant="primary" size="sm" disabled={busy.has('check')} onClick={() => { void act('check') }}>
                  {t('common.retry')}
                </Button>
              </div>
            </>
          ) : (
            <p className="aaBridgeSecondary" role="status">{t('common.loading')}</p>
          )}
        </div>
      </div>
    )
  }

  const checkLabel = (label: string) => {
    const key = CHECK_LABEL_KEYS[label]
    return key ? t(key) : label
  }
  const timeoutValid = Number.isInteger(draft.timeoutSeconds) && draft.timeoutSeconds >= 1 && draft.timeoutSeconds <= 600
  const parsedRouterPort = parsePortInput(routerPortText)
  const routerDamaged = state.checks.some(check => check.label === 'Router settings' && !check.ok)
  const routerDirty = routerDamaged || (parsedRouterPort.port ?? 0) !== state.routerSettings.port
  const savingPreference = busy.has('preference')
  const savingApplication = busy.has('application')
  const detectingApplications = busy.has('detectApplications')
  const removingApplication = busy.has('removeApplication')
  const saving = busy.has('save')
  const savingRouter = busy.has('saveRouter')
  const savingStream = busy.has('saveStream')
  const savingUiMode = busy.has('saveUiSettings')
  const savingOrchesToggle = busy.has('orchesToggle')
  const checkingDiagnostics = busy.has('check')
  const repairingLauncher = busy.has('repair')
  const selected = state.profiles.find(profile => profile.name === draft.profile)
  const activeDefaultAppId = pendingDefaultApp ?? selectedApp?.id
  const detectionById = new Map(detection?.results.map(result => [result.id, result]) ?? [])
  const detectionSummary = detection ? formatDetectionSummary(detection, t) : undefined
  const launchable = Boolean(selectedApp) || (draft.mode === 'desktop' ? state.desktopAvailable : state.cliAvailable && selected?.valid === true)
  const dirty = state.checks.some(check => check.label === 'Startup settings' && !check.ok)
    || JSON.stringify(state.settings) !== JSON.stringify(draft)
  const failedChecks = state.checks.filter(check => !check.ok)
  const settingsDamaged = failedChecks.some(check => check.label === 'Startup settings')
  const healthy = connections.ready && failedChecks.length === 0
  const autoStartEnabled = pendingEnabled ?? state.settings.enabled
  const streamOptimizeEnabled = pendingStreamOptimize ?? state.streamSettings?.optimizeLargeOutput ?? true
  const orchesEnabled = pendingOrchesEnabled ?? state.orches?.enabled ?? DEFAULT_ORCHES_SETTINGS.enabled
  const hasCustomAutoStart = hasCustomAutoStartOverrides(state.settings, activeDefaultAppId)
  const needsAttention = !healthy || Boolean(error) || settingsDamaged || routerDamaged
  const passedChecks = state.checks.filter(check => check.ok).length
  const aapPort = extractUrlPort(state.aap?.routerUrl)
  const showDiagnostics = diagnosticsOpen ?? (!healthy || Boolean(error))
  const aapSummary = state.aap
    ? [
      `v${state.aap.protocolVersion}`,
      aapPort ? t('connections.aapPort', { port: aapPort }) : null,
      connections.aap ? `${tCount(t, connections.aap.activeWatchers, 'count.watchers.one', 'count.watchers.other')} · ${tCount(t, connections.aap.trackedSessions, 'count.sessions.one', 'count.sessions.other')}` : null,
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
  const tabLabels: Record<BridgeTab, string> = {
    overview: t('tabs.overview'),
    connections: t('tabs.connections'),
    autostart: t('tabs.autostart'),
    settings: t('tabs.settings'),
    orches: t('tabs.orches'),
    logs: t('tabs.logs'),
  }
  const tabs = visibleTabsForMode(uiMode, orchesEnabled).map(value => tabItem(value, tabLabels[value])) as [
    SegmentedTab<BridgeTab>,
    ...SegmentedTab<BridgeTab>[],
  ]
  const tab = resolveActiveTab(uiMode, selectedTab, orchesEnabled)
  const modeSwitchGroup = (
    <SettingsGroup
      title={t('uiMode.title')}
      footer={uiModeError ? <p className={detail.reason} role="alert">{uiModeError}</p> : undefined}
    >
      <div id={`${navId}-mode-panel`}>
        <ControlRow
          label={t('uiMode.label')}
          description={isDetailed ? t('uiMode.detailedDesc') : t('uiMode.simpleDesc')}
        >
          <SegmentedTabs
            size="sm"
            label={t('uiMode.label')}
            value={uiMode}
            items={[
              { value: 'simple' as UiMode, label: t('uiMode.simple'), id: `${navId}-mode-simple`, panelId: `${navId}-mode-panel` },
              { value: 'detailed' as UiMode, label: t('uiMode.detailed'), id: `${navId}-mode-detailed`, panelId: `${navId}-mode-panel` },
            ]}
            onChange={nextMode => {
              if (nextMode !== uiMode && !savingUiMode) {
                void act('saveUiSettings', undefined, undefined, { uiMode: nextMode })
              }
            }}
          />
        </ControlRow>
      </div>
    </SettingsGroup>
  )

  return (
    <div className="aaBridgePage" data-agent-bridge="" data-frame={frame}>
      {header}
      <div className="aaBridgeSection">
        {connectorCtrl && <ConnectorHeroCard ctrl={connectorCtrl} />}
        {connectorCtrl && <ConnectorPairingsCard ctrl={connectorCtrl} />}

        <div className="aaBridgeTabsBar">
          <SegmentedTabs
            className="aaBridgeTabs"
            label={t('tabs.navLabel')}
            value={tab}
            items={tabs}
            onChange={setSelectedTab}
          />
          {isDetailed && tab === 'logs' && (
            <LogSourceTabs view={logView} onChange={setLogView} />
          )}
        </div>

        {!isDetailed && (
          <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-overview-panel`} aria-labelledby={`${navId}-overview`} hidden={tab !== 'overview'}>
            {needsAttention && (
              <div className="aaBridgeSimpleAlert" role="alert">
                <div className="aaBridgeSimpleAlertCopy">
                  <span className={field.label}>{t('simple.alertTitle')}</span>
                  <span className={detail.reason}>
                    {Boolean(error)
                      ? managementErrorText(error, t)
                      : failedChecks[0]
                        ? t('diagnostics.failedPrefix', { label: checkLabel(failedChecks[0].label), detail: failedChecks[0].detail })
                        : t('diagnostics.notReady')}
                  </span>
                </div>
                <div className="aaBridgeSimpleAlertActions">
                  {failedChecks.some(check => check.label === 'Launcher') && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={repairingLauncher || checkingDiagnostics || !connections.ready}
                      onClick={() => { void act('repair') }}
                    >
                      {repairingLauncher ? t('diagnostics.repairing') : t('diagnostics.repairLauncher')}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={savingUiMode}
                    onClick={() => { void act('saveUiSettings', undefined, undefined, { uiMode: 'detailed', targetTab: 'settings' }) }}
                  >
                    {t('simple.openDetailedDiagnostics')}
                  </Button>
                </div>
              </div>
            )}

            <SettingsGroup
              title={t('simple.coreTitle')}
              footer={(preferenceError || applicationError) ? (
                <p className={detail.reason} role="alert">{preferenceError || applicationError}</p>
              ) : undefined}
            >
              {connectorCtrl && (
                connectorCtrl.connector.ownership === 'delegated' ? (
                  <ControlRow
                    label={t('simple.remoteTitle')}
                    description={t('simple.remoteDelegatedDesc')}
                  >
                    <span className="aaBridgeStatusInline">
                      <StateDot state={connectorCtrl.dotState} />
                      <span>{connectorCtrl.connectionText}</span>
                    </span>
                  </ControlRow>
                ) : (
                  <ToggleRow
                    label={t('simple.remoteTitle')}
                    description={t('simple.remoteDesc')}
                    checked={connectorCtrl.enabledChecked}
                    disabled={connectorCtrl.connectionBusy}
                    onChange={enabled => { void connectorCtrl.runAction('toggle', { action: 'connectorToggle', enabled }) }}
                  />
                )
              )}

              <ToggleRow
                label={t('autostart.enableLabel')}
                badge={hasCustomAutoStart ? t('simple.customConfigBadge') : undefined}
                description={t('simple.autostartDesc')}
                checked={autoStartEnabled}
                disabled={savingPreference || removingApplication}
                onChange={enabled => {
                  void act('preference', buildAutoStartPreferenceSettings(state.settings, enabled, applications, selectedApp?.id))
                }}
              />

              {autoStartEnabled && applications.length > 1 && (
                <ControlRow
                  label={t('simple.defaultAppLabel')}
                  description={t('simple.defaultAppDesc')}
                >
                  <select
                    className="aaBridgeSelect"
                    aria-label={t('simple.defaultAppLabel')}
                    value={activeDefaultAppId ?? ''}
                    disabled={savingApplication || removingApplication}
                    onChange={event => {
                      const nextId = event.target.value
                      if (nextId && nextId !== activeDefaultAppId) {
                        void act('application', { ...state.settings, defaultApp: nextId, mode: 'desktop', profile: '' })
                      }
                    }}
                  >
                    {applications.map(app => {
                      const display = applicationDisplay(app, applications)
                      const suffix = state.currentApp === app.id ? t('simple.currentAppSuffix') : ''
                      return (
                        <option key={app.id} value={app.id}>
                          {`${display.title}${display.disambiguator ? ` · ${display.disambiguator}` : ''}${suffix}`}
                        </option>
                      )
                    })}
                  </select>
                </ControlRow>
              )}
            </SettingsGroup>
          </div>
        )}

        {isDetailed && (
          <>
            <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-connections-panel`} aria-labelledby={`${navId}-connections`} hidden={tab !== 'connections'}>
          {liveStatus !== 'live' && (
            <p className="aaBridgeNotice" role="status">
              <span>{liveStatus === 'connecting'
                ? t('connections.liveConnecting')
                : t('connections.liveReconnecting')}</span>
            </p>
          )}
          {refreshError && <p className="aaBridgeError" role="alert">{refreshError}</p>}
          {state.aap?.portFallbackReason && (
            <p className="aaBridgeNotice" role="status">
              <span>{t('connections.portFallback', {
                port: state.aap.requestedPort ?? '',
                reason: state.aap.portFallbackReason,
              })}</span>
            </p>
          )}

          {connectorCtrl && <ConnectorSettingsGroup ctrl={connectorCtrl} />}

          <SettingsGroup title={t('connections.localService')}>
            <ControlRow
              label={t('connections.serviceStatus')}
              badge={`${tCount(t, connections.connections, 'count.connections.one', 'count.connections.other')} · ${tCount(t, connections.sessions, 'count.sessions.one', 'count.sessions.other')}`}
              description={t('connections.localServiceDesc')}
            >
              <span className="aaBridgeStatusInline">
                <StateDot state={connections.ready ? 'done' : 'error'} />
                <span>{connections.ready ? t('common.ready') : t('common.notReady')}</span>
              </span>
              <RefreshIconButton
                label={t('connections.refresh')}
                spinning={refreshing}
                disabled={refreshing}
                onClick={() => { void refreshConnections() }}
              />
            </ControlRow>

            <ControlRow
              label={t('connections.commandLabel')}
              description={<code className="aaBridgeCode aaBridgeCommandCode">{state.launcher}</code>}
            >
              <CopyActionButton text={state.launcher} label={t('connections.copyCommand')} copiedLabel={t('common.copied')} />
            </ControlRow>

            {state.aap && (
              <ExpandableRow
                label={t('connections.aapEndpoints')}
                description={t('connections.aapEndpointsDesc')}
                summary={aapSummary}
                open={aapDetailsOpen}
                onToggle={() => setAapDetailsOpen(current => !current)}
                expandLabel={t('connections.aapExpand')}
                collapseLabel={t('connections.aapCollapse')}
              >
                <FactRow label={t('connections.instanceId')} value={state.aap.instanceId} />
                <FactRow label={t('connections.meshcallServices')} value={state.aap.services.join(', ')} />
                <FactRow label={t('connections.meshcallRouter')} value={state.aap.routerUrl} />
                <FactRow label={t('connections.meshcallHttp')} value={state.aap.httpUrl} />
                <div className="aaBridgeFactRow aaBridgeFactCommandRow">
                  <div className="aaBridgeFactCommandCopy">
                    <span className="aaBridgeFactLabel">{t('connections.aapStdioCommand')}</span>
                    <code className="aaBridgeCode aaBridgeCommandCode">{state.aap.stdioCommand}</code>
                  </div>
                  <div className="aaBridgeControlEnd">
                    <CopyActionButton text={state.aap.stdioCommand} label={t('connections.copyAap')} copiedLabel={t('common.copied')} />
                  </div>
                </div>
              </ExpandableRow>
            )}

            <ExpandableRow
              label={t('connections.activeClients')}
              description={t('connections.activeClientsDesc')}
              summary={`${tCount(t, connections.connections, 'count.connections.one', 'count.connections.other')} · ${tCount(t, connections.sessions, 'count.sessions.one', 'count.sessions.other')}`}
              open={activeClientsOpen}
              onToggle={() => setActiveClientsOpen(current => !current)}
              expandLabel={t('connections.activeClientsExpand')}
              collapseLabel={t('connections.activeClientsCollapse')}
            >
              {connections.aap && (
                <FactRow
                  label={t('connections.aapWatchersFact')}
                  value={`${tCount(t, connections.aap.activeWatchers, 'count.watchers.one', 'count.watchers.other')} · ${tCount(t, connections.aap.trackedSessions, 'count.sessions.one', 'count.sessions.other')}`}
                />
              )}
              {connections.clients.length === 0 ? (
                <p className={field.hint}>{t('connections.noActiveClients')}</p>
              ) : (
                connections.clients.map(client => (
                  <div key={client.id} className="aaBridgeClientItem">
                    <div className="aaBridgeClientHead">
                      <span className={field.label}>
                        {client.client
                          ? `${client.client.title || client.client.name} v${client.client.version}`
                          : client.id}
                      </span>
                      <Tag tone={client.initialized ? 'success' : 'neutral'} className={detail.statusTag}>
                        {client.initialized ? t('connections.clientInitialized') : t('connections.clientConnecting')}
                      </Tag>
                    </div>
                    {client.sessions.length > 0 && (
                      <ul className="aaBridgeClientSessions">
                        {client.sessions.map(session => (
                          <li key={session.id}>
                            {`${session.title || session.id} · ${session.cwd}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))
              )}
            </ExpandableRow>
          </SettingsGroup>

          {state.aap && (
            <SettingsGroup title={t('connections.networkPort')}>
              <div className="aaBridgeFormCardBody">
                <SettingsForm
                  state={{ available: true, writable: true, dirty: routerDirty, invalid: savingRouter || !parsedRouterPort.valid, saving: savingRouter, failed: routerSaveError !== '' }}
                  labels={{ unavailable: '', readOnly: '', saveFailed: routerSaveError, save: t('common.save'), saving: t('common.saving') }}
                  onSave={() => { void act('saveRouter') }}
                  onDiscard={() => {}}
                >
                  <SettingsValueField
                    id="agent-bridge-router-port"
                    label={t('connections.listenPort')}
                    numeric
                    hint={t('connections.listenPortHint')}
                    text={routerPortText}
                    invalid={!parsedRouterPort.valid}
                    invalidLabel={t('connections.listenPortInvalid')}
                    overridden={Boolean(state.routerPortOverridden)}
                    overriddenLabel={t('connections.overridden')}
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
            title={t('tabs.autostart')}
            bare
            footer={preferenceError ? <p className={detail.reason} role="alert">{preferenceError}</p> : undefined}
          >
            <div className="aaBridgeExpandCard" data-open={autoStartEnabled || settingsDamaged ? '' : undefined}>
              <div className="aaBridgeSubsetHead">
                <ToggleRow
                  label={t('autostart.enableLabel')}
                  description={t('autostart.enableDesc')}
                  checked={autoStartEnabled}
                  disabled={savingPreference || removingApplication}
                  onChange={enabled => {
                    void act('preference', buildAutoStartPreferenceSettings(state.settings, enabled, applications, selectedApp?.id))
                  }}
                />
              </div>

              {(autoStartEnabled || settingsDamaged) && (
                <div className="aaBridgeExpandCardBody">
                  {autoStartEnabled && (
                    <>
                      <div className="aaBridgeAppGrid aaBridgeSubsetAppGrid">
                        <div className="aaBridgeSubsetSubHead">
                          <span className={field.labelGroup}>
                            <span className={field.label}>{t('autostart.configsLabel')}</span>
                            {applications.length > 0 && (
                              <Tag tone="neutral" className="aaBridgeStatusTag">{tCount(t, applications.length, 'count.configs.one', 'count.configs.other')}</Tag>
                            )}
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<IconRefreshOutlineRegular size={13} />}
                            disabled={detectingApplications || removingApplication}
                            onClick={() => { void act('detectApplications') }}
                          >
                            {detectingApplications ? t('autostart.checking') : t('autostart.check')}
                          </Button>
                        </div>

                        {applications.map(app => {
                          const display = applicationDisplay(app, applications)
                          const icon = applicationIcons[app.kind]
                          const isDefault = activeDefaultAppId === app.id
                          const isCurrent = state.currentApp === app.id
                          const isExpanded = expandedAppId === app.id
                          const detailId = `${navId}-app-detail-${app.id}`
                          const check = detectionById.get(app.id)
                          return (
                            <Fragment key={app.id}>
                              <div className="aaBridgeAppRow">
                                <span className={cua.application} style={{ minWidth: 0 }} title={applicationTooltip(app, t)}>
                                  {app.kind === 'cli'
                                    ? <CliAppIcon />
                                    : icon
                                      ? <img src={icon} width={32} height={32} alt="" draggable={false} />
                                      : <span className={cua.iconPlaceholder} aria-hidden />}
                                  <span className="aaBridgeAppCopy">
                                    <span className="aaBridgeAppTitleRow">
                                      <span className={field.label}>{display.title}</span>
                                      {isCurrent && <Tag tone="info" className={detail.statusTag}>{t('autostart.currentTag')}</Tag>}
                                      {check && (!check.ok
                                        ? <Tag tone="danger" className={detail.statusTag}>{t('autostart.unavailableTag')}</Tag>
                                        : <Tag tone="success" className={detail.statusTag}>{check.running ? t('autostart.runningTag') : t('autostart.availableTag')}</Tag>)}
                                    </span>
                                    {display.disambiguator && <span className={detail.subjectSpec}>{display.disambiguator}</span>}
                                    {check && !check.ok && check.issues.length > 0 && (
                                      <span className={detail.reason}>{check.issues.map(issue => formatApplicationIssue(issue, t)).join(t('autostart.issueJoiner'))}</span>
                                    )}
                                  </span>
                                </span>
                                <CopyActionButton text={`--app ${app.id}`} label={t('autostart.copyArgs')} copiedLabel={t('common.copied')} />
                                <div className="aaBridgeAppControls">
                                  <Switch
                                    className="aaBridgeAppDefault"
                                    label={isDefault
                                      ? t('autostart.appDefaultActiveLabel', { title: display.title })
                                      : t('autostart.appDefaultSetLabel', { title: display.title })}
                                    title={isDefault
                                      ? t('autostart.appDefaultActiveTitle')
                                      : t('autostart.appDefaultSetTitle')}
                                    checked={isDefault}
                                    disabled={savingApplication || removingApplication}
                                    onChange={next => {
                                      if (next && !isDefault) {
                                        void act('application', { ...state.settings, defaultApp: app.id, mode: 'desktop', profile: '' })
                                      }
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="aaBridgeExpanderBtn"
                                    aria-expanded={isExpanded}
                                    aria-controls={detailId}
                                    aria-label={isExpanded
                                      ? t('autostart.collapseAppDetailsLabel', { title: display.title })
                                      : t('autostart.expandAppDetailsLabel', { title: display.title })}
                                    title={isExpanded ? t('autostart.collapseDetailsTitle') : t('autostart.expandDetailsTitle')}
                                    onClick={() => setExpandedAppId(current => current === app.id ? undefined : app.id)}
                                  >
                                    <IconChevronDownOutlineRegular size={12} />
                                  </button>
                                </div>
                              </div>
                              {isExpanded && (
                                <div id={detailId} className="aaBridgeAppDetail">
                                  <FactRow label={t('autostart.detailAppId')} value={app.id} />
                                  {app.version && <FactRow label={t('autostart.detailVersion')} value={app.version} />}
                                  <FactRow label={t('autostart.detailRuntime')} value={app.launcher.runtime} />
                                  {app.cliEntry && <FactRow label={t('autostart.detailCliEntry')} value={app.cliEntry} />}
                                  <FactRow label={t('autostart.detailDshHome')} value={app.dshHome} />
                                  <FactRow label={t('autostart.detailProfileDir')} value={app.profileDirectory} />
                                  {app.kind === 'cli' && (
                                    <CliAppWebForm
                                      key={app.id}
                                      appId={app.id}
                                      profile={app.profile}
                                      saved={state.settings.cliWeb?.[app.id]}
                                      saving={busy.has('saveCliWeb')}
                                      saveError={cliWebSaveError}
                                      t={t}
                                      onSave={(hostText, portText, commandText) => {
                                        void act('saveCliWeb', applyCliWebDraft(state.settings, app.id, hostText, portText, commandText))
                                      }}
                                    />
                                  )}
                                  <div className="aaBridgeAppDetailActions">
                                    <span className={field.hint}>
                                      {isCurrent
                                        ? t('autostart.removeCurrentHint')
                                        : t('autostart.removeConfigHint')}
                                    </span>
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      className={detail.danger}
                                      icon={<IconTrashOutlineRegular size={13} />}
                                      disabled={removingApplication || detectingApplications || isCurrent}
                                      onClick={() => { void act('removeApplication', undefined, app.id) }}
                                    >
                                      {removingId === app.id ? t('autostart.removing') : t('autostart.remove')}
                                    </Button>
                                  </div>
                                </div>
                              )}
                            </Fragment>
                          )
                        })}
                      </div>

                      {applications.length === 0 && (
                        <div className="aaBridgeExpandCardRow">
                          <div className="aaBridgeExpandCardRowCopy">
                            <span className={field.label}>{t('autostart.defaultApp')}</span>
                            <span className={field.hint}>{t('autostart.defaultAppEmpty')}</span>
                          </div>
                        </div>
                      )}

                      {hasAutoStartAppFeedback && (
                        <div className="aaBridgeExpandCardFooter">
                          {detectionSummary && <p className={detectionSummary.ok ? detail.status : detail.reason} role="status">{detectionSummary.text}</p>}
                          {applicationError && <p className={detail.reason} role="alert">{applicationError}</p>}
                          {!launchable && (
                            <p className={detail.reason} role="status">{t('autostart.noConfigAvailable')}</p>
                          )}
                          {showPlatformWindowHint && (
                            <p className={field.hint}>{t('autostart.windowPlatformHint')}</p>
                          )}
                        </div>
                      )}
                    </>
                  )}

                  <div className="aaBridgeSubsetFormRow">
                    <SettingsForm
                      state={{ available: true, writable: true, dirty, invalid: saving || !timeoutValid, saving, failed: saveError !== '' }}
                      labels={{ unavailable: '', readOnly: '', saveFailed: saveError, save: t('common.save'), saving: t('common.saving') }}
                      onSave={() => { void act('save') }}
                      onDiscard={() => {}}
                    >
                      <SettingsValueField
                        id="agent-bridge-start-timeout"
                        label={t('autostart.timeoutLabel')}
                        numeric
                        hint={t('autostart.timeoutHint')}
                        text={Number.isNaN(draft.timeoutSeconds) ? '' : String(draft.timeoutSeconds)}
                        invalid={!timeoutValid}
                        invalidLabel={t('autostart.timeoutInvalid')}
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
          </>
        )}

        <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-settings-panel`} aria-labelledby={`${navId}-settings`} hidden={tab !== 'settings'}>
          {Boolean(error) && <p className="aaBridgeError" role="alert">{managementErrorText(error, t)}</p>}

          {modeSwitchGroup}

          {placement !== undefined && <PlacementSection placement={placement} />}

          {isDetailed && (
            <SettingsGroup
              title={t('performance.title')}
              footer={streamSaveError ? <p className={detail.reason} role="alert">{streamSaveError}</p> : undefined}
            >
              <ToggleRow
                label={t('performance.streamOptimizeLabel')}
                description={t('performance.streamOptimizeDesc')}
                checked={streamOptimizeEnabled}
                disabled={savingStream}
                onChange={next => { void act('saveStream', undefined, undefined, { streamSettings: { optimizeLargeOutput: next } }) }}
              />
            </SettingsGroup>
          )}

          <SettingsGroup
            title={t('settings.experimentalTitle')}
            footer={orchesToggleError ? <p className={detail.reason} role="alert">{orchesToggleError}</p> : undefined}
          >
            <ToggleRow
              label={t('settings.orchesEnableLabel')}
              badge={t('settings.experimentalTag')}
              badgeTone="warning"
              description={t('settings.orchesEnableDesc')}
              checked={orchesEnabled}
              disabled={savingOrchesToggle}
              onChange={enabled => { void act('orchesToggle', undefined, undefined, { orchesEnabled: enabled }) }}
            />
          </SettingsGroup>

          {!isDetailed ? (
            <SettingsGroup title={t('simple.statusGroupTitle')}>
              <ControlRow
                label={t('simple.runtimeStatusLabel')}
                description={healthy
                  ? t('simple.runtimeAllOk')
                  : (failedChecks[0]
                    ? t('diagnostics.failedPrefix', { label: checkLabel(failedChecks[0].label), detail: failedChecks[0].detail })
                    : t('diagnostics.notReady'))}
              >
                <span className="aaBridgeStatusInline">
                  <StateDot state={healthy ? 'done' : 'error'} />
                  <span>{healthy ? t('common.ok') : t('diagnostics.needsAttention')}</span>
                </span>
                <RefreshIconButton
                  label={t('common.checkAgain')}
                  spinning={checkingDiagnostics}
                  disabled={checkingDiagnostics || repairingLauncher}
                  onClick={() => { void act('check') }}
                />
                {failedChecks.some(check => check.label === 'Launcher') && (
                  <Button variant="primary" size="sm" disabled={repairingLauncher || checkingDiagnostics || !connections.ready}
                    onClick={() => { void act('repair') }}>
                    {repairingLauncher ? t('diagnostics.repairing') : t('diagnostics.repairLauncher')}
                  </Button>
                )}
                {!healthy && (
                  <Button variant="outline" size="sm" disabled={savingUiMode}
                    onClick={() => { void act('saveUiSettings', undefined, undefined, { uiMode: 'detailed', targetTab: 'settings' }) }}>
                    {t('simple.viewDiagnostics')}
                  </Button>
                )}
              </ControlRow>
              {connectorCtrl && <ConnectorSimpleUpdates ctrl={connectorCtrl} />}
            </SettingsGroup>
          ) : (
            <SettingsGroup
              title={t('diagnostics.title')}
              badge={t('diagnostics.passedSummary', { passed: passedChecks, total: state.checks.length })}
              bare
            >
              <ExpandableCard
                label={t('diagnostics.runtimeTitle')}
                description={healthy
                  ? t('diagnostics.allPassed')
                  : (failedChecks[0]
                    ? t('diagnostics.failedPrefix', { label: checkLabel(failedChecks[0].label), detail: failedChecks[0].detail })
                    : t('diagnostics.notReady'))}
                actions={(
                  <>
                    <span className="aaBridgeStatusInline">
                      <StateDot state={healthy ? 'done' : 'error'} />
                      <span>{healthy ? t('common.ok') : t('diagnostics.needsAttention')}</span>
                    </span>
                    <RefreshIconButton
                      label={t('common.checkAgain')}
                      spinning={checkingDiagnostics}
                      disabled={checkingDiagnostics || repairingLauncher}
                      onClick={() => { void act('check') }}
                    />
                    {failedChecks.some(check => check.label === 'Launcher') && (
                      <Button variant="primary" size="sm" disabled={repairingLauncher || checkingDiagnostics || !connections.ready}
                        onClick={() => { void act('repair') }}>
                        {repairingLauncher ? t('diagnostics.repairing') : t('diagnostics.repairLauncher')}
                      </Button>
                    )}
                    <CopyActionButton
                      text={JSON.stringify({
                        ...state, live: connections, ready: connections.ready,
                        connections: connections.connections, sessions: connections.sessions,
                      }, null, 2)}
                      label={t('diagnostics.copy')}
                      copiedLabel={t('common.copied')}
                    />
                    {!healthy && (
                      <Button variant="outline" size="sm" onClick={() => setSelectedTab('logs')}>
                        {t('diagnostics.viewLogs')}
                      </Button>
                    )}
                  </>
                )}
                open={showDiagnostics}
                onToggle={() => setDiagnosticsOpen(!showDiagnostics)}
                expandLabel={t('diagnostics.expandDetails')}
                collapseLabel={t('diagnostics.collapseDetails')}
              >
                <div className="aaBridgeExpandCardRow">
                  <div className="aaBridgeExpandCardRowCopy">
                    <span className={field.label}>{t('diagnostics.envSummary')}</span>
                    <span className={detail.subjectSpec}>
                      {[
                        `${t('diagnostics.hostLabel')}: ${state.host}`,
                        `${t('diagnostics.profileLabel')}: ${state.profile}`,
                        `${t('diagnostics.platformLabel')}: ${state.platform}`,
                        state.runtimeVersion ? `${t('diagnostics.dshVersionLabel')}: ${state.runtimeVersion}` : null,
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                </div>
                {settingsDamaged && (
                  <div className="aaBridgeExpandCardRow">
                    <p className={detail.reason}>
                      {t('diagnostics.repairSettingsHint')}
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
                      {check.ok ? t('common.ok') : t('diagnostics.checkFailed')}
                    </span>
                  </div>
                ))}
                {state.lastStart && (
                  <div className="aaBridgeExpandCardRow">
                    <div className="aaBridgeExpandCardRowCopy">
                      <span className={field.label}>{t('diagnostics.lastStart')}</span>
                      <span className={field.hint}>{new Date(state.lastStart.at).toLocaleString(language)}</span>
                      <span className={detail.subjectMeta}>{state.lastStart.message}</span>
                    </div>
                    <span className={detail.rowState}>
                      <StateDot state={state.lastStart.ok ? 'done' : 'error'} />
                      {state.lastStart.ok ? t('diagnostics.lastStartSucceeded') : t('common.failed')}
                    </span>
                  </div>
                )}
                <div className="aaBridgeExpandCardFooter">
                  <p className={field.hint}>{t('diagnostics.privacyHint')}</p>
                </div>
              </ExpandableCard>
            </SettingsGroup>
          )}

          {connectorCtrl && <ConnectorResourcesGroup />}
        </div>

        {orchesEnabled && (
          <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-orches-panel`} aria-labelledby={`${navId}-orches`} hidden={tab !== 'orches'}>
            <OrchesTab
              mode={uiMode}
              orches={state.orches}
              connector={state.connector}
              connectorCtrl={connectorCtrl}
              launcher={state.launcher}
              disabled={busy.size > 0}
              onState={next => { setState(next) }}
            />
          </div>
        )}

        {isDetailed && (
          <div className="aaBridgeTabPanel" role="tabpanel" id={`${navId}-logs-panel`} aria-labelledby={`${navId}-logs`} hidden={tab !== 'logs'}>
            <LogsSection active={tab === 'logs'} view={logView} onViewChange={setLogView} />
          </div>
        )}
      </div>
    </div>
  )
}

function PlacementSection({ placement }: { placement: BridgePlacement }) {
  const { t } = usePanelI18n()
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
      title={t('tabs.display')}
      footer={saveError ? <p className={detail.reason} role="alert">{saveError}</p> : undefined}
    >
      {!value ? (
        <p className="aaBridgeCardEmpty" role="status">{t('common.loading')}</p>
      ) : (
        <ToggleRow
          label={t('display.conversationLabel')}
          description={t('display.conversationDesc')}
          checked={pending.conversation ?? value.conversation}
          disabled={pending.conversation !== undefined}
          onChange={next => { void update('conversation', next) }}
        />
      )}
    </SettingsGroup>
  )
}

function CliAppWebForm({ appId, profile, saved, saving, saveError, t, onSave }: {
  appId: string
  profile: string
  saved: CliWebStartupOptions | undefined
  saving: boolean
  saveError: string
  t: PanelTranslate
  onSave: (hostText: string, portText: string, commandText: string) => void
}) {
  const [commandText, setCommandText] = useState(saved?.command ?? '')
  const [portText, setPortText] = useState(saved?.port !== undefined ? String(saved.port) : '')
  const [hostText, setHostText] = useState(saved?.host ?? '')
  const savedKey = JSON.stringify(saved ?? null)

  useEffect(() => {
    setCommandText(saved?.command ?? '')
    setPortText(saved?.port !== undefined ? String(saved.port) : '')
    setHostText(saved?.host ?? '')
  }, [savedKey])

  const parsedCommand = validateCliWebCommand(commandText)
  const parsedPort = parsePortInput(portText)
  const parsedHost = validateCliWebHost(hostText)
  const hasCustomCommand = parsedCommand.valid && parsedCommand.command !== ''
  const dirty = !parsedCommand.valid
    || parsedCommand.command !== (saved?.command ?? '')
    || !parsedPort.valid
    || parsedPort.port !== saved?.port
    || !parsedHost.valid
    || parsedHost.host !== (saved?.host ?? '')
  const invalid = saving || !parsedCommand.valid || !parsedPort.valid || !parsedHost.valid

  return (
    <div className="aaBridgeAppDetailForm">
      <SettingsForm
        state={{ available: true, writable: true, dirty, invalid, saving, failed: saveError !== '' }}
        labels={{ unavailable: '', readOnly: '', saveFailed: saveError, save: t('common.save'), saving: t('common.saving') }}
        onSave={() => { onSave(hostText, portText, commandText) }}
        onDiscard={() => {}}
      >
        <SettingsValueField
          id={`agent-bridge-cli-web-command-${appId}`}
          label={t('autostart.cliWebCommandLabel')}
          placeholder={`dsh --profile ${profile} --no-open`}
          hint={t('autostart.cliWebCommandHint')}
          text={commandText}
          invalid={!parsedCommand.valid}
          invalidLabel={!parsedCommand.valid && parsedCommand.reason === 'too-long'
            ? t('autostart.cliWebCommandTooLong')
            : t('autostart.cliWebCommandMultiline')}
          overridden={false}
          overriddenLabel=""
          resetLabel=""
          onReset={() => {}}
          disabled={saving}
          onEdit={setCommandText}
        />
        <SettingsValueField
          id={`agent-bridge-cli-web-port-${appId}`}
          label={t('autostart.cliWebPortLabel')}
          numeric
          placeholder="3080"
          hint={t('autostart.cliWebPortHint')}
          text={portText}
          invalid={!parsedPort.valid}
          invalidLabel={t('autostart.cliWebPortInvalid')}
          overridden={hasCustomCommand}
          overriddenLabel={t('autostart.cliWebOverriddenByCommand')}
          resetLabel=""
          onReset={() => {}}
          disabled={saving}
          onEdit={setPortText}
        />
        <SettingsValueField
          id={`agent-bridge-cli-web-host-${appId}`}
          label={t('autostart.cliWebHostLabel')}
          placeholder="127.0.0.1"
          hint={t('autostart.cliWebHostHint')}
          text={hostText}
          invalid={!parsedHost.valid}
          invalidLabel={!parsedHost.valid && parsedHost.reason === 'wildcard'
            ? t('autostart.cliWebHostWildcard')
            : t('autostart.cliWebHostInvalid')}
          overridden={hasCustomCommand}
          overriddenLabel={t('autostart.cliWebOverriddenByCommand')}
          resetLabel=""
          onReset={() => {}}
          disabled={saving}
          onEdit={setHostText}
        />
      </SettingsForm>
    </div>
  )
}
