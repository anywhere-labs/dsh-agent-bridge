/**
 * The ACP bridge's section on its plugin detail page. Sections, fact lists and status lines follow the
 * page's own (来源信息, 版本), and every control is a shared official primitive; nothing here styles itself.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button, DisclosureRow, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconCopyOutlineRegular, IconRefreshOutlineRegular,
  IconTrashOutlineRegular, SettingsForm, SettingsValueField, StateDot, Switch, Tag, useClipboardCopy,
} from '@deepseek-ai/dsh-client-ui-primitives'
import nextIcon from './icons/next.png'
import betaIcon from './icons/beta.png'
import officialIcon from './icons/official.png'
import { cua, detail, field } from './official-styles.js'
import {
  CONNECTIONS_PATH, type ApplicationDetectionSummary, type ConnectionState,
  type ManagementState, type StartupSettings,
} from '../management-contract.js'
import { callManagement, ManagementError, managementErrorText, readManagementWhenReady } from './management-client.js'
import { latestConnectionState, watchConnections, type LiveStatus } from './connections.js'
import { applicationDisplay, applicationTooltip, formatApplicationIssue, formatDetectionSummary } from './applications-view.js'
import { ConnectorSection } from './connector-section.js'

type Translate = (zh: string, en: string) => string
/** Each action marks only its own control busy. */
type Action = 'check' | 'save' | 'saveRouter' | 'repair' | 'preference' | 'application' | 'detectApplications' | 'removeApplication'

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

export function Panel({ language }: { language: string }) {
  const zh = language.startsWith('zh')
  const t: Translate = (chinese, english) => zh ? chinese : english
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
  const [pendingEnabled, setPendingEnabled] = useState<boolean>()
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [live, setLive] = useState<ConnectionState>()
  const [liveStatus, setLiveStatus] = useState<LiveStatus>('connecting')
  const [refreshError, setRefreshError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const liveSequence = useRef(0)
  const refreshRequest = useRef<AbortController | undefined>(undefined)
  const running = useRef(new Set<Action>())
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
        if (!controller.signal.aborted) setError(cause)
      } finally { loading = false }
    }
    const unwatch = watchConnections(value => {
      liveSequence.current++
      setLive(previous => latestConnectionState(previous, value))
      setRefreshError('')
      if (retryOnConnection) void load()
    }, setLiveStatus)
    void load()
    return () => { mounted.current = false; controller.abort(); unwatch(); refreshRequest.current?.abort() }
  }, [])
  async function refreshConnections() {
    if (refreshRequest.current) return
    const controller = new AbortController()
    refreshRequest.current = controller
    const sequence = liveSequence.current
    setRefreshing(true); setRefreshError('')
    try {
      const response = await fetch(CONNECTIONS_PATH, { cache: 'no-store', signal: controller.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const value = await response.json() as ConnectionState
      // An older manual response must not replace a snapshot pushed while it was in flight.
      if (mounted.current && sequence === liveSequence.current) setLive(previous => latestConnectionState(previous, value))
    } catch (cause) {
      if (!controller.signal.aborted) setRefreshError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      refreshRequest.current = undefined
      if (mounted.current) setRefreshing(false)
    }
  }
  async function act(action: Action, settings?: StartupSettings, applicationId?: string) {
    // Serialize management reads and writes so a late check cannot overwrite a saved preference.
    if (running.current.size > 0) return
    running.current.add(action)
    setBusy(new Set(running.current))
    const setActionError = action === 'preference' ? setPreferenceError
      : action === 'application' || action === 'detectApplications' || action === 'removeApplication' ? setApplicationError
        : action === 'save' ? setSaveError
          : action === 'saveRouter' ? setRouterSaveError : setError
    setActionError('')
    if (action === 'preference') setPendingEnabled(settings?.enabled)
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
      setState(value)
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
      setDraft(previous => {
        if (!previous || action === 'save') return value.settings
        // Immediate preferences must not submit or discard an edited timeout.
        const timeoutSeconds = previous.timeoutSeconds === state?.settings.timeoutSeconds
          ? value.settings.timeoutSeconds : previous.timeoutSeconds
        return { ...value.settings, timeoutSeconds }
      })
    } catch (cause) {
      if (!mounted.current) return
      setActionError(managementErrorText(cause, language))
    } finally {
      running.current.delete(action)
      if (mounted.current) {
        setPendingEnabled(undefined)
        setRemovingId(undefined)
        setBusy(new Set(running.current))
      }
    }
  }
  if (!state || !draft) {
    return <div className={detail.detailSection}>
      {Boolean(error)
        ? <>
          <p className={detail.reason} role="alert">{managementErrorText(error, language)}</p>
          <div className={detail.detailActions}>
            <Button variant="primary" size="sm" disabled={busy.has('check')} onClick={() => { void act('check') }}>{t('重试', 'Retry')}</Button>
          </div>
        </>
        : <p className={detail.status} role="status">{t('正在读取', 'Loading')}</p>}
    </div>
  }
  const checkLabel = (label: string) => zh ? CHECK_LABELS[label] ?? label : label
  const count = (value: number, unit: string, noun: string) => zh ? `${value} 个${unit}` : `${value} ${noun}${value === 1 ? '' : 's'}`
  const timeoutValid = Number.isInteger(draft.timeoutSeconds) && draft.timeoutSeconds >= 1 && draft.timeoutSeconds <= 600
  const parsedRouterPort = validPortInput(routerPortText)
  const routerDamaged = state.checks.some(check => check.label === 'Router settings' && !check.ok)
  const routerDirty = routerDamaged || parsedRouterPort.port !== state.routerSettings.port
  const savingRouter = busy.has('saveRouter')
  const selected = state.profiles.find(profile => profile.name === draft.profile)
  const applications = state.applications ?? []
  const selectedApp = applications.find(app => app.id === state.settings.defaultApp) ?? applications.find(app => app.id === state.defaultApp)
  const detectionById = new Map(detection?.results.map(result => [result.id, result]) ?? [])
  const detectionSummary = detection ? formatDetectionSummary(detection, language) : undefined
  const renderApplication = (app: typeof applications[number]) => {
    const display = applicationDisplay(app, applications)
    const icon = applicationIcons[app.kind]
    const isCurrent = state.currentApp === app.id
    const check = detectionById.get(app.id)
    return <span className={cua.application} style={{ minWidth: 0 }} title={applicationTooltip(app, language)}>
      {icon ? <img src={icon} width={32} height={32} alt="" draggable={false} /> : <span className={cua.iconPlaceholder} aria-hidden />}
      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, minWidth: 0 }}>
          <span className={field.label}>{display.title}</span>
          {isCurrent && <Tag tone="info" className={detail.statusTag}>{t('当前', 'Current')}</Tag>}
          {check && (!check.ok
            ? <Tag tone="danger" className={detail.statusTag}>{t('不可用', 'Unavailable')}</Tag>
            : <Tag tone="success" className={detail.statusTag}>{check.running ? t('运行中', 'Running') : t('可用', 'Available')}</Tag>)}
        </span>
        {display.disambiguator && <span className={detail.subjectSpec}>{display.disambiguator}</span>}
        {check && !check.ok && check.issues.length > 0 && <span className={detail.reason}>
          {check.issues.map(issue => formatApplicationIssue(issue, language)).join(zh ? '；' : '; ')}
        </span>}
      </span>
    </span>
  }
  const launchable = Boolean(selectedApp) || (draft.mode === 'desktop' ? state.desktopAvailable : state.cliAvailable && selected?.valid === true)
  // Damaged saved settings stay savable, so the panel can overwrite them.
  const dirty = state.checks.some(check => check.label === 'Startup settings' && !check.ok)
    || JSON.stringify(state.settings) !== JSON.stringify(draft)
  const saving = busy.has('save')
  const managing = busy.size > 0
  const failedChecks = state.checks.filter(check => !check.ok)
  const settingsDamaged = failedChecks.some(check => check.label === 'Startup settings')
  const connections = live ? latestConnectionState(state.live, live) : state.live
  const healthy = connections.ready && failedChecks.length === 0
  const autoStartEnabled = pendingEnabled ?? state.settings.enabled
  const toggleLabel = t('自动启动 DSH', 'Automatically start DSH')
  const connector = state.connector
  return <div className={detail.installedPanel}>
    <section className={detail.detailSection} aria-label={t('连接', 'Connection')}>
      <div className={detail.sectionHead}>
        <h4 className={detail.sectionTitle}>{t('连接', 'Connection')}</h4>
        <span className={detail.sectionCount}>{count(connections.connections, '连接', 'connection')} · {count(connections.sessions, '会话', 'session')}</span>
        <span className={detail.versionSpacer} />
        <Button variant="primary" size="sm" icon={<IconRefreshOutlineRegular size={13} />} disabled={refreshing}
          onClick={() => { void refreshConnections() }}>{refreshing ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh')}</Button>
        <CopyButton text={state.launcher} label={t('复制连接命令', 'Copy command')} copiedLabel={t('已复制', 'Copied')} />
      </div>
      <dl className={detail.facts}>
        <Fact label={t('ACP / AAP 服务', 'ACP / AAP service')}>
          <StateText ok={connections.ready} text={connections.ready ? t('已就绪', 'Ready') : t('未就绪', 'Not ready')} />
        </Fact>
        <Fact label={t('连接命令（自动识别 ACP / AAP）', 'Command (auto-detects ACP / AAP)')}><code>{state.launcher}</code></Fact>
      </dl>
      {liveStatus !== 'live' && <p className={detail.status} role="status">{liveStatus === 'connecting'
        ? t('正在连接实时更新…', 'Connecting to live updates…')
        : t('实时更新已中断，正在重连；当前显示上次状态', 'Live updates interrupted. Reconnecting; showing the last snapshot.')}</p>}
      {refreshError && <p className={detail.reason} role="alert">{refreshError}</p>}

    </section>
    {state.aap && <section className={detail.detailSection} aria-label={t('AAP 传输', 'AAP transports')}>
      <div className={detail.sectionHead}>
        <h4 className={detail.sectionTitle}>{t(`AAP v${state.aap.protocolVersion} 传输`, `AAP v${state.aap.protocolVersion} transports`)}</h4>
        {connections.aap && <span className={detail.sectionCount}>
          {count(connections.aap.activeWatchers, '订阅', 'watcher')} · {count(connections.aap.trackedSessions, '会话', 'session')}
        </span>}
        <span className={detail.versionSpacer} />
        <CopyButton text={state.aap.stdioCommand} label={t('复制 AAP 命令', 'Copy AAP command')} copiedLabel={t('已复制', 'Copied')} />
      </div>
      <dl className={detail.facts}>
        <Fact label={t('MeshCall 服务', 'MeshCall services')}><code>{state.aap.services.join(', ')}</code></Fact>
        <Fact label={t('实例 ID', 'Instance ID')}><code>{state.aap.instanceId}</code></Fact>
        <Fact label={t('MeshCall Router', 'MeshCall Router')}><code>{state.aap.routerUrl}</code></Fact>
        <Fact label={t('MeshCall HTTP', 'MeshCall HTTP')}><code>{state.aap.httpUrl}</code></Fact>
        <Fact label={t('AAP stdio 命令', 'AAP stdio command')}><code>{state.aap.stdioCommand}</code></Fact>
      </dl>
      {state.aap.portFallbackReason && <p className={detail.reason} role="status">{t(
        `配置的端口 ${state.aap.requestedPort ?? ''} 不可用（${state.aap.portFallbackReason}），已自动改用当前端口。`,
        `Configured port ${state.aap.requestedPort ?? ''} was unavailable (${state.aap.portFallbackReason}); fell back to the active port.`,
      )}</p>}
      <SettingsForm
        state={{ available: true, writable: true, dirty: routerDirty, invalid: managing || !parsedRouterPort.valid, saving: savingRouter, failed: routerSaveError !== '' }}
        labels={{ unavailable: '', readOnly: '', saveFailed: routerSaveError, save: t('保存', 'Save'), saving: t('保存中…', 'Saving…') }}
        onSave={() => { void act('saveRouter') }} onDiscard={() => {}}>
        <SettingsValueField id="agent-bridge-router-port" label={t('监听端口', 'Listen port')} numeric
          hint={t('0 或留空为自动分配，1024–65535 为固定端口；下次重启插件或 DSH 后生效，端口占用时自动回退随机端口',
            '0 or blank for automatic, 1024–65535 for a fixed port; takes effect on next plugin/DSH restart and falls back automatically if busy')}
          text={routerPortText} invalid={!parsedRouterPort.valid}
          invalidLabel={t('请输入 0 或 1024–65535 之间的整数', 'Enter 0 or a whole number from 1024 to 65535')}
          overridden={Boolean(state.routerPortOverridden)}
          overriddenLabel={t('当前运行实例已由环境变量或插件配置覆盖', 'Current runtime overridden by environment variable or plugin config')}
          resetLabel="" onReset={() => {}} disabled={managing}
          onEdit={setRouterPortText} />
      </SettingsForm>
    </section>}
    {connector && <ConnectorSection connector={connector} language={language} disabled={managing} onState={setState} />}
    <section className={detail.detailSection} aria-label={t('首选项', 'Preferences')}>
      <div className={detail.sectionHead}><h4 className={detail.sectionTitle}>{t('首选项', 'Preferences')}</h4></div>
      <div className={field.field}>
        <div className={field.head}>
          <span className={field.label}>{toggleLabel}</span>
          <Switch label={toggleLabel} checked={autoStartEnabled} disabled={managing}
            onChange={enabled => { void act('preference', { ...state.settings, enabled }) }} />
        </div>
        <p className={field.hint}>{t('客户端连接时，若 DSH 未运行则自动启动。', 'Start DSH when a client connects if it is not running.')}</p>
        {preferenceError && <p className={detail.reason} role="alert">{preferenceError}</p>}
      </div>
    </section>
    <fieldset className={detail.detailSection} aria-label={t('启动配置', 'Startup')} disabled={!autoStartEnabled}
      style={{ border: 0, margin: 0, padding: 0, minWidth: 0,
        opacity: autoStartEnabled ? undefined : 0.55, filter: autoStartEnabled ? undefined : 'grayscale(1)' }}>
      <div className={detail.sectionHead}>
        <h4 className={detail.sectionTitle}>{t('启动配置', 'Startup')}</h4>
        {applications.length > 0 && <span className={detail.sectionCount}>{count(applications.length, '配置', 'config')}</span>}
        <span className={detail.versionSpacer} />
        <Button variant="primary" size="sm" icon={<IconRefreshOutlineRegular size={13} />} disabled={managing}
          onClick={() => { void act('detectApplications') }}>
          {busy.has('detectApplications') ? t('检测中…', 'Checking…') : t('检测', 'Check')}</Button>
      </div>
      {applications.length === 0 && <dl className={detail.facts}>
        <Fact label={t('默认应用', 'Default application')}>{t('暂无可用应用', 'No application available')}</Fact>
      </dl>}
      {applications.length > 0 && <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) max-content max-content max-content',
        alignItems: 'center', rowGap: 'inherit', columnGap: 12, overflowWrap: 'anywhere' }}>
        {applications.map(app => {
          const isCurrent = state.currentApp === app.id
          return <Fragment key={app.id}>
            {renderApplication(app)}
            <CopyButton text={`--app ${app.id}`} label={t('复制参数', 'Copy arguments')} copiedLabel={t('已复制', 'Copied')} />
            {selectedApp?.id === app.id
              ? <span className={detail.rowState} style={{ justifySelf: 'center' }}><StateDot state="done" />{t('默认', 'Default')}</span>
              : <Button variant="primary" size="sm" disabled={managing}
                onClick={() => { void act('application', { ...state.settings, defaultApp: app.id, mode: 'desktop', profile: '' }) }}>
                {t('设为默认', 'Set as default')}</Button>}
            <Button variant="outline" size="sm" className={detail.danger} icon={<IconTrashOutlineRegular size={13} />}
              disabled={managing || isCurrent}
              title={isCurrent ? t('无法移除当前运行中的应用', 'Cannot remove the currently running application') : t('移除此启动配置', 'Remove this startup configuration')}
              onClick={() => { void act('removeApplication', undefined, app.id) }}>
              {removingId === app.id ? t('移除中…', 'Removing…') : t('移除', 'Remove')}</Button>
          </Fragment>
        })}
      </div>}
      {detectionSummary && <p className={detectionSummary.ok ? detail.status : detail.reason} role="status">{detectionSummary.text}</p>}
      {applicationError && <p className={detail.reason} role="alert">{applicationError}</p>}
      {autoStartEnabled && !launchable && <p className={detail.reason}>{t('暂无可用的启动配置，请先手动启动 DSH。', 'No startup configuration is available. Start DSH manually.')}</p>}
      {/* Windows and macOS start such an app with its window hidden (autostart.ts); elsewhere it opens a window. */}
      {selectedApp && !selectedApp.background && state.platform !== 'win32' && state.platform !== 'darwin' && autoStartEnabled
        && <p className={field.hint}>{t('启动时可能打开窗口。', 'Startup may open a window.')}</p>}
      <SettingsForm
        state={{ available: true, writable: true, dirty, invalid: managing || !timeoutValid || (draft.enabled && !launchable), saving, failed: saveError !== '' }}
        labels={{ unavailable: '', readOnly: '', saveFailed: saveError, save: t('保存', 'Save'), saving: t('保存中…', 'Saving…') }}
        onSave={() => { void act('save') }} onDiscard={() => {}}>
        <SettingsValueField id="agent-bridge-start-timeout" label={t('启动等待时间（秒）', 'Startup timeout (seconds)')} numeric
          hint={t('1–600，默认 90', '1–600, 90 by default')}
          text={Number.isNaN(draft.timeoutSeconds) ? '' : String(draft.timeoutSeconds)} invalid={!timeoutValid}
          invalidLabel={t('请输入 1–600 之间的整数', 'Enter a whole number from 1 to 600')}
          overridden={false} overriddenLabel="" resetLabel="" onReset={() => {}} disabled={managing}
          onEdit={text => { setDraft({ ...draft, timeoutSeconds: text.trim() === '' ? Number.NaN : Number(text) }) }} />
      </SettingsForm>
    </fieldset>
    <section className={detail.detailSection} aria-label={t('诊断', 'Diagnostics')}>
      <div className={detail.sectionHead}>
        <h4 className={detail.sectionTitle}>{t('连接环境', 'Connection environment')}</h4>
        <StateText ok={healthy} text={healthy ? t('正常', 'OK') : t('异常', 'Needs attention')} />
        <span className={detail.versionSpacer} />
        <Button variant="primary" size="sm" icon={<IconRefreshOutlineRegular size={13} />} disabled={managing}
          onClick={() => { void act('check') }}>{busy.has('check') ? t('检查中…', 'Checking…') : t('重新检查', 'Check again')}</Button>
      </div>
      {Boolean(error) && <p className={detail.reason} role="alert">{managementErrorText(error, language)}</p>}
      {!connections.ready && <p className={detail.reason}>{t('ACP / AAP 服务尚未就绪。', 'The ACP / AAP service is not ready.')}</p>}
      {failedChecks.map(check => <p key={check.label} className={detail.reason}>{checkLabel(check.label)}{zh ? '：' : ': '}{check.detail}</p>)}
      {settingsDamaged && <p className={detail.reason}>{t('请在启动配置中点击「保存」。', 'Click Save in Startup to save the configuration again.')}</p>}
      {failedChecks.some(check => check.label === 'Launcher') && <div className={detail.detailActions}>
        <Button variant="primary" size="sm" disabled={managing || !connections.ready}
          onClick={() => { void act('repair') }}>{busy.has('repair') ? t('修复中…', 'Repairing…') : t('修复启动脚本', 'Repair launcher')}</Button>
      </div>}
      <DisclosureRow title={t('诊断详情', 'Diagnostic details')} icon={<IconChevronDownOutlineRegular />} previewChevron={false}
        open={diagnosticsOpen} expandable expandOnRowClick onToggle={() => { setDiagnosticsOpen(!diagnosticsOpen) }}>
        <div className={detail.detailSection}>
          <div>
            {state.checks.map(check => <div key={check.label} className={field.field}>
              <div className={field.head}>
                <span className={field.label}>{checkLabel(check.label)}</span>
                <StateText ok={check.ok} text={check.ok ? t('正常', 'OK') : t('异常', 'Failed')} />
              </div>
              <p className={detail.subjectSpec}>{check.detail}</p>
            </div>)}
            {state.lastStart && <div className={field.field}>
              <div className={field.head}>
                <span className={field.label}>{t('最近一次启动', 'Last start')}</span>
                <StateText ok={state.lastStart.ok} text={state.lastStart.ok ? t('成功', 'Succeeded') : t('失败', 'Failed')} />
              </div>
              <p className={field.hint}>{new Date(state.lastStart.at).toLocaleString(language)}</p>
              <p className={detail.subjectMeta}>{state.lastStart.message}</p>
            </div>}
          </div>
          <div className={detail.detailActions}>
            <CopyButton text={JSON.stringify({ ...state, live: connections, ready: connections.ready,
              connections: connections.connections, sessions: connections.sessions }, null, 2)} label={t('复制诊断信息', 'Copy diagnostics')} copiedLabel={t('已复制', 'Copied')} />
          </div>
          <p className={field.hint}>{t('含本机路径、客户端信息和会话标题。', 'Includes local paths, client information and session titles.')}</p>
        </div>
      </DisclosureRow>
    </section>
  </div>
}

/** One row of the page's fact list, as 来源信息 draws it. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>
}

/** A state dot with its text, as the component rows show their state. */
function StateText({ ok, text, title }: { ok: boolean; text: string; title?: string }) {
  return <span className={detail.rowState} title={title}><StateDot state={ok ? 'done' : 'error'} />{text}</span>
}

/** A copy action with the official one-second confirmation. */
function CopyButton({ text, label, copiedLabel }: { text: string; label: string; copiedLabel: string }) {
  const { copied, onCopy } = useClipboardCopy(text)
  return <Button variant="primary" size="sm" icon={copied ? <IconCheckOutlineRegular size={13} /> : <IconCopyOutlineRegular size={13} />}
    onClick={onCopy}>{copied ? copiedLabel : label}</Button>
}
