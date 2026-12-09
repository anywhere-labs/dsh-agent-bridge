/**
 * Agents Anywhere Connector UI built on official `@deepseek-ai/dsh-client-ui-primitives`
 * (`Button`, `Input`, `Modal`, `DisclosureRow`, `StateDot`, `Tag`) and compiled official styles.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular, IconDownloadOutlineRegular,
  IconGlobeOutlineRegular, IconLinkOutlineRegular, IconLoadingOutlineRegular, IconRefreshOutlineRegular,
  IconUserOutlineRegular, Input, Menu, Modal, StateDot, Switch, Tag, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { formatConnectorUpdateFeedback, formatConnectorVersion } from './connector-update-view.js'
import {
  ControlRow, CopyActionButton, ExpandableRow, ExternalLink, FactRow, RefreshIconButton,
  SettingsGroup, ToggleRow,
} from './controls.js'
import { callManagement, managementErrorText } from './management-client.js'
import { detail } from './official-styles.js'
import type {
  ConnectorManagementState, ConnectorPairingSummary, ManagementState,
} from '../management-contract.js'

const LOGIN_POLL_INTERVAL_MS = 2_500
const CONNECTOR_POLL_INTERVAL_MS = 4_000
const AGENTS_ANYWHERE_URL = 'https://www.agents-anywhere.com'

const HOME_LINKS = [
  { zh: '下载桌面端', en: 'Download Desktop', url: AGENTS_ANYWHERE_URL, icon: 'download' as const },
  { zh: '内测交流群', en: 'Beta Community', url: 'https://github.com/anywhere-labs/Agents-Anywhere#%E4%BA%A4%E6%B5%81%E4%B8%8E%E5%8F%8D%E9%A6%88', icon: 'link' as const },
  { zh: 'GitHub', en: 'GitHub', url: 'https://github.com/anywhere-labs/Agents-Anywhere', icon: 'link' as const },
] as const

function CloudGlyph() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </svg>
  )
}

function ServerGlyph() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="20" height="8" x="2" y="2" rx="2" ry="2" />
      <rect width="20" height="8" x="2" y="14" rx="2" ry="2" />
      <line x1="6" x2="6.01" y1="6" y2="6" />
      <line x1="6" x2="6.01" y1="18" y2="18" />
    </svg>
  )
}

function AnywhereGlyph() {
  return (
    <svg width={16} height={16} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d="M13.5 14 L28.5 28 L13.5 42" stroke="currentColor" strokeWidth="9.5" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="24" y="47" width="30" height="7" rx="2.5" fill="currentColor" />
    </svg>
  )
}

export function resolveWebUrl(serverUrl: string | null | undefined, fallback: string): string {
  const base = (serverUrl || fallback).trim()
  try {
    const parsed = new URL(base)
    if (['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && parsed.port === '8080') {
      parsed.port = '3001'
    }
    return parsed.origin
  } catch {
    return fallback
  }
}

export function normalizeCustomServerUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('empty_server_url')
  if (/\s/u.test(trimmed)) throw new Error('invalid_server_url')
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('invalid_server_url')
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !parsed.hostname
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('invalid_server_url')
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '')
  return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin
}

function resolveLegalUrls(serverUrl: string | null | undefined, fallback: string): { termsUrl: string; privacyUrl: string } {
  const origin = resolveWebUrl(serverUrl, fallback).replace(/\/+$/u, '')
  return {
    termsUrl: `${origin}/terms`,
    privacyUrl: `${origin}/privacy`,
  }
}

function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

export type ConnectorStateMode = 'action' | 'poll'

function isLifecycleAction(label: string): boolean {
  return label === 'toggle'
    || label === 'start'
    || label === 'poll'
    || label === 'cancelLogin'
    || label === 'offline'
    || label === 'logout'
    || label.startsWith('login:')
    || label.startsWith('online')
}

export interface ConnectorController {
  readonly connector: ConnectorManagementState
  readonly busyActions: ReadonlySet<string>
  readonly connectionBusy: boolean
  readonly refreshing: boolean
  readonly openingDesktop: boolean
  readonly checkingUpdate: boolean
  readonly autoUpdateBusy: boolean
  readonly enabledChecked: boolean
  readonly autoUpdateChecked: boolean
  readonly error: string
  readonly checkUpdateError: string
  readonly dotState: StateDotState
  readonly connectionText: string
  readonly modeText: string
  readonly userText: string
  readonly webAppUrl: string
  readonly sameDefaultServer: boolean
  readonly serverUrl: string
  readonly setServerUrl: (value: string) => void
  readonly verifyUrl: string | null
  readonly loginTarget: 'cloud' | 'server'
  readonly clearError: () => void
  isActionBusy: (key: string) => boolean
  runAction: (label: string, body?: object, onSuccess?: (next: ManagementState) => void) => Promise<void>
  startLogin: (target: 'cloud' | 'server', explicitServerUrl?: string) => void
}

export function useConnectorController(
  connector: ConnectorManagementState | undefined,
  language: string,
  onApplyState: (next: ManagementState, mode: ConnectorStateMode) => void,
): ConnectorController | undefined {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingEnabled, setPendingEnabled] = useState<boolean | undefined>(undefined)
  const [pendingAutoUpdate, setPendingAutoUpdate] = useState<boolean | undefined>(undefined)
  const [error, setError] = useState('')
  const [checkUpdateError, setCheckUpdateError] = useState('')
  const [serverUrl, setServerUrl] = useState(connector?.settings.serverUrl ?? '')
  const [loginTarget, setLoginTarget] = useState<'cloud' | 'server'>('cloud')
  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const mounted = useRef(true)
  const inFlight = useRef(new Set<string>())
  const actionEpoch = useRef(0)
  const pollSeq = useRef(0)
  const lastSyncedServerUrl = useRef<string | undefined>(connector?.settings.serverUrl)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const saved = connector?.settings.serverUrl
    if (saved === lastSyncedServerUrl.current) return
    lastSyncedServerUrl.current = saved
    if (saved) setServerUrl(saved)
  }, [connector?.settings.serverUrl])

  useEffect(() => {
    if (!connector?.pendingLogin) setLoginUrl(null)
  }, [connector?.pendingLogin])

  const ownership = connector?.ownership
  const pendingUserCode = connector?.pendingLogin?.userCode
  const pendingExpiresAt = connector?.pendingLogin?.expiresAt

  useEffect(() => {
    if (ownership !== 'managed' || !pendingUserCode || !pendingExpiresAt) return
    let cancelled = false
    const poll = async () => {
      if (cancelled || Date.now() >= Date.parse(pendingExpiresAt)) return
      if ([...inFlight.current].some(isLifecycleAction)) return
      const epoch = actionEpoch.current
      try {
        const next = await callManagement({ action: 'connectorLoginPoll' })
        if (!cancelled && mounted.current && epoch === actionEpoch.current) {
          onApplyState(next, 'poll')
        }
      } catch { /* Silent poll; manual refresh/check reports errors. */ }
    }
    const timer = setInterval(() => { void poll() }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [ownership, pendingUserCode, pendingExpiresAt, onApplyState])

  const hasConnector = Boolean(connector)
  const hasPendingLogin = Boolean(connector?.pendingLogin)

  useEffect(() => {
    if (!hasConnector) return
    let cancelled = false
    const syncState = async () => {
      if (cancelled || hasPendingLogin) return
      if (inFlight.current.has('refresh') || inFlight.current.has('openDesktop') || [...inFlight.current].some(isLifecycleAction)) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const epoch = actionEpoch.current
      const seq = ++pollSeq.current
      try {
        const next = await callManagement()
        if (!cancelled && mounted.current && epoch === actionEpoch.current && seq === pollSeq.current) {
          onApplyState(next, 'poll')
        }
      } catch { /* Silent background sync; manual actions surface errors. */ }
    }
    const timer = setInterval(() => { void syncState() }, CONNECTOR_POLL_INTERVAL_MS)
    const onFocusOrVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void syncState()
      }
    }
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocusOrVisible)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onFocusOrVisible)
    return () => {
      cancelled = true
      clearInterval(timer)
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocusOrVisible)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onFocusOrVisible)
    }
  }, [hasConnector, hasPendingLogin, onApplyState])

  if (!connector) return undefined

  async function runAction(label: string, body?: object, onSuccess?: (next: ManagementState) => void) {
    if (inFlight.current.has(label)) return
    if (isLifecycleAction(label) && [...inFlight.current].some(isLifecycleAction)) return

    inFlight.current.add(label)
    actionEpoch.current++
    setBusyActions(new Set(inFlight.current))
    setError('')
    if (label === 'checkUpdate') setCheckUpdateError('')

    const optimisticEnabled = body && 'enabled' in body && typeof (body as { enabled?: unknown }).enabled === 'boolean'
      ? (body as { enabled: boolean }).enabled
      : undefined
    if (label === 'toggle' && optimisticEnabled !== undefined) {
      setPendingEnabled(optimisticEnabled)
    }
    if (label === 'autoUpdate' && optimisticEnabled !== undefined) {
      setPendingAutoUpdate(optimisticEnabled)
    }

    try {
      const next = await callManagement(body)
      if (!mounted.current) return
      actionEpoch.current++
      onApplyState(next, 'action')
      onSuccess?.(next)
    } catch (cause) {
      if (mounted.current) {
        const msg = managementErrorText(cause, language)
        setError(msg)
        if (label === 'checkUpdate') setCheckUpdateError(msg)
      }
    } finally {
      inFlight.current.delete(label)
      if (mounted.current) {
        if (label === 'toggle') setPendingEnabled(undefined)
        if (label === 'autoUpdate') setPendingAutoUpdate(undefined)
        setBusyActions(new Set(inFlight.current))
      }
    }
  }

  function startLogin(target: 'cloud' | 'server', explicitServerUrl?: string) {
    setLoginTarget(target)
    setLoginUrl(null)
    const targetUrl = target === 'cloud' ? '' : (explicitServerUrl ?? serverUrl).trim()
    void runAction(`login:${target}`, { action: 'connectorLoginStart', serverUrl: targetUrl }, (next) => {
      if (target === 'cloud') {
        setServerUrl('')
      } else if (targetUrl) {
        setServerUrl(targetUrl)
      }
      const pending = next.connector?.pendingLogin
      const url = pending?.verificationUriComplete || pending?.verificationUri
      if (url) {
        setLoginUrl(url)
        openExternal(url)
      }
    })
  }

  const connectionBusy = [...busyActions].some(isLifecycleAction)
  const refreshing = busyActions.has('refresh')
  const openingDesktop = busyActions.has('openDesktop')
  const checkingUpdate = busyActions.has('checkUpdate') || Boolean(connector.update?.checking)
  const autoUpdateBusy = busyActions.has('autoUpdate')
  const transitioning = [...busyActions].some(action =>
    action === 'start'
    || action === 'offline'
    || action === 'logout'
    || action === 'toggle'
    || action.startsWith('login:')
    || action.startsWith('online'),
  )
  const status = connector.status
  const pending = connector.pendingLogin
  const verifyUrl = pending ? (pending.verificationUriComplete || pending.verificationUri) : loginUrl
  const isDesktopInstalled = connector.ownership === 'delegated'
    && connector.delegatedKind === 'desktop'
    && connector.desktop?.status === 'installed'

  const dotState: StateDotState = connector.ownership === 'error' || connector.ownership === 'conflict' || status?.connection === 'error'
    ? 'error'
    : connector.ownership === 'starting' || Boolean(pending) || status?.connection === 'connecting' || transitioning
      ? 'ongoing'
      : isDesktopInstalled
        ? 'warning'
        : status?.online || (connector.ownership === 'delegated' && connector.delegatedKind === 'desktop' && !status)
          ? 'done'
          : 'warning'

  const connectionText = !status
    ? (connector.ownership === 'starting'
      ? t('正在启动…', 'Starting…')
      : connector.ownership === 'conflict'
        ? t('进程冲突', 'Conflict')
        : isDesktopInstalled
          ? t('桌面端未启动', 'Desktop not running')
          : connector.ownership === 'delegated' && connector.delegatedKind === 'desktop'
            ? t('由桌面端管理', 'Managed by Desktop')
            : connector.ownership === 'delegated' && connector.delegatedKind === 'external'
              ? t('由其他实例管理', 'Managed by another instance')
              : connector.ownership === 'delegated'
                ? t('由外部进程管理', 'Managed externally')
                : t('未运行', 'Stopped'))
    : pending
      ? t('等待授权登录…', 'Waiting for sign-in…')
      : status.needsEnrollmentChoice
        ? t('待选择上线模式', 'Choose device mode')
        : status.connection === 'online'
          ? t('在线', 'Online')
          : status.connection === 'connecting'
            ? t('正在连接…', 'Connecting…')
            : status.connection === 'error'
              ? t('连接异常', 'Connection error')
              : t('已离线（仅本机）', 'Offline')

  const modeText = status?.mode === 'encrypted'
    ? t('端到端加密', 'Encrypted')
    : status?.mode === 'normal'
      ? t('普通模式', 'Normal')
      : t('未选择', 'Not enrolled')

  const userText = !status?.loggedIn
    ? t('未登录', 'Not signed in')
    : status.user
      ? (status.user.name || status.user.email || status.user.id)
      : t('已登录设备', 'Signed-in device')

  const webAppUrl = resolveWebUrl(status?.serverUrl, connector.settings.serverUrl || connector.defaultServerUrl)
  const sameDefaultServer = Boolean(
    status?.serverUrl && status.serverUrl.trim().replace(/\/+$/u, '') === connector.defaultServerUrl.trim().replace(/\/+$/u, ''),
  )

  return {
    connector,
    busyActions,
    connectionBusy,
    refreshing,
    openingDesktop,
    checkingUpdate,
    autoUpdateBusy,
    enabledChecked: pendingEnabled ?? connector.settings.enabled,
    autoUpdateChecked: pendingAutoUpdate ?? Boolean(connector.update?.autoUpdate),
    error,
    checkUpdateError,
    dotState,
    connectionText,
    modeText,
    userText,
    webAppUrl,
    sameDefaultServer,
    serverUrl,
    setServerUrl: (value: string) => { setServerUrl(value); setError('') },
    verifyUrl,
    loginTarget,
    clearError: () => setError(''),
    isActionBusy: (key: string) => busyActions.has(key),
    runAction,
    startLogin,
  }
}

function ConnectorInlineLoginCard({ ctrl, language }: {
  ctrl: ConnectorController
  language: string
}) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const { connector, connectionBusy, isActionBusy, error } = ctrl
  const pending = connector.pendingLogin
  const prefilledCustom = connector.settings.serverUrl
    && connector.settings.serverUrl !== connector.defaultServerUrl
    ? connector.settings.serverUrl
    : ''

  const [showSelfHosted, setShowSelfHosted] = useState(false)
  const [customUrl, setCustomUrl] = useState(prefilledCustom)
  const [selectedServer, setSelectedServer] = useState<{ target: 'cloud' | 'server'; url: string } | null>(null)
  const [validationError, setValidationError] = useState('')

  const showingChoice = !selectedServer && !pending
  const activeServerUrl = pending?.serverUrl || selectedServer?.url || connector.defaultServerUrl
  const { termsUrl, privacyUrl } = resolveLegalUrls(
    showingChoice ? connector.defaultServerUrl : activeServerUrl,
    connector.defaultServerUrl,
  )
  const startingLogin = isActionBusy('login:cloud') || isActionBusy('login:server')
  const inlineError = error || connector.lastError || connector.status?.lastError
  const agentsLink = <ExternalLink className="aaBridgeInlineLink" href={AGENTS_ANYWHERE_URL}>Agents Anywhere</ExternalLink>

  const legalFooter = (
    <p className="aaBridgeLoginLegal">
      {zh ? (
        <>
          继续即表示同意<ExternalLink href={termsUrl}>用户条款</ExternalLink>和
          <ExternalLink href={privacyUrl}>隐私政策</ExternalLink>。
        </>
      ) : (
        <>
          By continuing, you agree to the <ExternalLink href={termsUrl}>Terms of Service</ExternalLink> and{' '}
          <ExternalLink href={privacyUrl}>Privacy Policy</ExternalLink>.
        </>
      )}
    </p>
  )

  const submitCustomServer = () => {
    if (connectionBusy) return
    try {
      const normalized = normalizeCustomServerUrl(customUrl)
      setValidationError('')
      ctrl.clearError()
      setSelectedServer({ target: 'server', url: normalized })
    } catch {
      setValidationError(t(
        '请输入有效的 HTTP 或 HTTPS 服务器地址（不含账号密码或查询参数）。',
        'Enter a valid HTTP or HTTPS server URL without credentials or query parameters.',
      ))
    }
  }

  const handleChangeServer = () => {
    if (connectionBusy) return
    ctrl.clearError()
    if (pending) {
      void ctrl.runAction('cancelLogin', { action: 'connectorLoginCancel' }, () => {
        setSelectedServer(null)
      })
      return
    }
    setSelectedServer(null)
  }

  return (
    <div className="aaBridgeCard aaBridgeSignedOut">
      <div className="aaBridgeSignedOutTitle">
        {pending
          ? t('等待浏览器授权登录', 'Waiting for browser authorization')
          : (zh ? <>登录 {agentsLink}</> : <>Sign in to {agentsLink}</>)}
      </div>
      {showingChoice ? (
        <div className="aaBridgeSignedOutDescription">
          {t('在手机或 Web 端访问这台电脑上的 DSH 与其他 Agent、会话和工作空间。', 'Access DSH and your local agents, sessions, and workspaces from any device.')}
        </div>
      ) : pending && (
        <div className="aaBridgeSignedOutDescription">
          {t('完成授权后将自动返回，请核对下方授权码。', 'Status updates automatically after authorization. Verify the code below.')}
        </div>
      )}

      <div className="aaBridgeLoginInlineBody">
        <div className="aaBridgeLoginStack">
          {showingChoice ? (
            <>
              <Button
                variant="primary"
                className="aaBridgeLoginPillBtn"
                icon={<CloudGlyph />}
                disabled={connectionBusy}
                onClick={() => {
                  setValidationError('')
                  ctrl.clearError()
                  setSelectedServer({ target: 'cloud', url: connector.defaultServerUrl })
                }}
              >
                {t('登录 Agents Anywhere Cloud', 'Sign in to Agents Anywhere Cloud')}
              </Button>

              {showSelfHosted ? (
                <form
                  className="aaBridgeLoginStack"
                  onSubmit={(event) => {
                    event.preventDefault()
                    submitCustomServer()
                  }}
                >
                  <div className="aaBridgeLoginDivider" aria-hidden="true">
                    <span />
                    <span>{t('或', 'OR')}</span>
                    <span />
                  </div>
                  <div>
                    <label className="aaBridgeLoginFieldLabel" htmlFor="aa-bridge-selfhosted-url">
                      {t('连接到你自己的 Agents Anywhere 服务实例', 'Connect to your own Agents Anywhere server')}
                    </label>
                    <Input
                      id="aa-bridge-selfhosted-url"
                      className="aaBridgeLoginServerInput"
                      icon={<ServerGlyph />}
                      type="text"
                      inputMode="url"
                      autoComplete="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      autoFocus
                      disabled={connectionBusy}
                      value={customUrl}
                      onChange={(event) => {
                        setCustomUrl(event.target.value)
                        setValidationError('')
                        ctrl.clearError()
                      }}
                      placeholder={t('输入服务器地址，例如 https://your-server.com', 'Server address, e.g. https://your-server.com')}
                      aria-invalid={Boolean(validationError) || undefined}
                    />
                    {validationError && <p className={detail.reason} role="alert">{validationError}</p>}
                  </div>
                  <Button
                    type="submit"
                    variant="outline"
                    className="aaBridgeLoginPillBtn aaBridgeLoginOutlineBtn"
                    disabled={connectionBusy || !customUrl.trim()}
                  >
                    {t('连接服务器', 'Connect to server')}
                  </Button>
                </form>
              ) : (
                <Button
                  variant="ghost"
                  className="aaBridgeLoginTextBtn"
                  disabled={connectionBusy}
                  onClick={() => {
                    setValidationError('')
                    ctrl.clearError()
                    setShowSelfHosted(true)
                  }}
                >
                  {t('连接到你自己的 Agents Anywhere 服务实例', 'Connect to your own Agents Anywhere server')}
                </Button>
              )}
            </>
          ) : (
            <>
              <div className="aaBridgeLoginServerBar">
                <span className="aaBridgeLoginServerInfo">
                  <ServerGlyph />
                  <span className="aaBridgeLoginServerUrl" title={activeServerUrl}>{activeServerUrl}</span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="aaBridgeLoginBackBtn"
                  icon={<IconChevronLeftOutlineRegular size={12} />}
                  disabled={connectionBusy}
                  onClick={handleChangeServer}
                >
                  {t('更换服务器', 'Use a different server')}
                </Button>
              </div>

              {pending ? (
                <>
                  <div className="aaBridgeLoginCodeBox">
                    <span className="aaBridgeLoginCodeValue">{pending.userCode}</span>
                    <CopyActionButton text={pending.userCode} label={t('复制', 'Copy')} copiedLabel={t('已复制', 'Copied')} />
                  </div>
                  <div className="aaBridgeLoginWaitingActions">
                    {ctrl.verifyUrl && (
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<IconGlobeOutlineRegular size={14} />}
                        onClick={() => openExternal(ctrl.verifyUrl!)}
                      >
                        {t('在浏览器中打开', 'Open in browser')}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={connectionBusy}
                      onClick={() => { void ctrl.runAction('poll', { action: 'connectorLoginPoll' }) }}
                    >
                      {isActionBusy('poll') ? t('检查中…', 'Checking…') : t('立即检查', 'Check status')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={connectionBusy}
                      onClick={() => { void ctrl.runAction('cancelLogin', { action: 'connectorLoginCancel' }) }}
                    >
                      {t('取消', 'Cancel')}
                    </Button>
                  </div>
                </>
              ) : (
                <Button
                  variant="primary"
                  className="aaBridgeLoginPillBtn"
                  disabled={connectionBusy}
                  icon={startingLogin ? <IconLoadingOutlineRegular size={16} className="aaBridgeSpin" /> : <AnywhereGlyph />}
                  onClick={() => {
                    const target = selectedServer?.target ?? 'cloud'
                    ctrl.startLogin(target, target === 'server' ? selectedServer?.url : undefined)
                  }}
                >
                  {startingLogin ? t('正在连接…', 'Connecting…') : t('使用 Agents Anywhere 继续', 'Continue with Agents Anywhere')}
                </Button>
              )}
            </>
          )}

          {inlineError && <p className="aaBridgeError" role="alert">{inlineError}</p>}
          {legalFooter}
        </div>
      </div>
    </div>
  )
}

function UserAvatar({ avatarUrl }: { avatarUrl?: string | undefined }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const src = avatarUrl && failedUrl !== avatarUrl ? avatarUrl : null
  return (
    <span className="aaBridgeAvatar">
      {src ? (
        <img
          className="aaBridgeAvatarImg"
          src={src}
          alt=""
          aria-hidden="true"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(src)}
        />
      ) : (
        <IconUserOutlineRegular size={20} />
      )}
    </span>
  )
}

function OnlineModeSelector({ online, busy, language, onSelect }: {
  online: boolean
  busy: boolean
  language: string
  onSelect: (next: 'online' | 'offline') => void
}) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [open, setOpen] = useState(false)
  const selectorRef = useRef<HTMLButtonElement>(null)
  const current: 'online' | 'offline' = online ? 'online' : 'offline'
  const closeMenu = useCallback(() => setOpen(false), [])

  useEffect(() => {
    if (busy) setOpen(false)
  }, [busy])

  const handleSelect = useCallback((id: string) => {
    selectorRef.current?.focus({ preventScroll: true })
    setOpen(false)
    if ((id === 'online' || id === 'offline') && id !== current) {
      onSelect(id)
    }
  }, [current, onSelect])

  const anchor = (
    <button
      ref={selectorRef}
      type="button"
      className="aaBridgeSelectTrigger"
      disabled={busy}
      aria-busy={busy}
      aria-label={t('远程连接状态', 'Remote connection state')}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => setOpen(prev => !prev)}
    >
      <span>{online ? t('在线', 'Online') : t('离线', 'Offline')}</span>
      {busy
        ? <IconLoadingOutlineRegular size={12} className="aaBridgeSpin" />
        : <IconChevronDownOutlineRegular size={12} className="aaBridgeSelectChevron" />}
    </button>
  )

  return (
    <Menu
      open={open}
      onClose={closeMenu}
      items={[
        { id: 'online', label: t('在线', 'Online') },
        { id: 'offline', label: t('离线', 'Offline') },
      ]}
      selectedId={current}
      onSelect={handleSelect}
      align="end"
      portal
      anchor={anchor}
    />
  )
}

export function ConnectorHeroCard({ ctrl, language }: { ctrl: ConnectorController; language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [confirmLogout, setConfirmLogout] = useState(false)
  const {
    connector, connectionBusy, refreshing, openingDesktop, isActionBusy,
    error, dotState, connectionText, modeText, userText, webAppUrl, sameDefaultServer,
  } = ctrl
  const status = connector.status
  const pending = connector.pendingLogin
  const failure = error || connector.lastError || status?.lastError

  useEffect(() => {
    if (!status?.loggedIn || connector.ownership !== 'managed') {
      setConfirmLogout(false)
    }
  }, [status?.loggedIn, connector.ownership])

  if (connector.ownership === 'delegated') {
    const isDesktop = connector.delegatedKind === 'desktop'
    const isDesktopInstalled = isDesktop && connector.desktop?.status === 'installed'
    const delegatedLabel = isDesktopInstalled
      ? t('桌面端未启动', 'Desktop stopped')
      : isDesktop
        ? t('桌面端接管', 'Desktop managed')
        : connector.delegatedKind === 'external'
          ? t('其他实例接管', 'Other instance')
          : t('外部进程接管', 'External managed')
    const delegatedTone = isDesktopInstalled ? 'warning' : 'info'
    const subtitle = isDesktopInstalled
      ? t(
          '检测到本机已安装 Agents Anywhere 桌面端，已停用插件内置 Connector。请启动桌面端以开启远程连接。',
          'Agents Anywhere Desktop is installed; embedded Connector is disabled. Launch Desktop to enable remote access.',
        )
      : status?.loggedIn
        ? [userText, status.deviceName, modeText].filter(Boolean).join(' · ')
        : isDesktop
          ? t(
              'Agents Anywhere 桌面端正在运行，远程连接已交由桌面端管理。',
              'Agents Anywhere Desktop is running; remote access is managed by Desktop.',
            )
          : connector.delegatedKind === 'external'
            ? t(
                '检测到其他 DSH 实例或外部 Connector 正在运行，已自动复用以避免重复启动。',
                'Another DSH instance or external Connector is already running; reusing it to prevent duplicates.',
              )
            : t('已交由外部 aa-connector 进程接管', 'Handled by external aa-connector process')
    return (
      <>
        <div className="aaBridgeHeroCard">
          <div className="aaBridgeRow">
            <div className="aaBridgeIdentity">
              <UserAvatar avatarUrl={status?.loggedIn ? status.user?.avatar : undefined} />
              <span className="aaBridgeIdentityCopy">
                <span className="aaBridgeName">
                  <span>Agents Anywhere</span>
                  <Tag className="aaBridgeStatusTag" tone={delegatedTone}>{delegatedLabel}</Tag>
                </span>
                <span className="aaBridgeSecondary">{subtitle}</span>
              </span>
            </div>
            <span className="aaBridgeActions">
              <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
              <RefreshIconButton
                label={t('刷新状态', 'Refresh status')}
                spinning={refreshing}
                disabled={refreshing || connectionBusy}
                onClick={() => { void ctrl.runAction('refresh', { action: 'connectorRefresh' }) }}
              />
            </span>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('远程连接', 'Remote connection')}</span>
            <span className="aaBridgeActions">
              {isDesktop && connector.desktop?.canOpen ? (
                <>
                  {status?.loggedIn && (
                    <Button variant="outline" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                      onClick={() => openExternal(webAppUrl)}>
                      {t('打开 Web', 'Open Web')}
                    </Button>
                  )}
                  <Button variant="primary" size="sm" disabled={openingDesktop}
                    onClick={() => { void ctrl.runAction('openDesktop', { action: 'connectorOpenDesktop' }) }}>
                    {isDesktopInstalled
                      ? (openingDesktop ? t('正在启动…', 'Launching…') : t('启动 Agents Anywhere', 'Launch Agents Anywhere'))
                      : (openingDesktop ? t('正在打开…', 'Opening…') : t('打开 Agents Anywhere', 'Open Agents Anywhere'))}
                  </Button>
                </>
              ) : status?.loggedIn && (
                <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                  onClick={() => openExternal(webAppUrl)}>
                  {t('打开 Web', 'Open Web')}
                </Button>
              )}
            </span>
          </div>
        </div>
        {failure && <p className="aaBridgeError" role="alert">{failure}</p>}
      </>
    )
  }

  if (connector.ownership === 'managed' && (pending || (status && !status.loggedIn))) {
    return <ConnectorInlineLoginCard ctrl={ctrl} language={language} />
  }

  if (connector.ownership === 'managed' && status?.loggedIn) {
    const emailPart = status.user?.email && status.user.name ? status.user.email : undefined
    const metaLine = [
      emailPart,
      status.deviceName ? `${status.deviceName} · ${modeText}` : modeText,
      status.serverUrl && !sameDefaultServer ? status.serverUrl : undefined,
    ].filter(Boolean).join(' · ')
    return (
      <>
        <div className="aaBridgeHeroCard">
          <div className="aaBridgeRow">
            <div className="aaBridgeIdentity">
              <UserAvatar avatarUrl={status.user?.avatar} />
              <span className="aaBridgeIdentityCopy">
                <span className="aaBridgeName">{userText}</span>
                <span className="aaBridgeSecondary">{metaLine || t('已登录', 'Signed in')}</span>
              </span>
            </div>
            <span className="aaBridgeActions">
              <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
              <RefreshIconButton
                label={t('刷新状态', 'Refresh status')}
                spinning={refreshing}
                disabled={refreshing || connectionBusy}
                onClick={() => { void ctrl.runAction('refresh', { action: 'connectorRefresh' }) }}
              />
            </span>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('远程连接', 'Remote connection')}</span>
            <span className="aaBridgeActions">
              {status.needsEnrollmentChoice ? (
                <>
                  <Button variant="primary" size="sm" disabled={connectionBusy}
                    onClick={() => { void ctrl.runAction('online:encrypted', { action: 'connectorOnline', mode: 'encrypted' }) }}>
                    {t('加密模式上线（推荐）', 'Encrypted mode')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={connectionBusy}
                    onClick={() => { void ctrl.runAction('online:normal', { action: 'connectorOnline', mode: 'normal' }) }}>
                    {t('普通模式上线', 'Normal mode')}
                  </Button>
                </>
              ) : (
                <>
                  <OnlineModeSelector
                    online={status.online}
                    busy={connectionBusy}
                    language={language}
                    onSelect={(next) => {
                      void ctrl.runAction(next, { action: next === 'online' ? 'connectorOnline' : 'connectorOffline' })
                    }}
                  />
                  <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                    onClick={() => openExternal(webAppUrl)}>
                    {t('打开 Web', 'Open Web')}
                  </Button>
                </>
              )}
            </span>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('退出登录', 'Sign out')}</span>
            <span className="aaBridgeActions">
              <Button variant="outline" size="sm" className={detail.danger} disabled={connectionBusy} aria-haspopup="dialog"
                onClick={() => { ctrl.clearError(); setConfirmLogout(true) }}>
                {t('退出', 'Sign out')}
              </Button>
            </span>
          </div>
        </div>
        {failure && !confirmLogout && <p className="aaBridgeError" role="alert">{failure}</p>}
        <Modal
          open={confirmLogout}
          title={t('退出登录', 'Sign out')}
          closeLabel={t('关闭退出登录确认', 'Close sign-out confirmation')}
          description={t('退出登录后，本机 Agents Anywhere 远程连接将停止。确定要退出登录吗？', 'Remote connection on this device will stop after signing out. Continue?')}
          onClose={() => { if (!connectionBusy) setConfirmLogout(false) }}
          footer={
            <>
              <Button variant="outline" data-modal-autofocus disabled={connectionBusy} onClick={() => setConfirmLogout(false)}>
                {t('取消', 'Cancel')}
              </Button>
              <Button variant="primary" className="aaBridgeDangerFill" disabled={connectionBusy} onClick={() => {
                void ctrl.runAction('logout', { action: 'connectorLogout', unbind: false }, () => setConfirmLogout(false))
              }}>
                {isActionBusy('logout') ? t('正在退出…', 'Signing out…') : t('确认退出', 'Confirm sign out')}
              </Button>
            </>
          }
        >
          {error ? <p className={detail.reason} role="alert">{error}</p> : null}
        </Modal>
      </>
    )
  }

  const fallbackDesc = connector.desktop?.status === 'error'
    ? (connector.desktop.message || t('无法确认 Agents Anywhere 桌面端是否正在运行，请检查进程查询权限后重试。', 'Unable to verify whether Agents Anywhere Desktop is running. Check process permissions and retry.'))
    : connector.ownership === 'disabled'
      ? t('开启后将在插件内运行 Agents Anywhere Connector，供手机和 Web 端远程连接。', 'Enable to run Agents Anywhere Connector for remote access from mobile or Web.')
      : connector.ownership === 'conflict'
        ? t('检测到本机 Connector 锁文件被占用或冲突，请检查运行进程后刷新。', 'Another Connector lock conflict was detected. Check running processes and refresh.')
        : t('正在准备远程接入进程，可刷新状态或手动启动。', 'Preparing the remote Connector runtime.')
  return (
    <>
      <div className="aaBridgeHeroCard">
        <div className="aaBridgeRow">
          <div className="aaBridgeIdentity">
            <span className="aaBridgeAvatar"><IconUserOutlineRegular size={20} /></span>
            <span className="aaBridgeIdentityCopy">
              <span className="aaBridgeName">Agents Anywhere</span>
              <span className="aaBridgeSecondary">{fallbackDesc}</span>
            </span>
          </div>
          <span className="aaBridgeActions">
            <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
            <RefreshIconButton
              label={t('刷新状态', 'Refresh status')}
              spinning={refreshing}
              disabled={refreshing || connectionBusy}
              onClick={() => { void ctrl.runAction('refresh') }}
            />
            {connector.desktop?.status === 'error' ? (
              <Button variant="outline" size="sm" disabled={refreshing}
                onClick={() => { void ctrl.runAction('refresh') }}>
                {refreshing ? t('检查中…', 'Checking…') : t('重新检查', 'Check again')}
              </Button>
            ) : connector.ownership === 'disabled' && !connector.settings.enabled && (
              <Button variant="primary" size="sm" disabled={connectionBusy}
                onClick={() => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled: true }) }}>
                {t('开启远程接入', 'Enable')}
              </Button>
            )}
            {connector.desktop?.status !== 'error' && connector.ownership !== 'conflict' && connector.settings.enabled && (
              <Button variant="primary" size="sm" disabled={connectionBusy}
                onClick={() => { void ctrl.runAction('start', { action: 'connectorStart' }) }}>
                {isActionBusy('start') ? t('启动中…', 'Starting…') : t('启动 Connector', 'Start')}
              </Button>
            )}
          </span>
        </div>
      </div>
      {failure && <p className="aaBridgeError" role="alert">{failure}</p>}
    </>
  )
}

export function ConnectorPairingsCard({ ctrl, language }: { ctrl: ConnectorController; language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const { connector, isActionBusy } = ctrl
  if (connector.pairings.length === 0) return null
  return (
    <div className="aaBridgeHeroCard">
      {connector.pairings.map((pairing: ConnectorPairingSummary, index) => {
        const pairingAction = `pairing:${pairing.pairingId}`
        const pairingBusy = isActionBusy(pairingAction)
        return (
          <div key={pairing.pairingId}>
            {index > 0 && <div className="aaBridgeDivider" />}
            <div className="aaBridgeRow">
              <span className="aaBridgeRowCopy">
                <span>{pairing.clientLabel}{pairing.platform ? ` (${pairing.platform})` : ''}</span>
                {pairing.sasCode && <span className="aaBridgeSecondary">{t('配对码：', 'SAS: ')}<code>{pairing.sasCode}</code></span>}
              </span>
              <span className="aaBridgeActions">
                {pairing.status === 'awaiting_allow' && (
                  <Button variant="primary" size="sm" disabled={pairingBusy}
                    onClick={() => { void ctrl.runAction(pairingAction, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'allow' }) }}>
                    {t('允许配对', 'Allow')}
                  </Button>
                )}
                {pairing.status === 'awaiting_approval' && (
                  <Button variant="primary" size="sm" disabled={pairingBusy}
                    onClick={() => { void ctrl.runAction(pairingAction, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'approve' }) }}>
                    {t('确认配对', 'Approve')}
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={pairingBusy}
                  onClick={() => { void ctrl.runAction(pairingAction, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'reject' }) }}>
                  {t('拒绝', 'Reject')}
                </Button>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function ConnectorSettingsGroup({ ctrl, language }: { ctrl: ConnectorController; language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [detailsOpen, setDetailsOpen] = useState(false)
  const { connector, connectionBusy, checkingUpdate, checkUpdateError, autoUpdateBusy, enabledChecked, autoUpdateChecked } = ctrl
  const status = connector.status
  const update = connector.update
  const versionText = update ? formatConnectorVersion(update.version, update.commit) : ''
  const updateFeedback = update
    ? formatConnectorUpdateFeedback(update, { checking: checkingUpdate, checkError: checkUpdateError, language })
    : undefined
  const runtimeFacts = (
    <>
      {status?.deviceId && <FactRow label={t('设备 ID', 'Device ID')} value={status.deviceId} />}
      {status?.serverUrl && <FactRow label={t('服务地址', 'Server URL')} value={status.serverUrl} />}
      {status && <FactRow label={t('运行进程', 'Process')} value={`PID ${status.pid} · v${status.connectorVersion}`} />}
      <FactRow label={t('数据目录', 'Data directory')} value={status?.dataDir || connector.dataDir} />
    </>
  )

  if (connector.ownership === 'delegated') {
    const summary = status
      ? `v${status.connectorVersion} · PID ${status.pid}`
      : connector.desktop?.status === 'installed'
        ? t('由桌面端管理（未启动）', 'Managed by Desktop (stopped)')
        : connector.delegatedKind === 'desktop'
          ? t('由桌面端管理', 'Managed by Desktop')
          : connector.delegatedKind === 'external'
            ? t('由其他实例管理', 'Managed by another instance')
            : t('由外部进程管理', 'Managed externally')
    return (
      <SettingsGroup title="Connector">
        <ExpandableRow
          label={t('Connector 运行信息', 'Connector runtime')}
          description={t('查看当前进程、设备标识与本地数据目录', 'Inspect active process, device identity, and local data directory')}
          summary={summary}
          open={detailsOpen}
          onToggle={() => setDetailsOpen(current => !current)}
          expandLabel={t('展开 Connector 运行信息', 'Expand Connector runtime info')}
          collapseLabel={t('收起 Connector 运行信息', 'Collapse Connector runtime info')}
        >
          {runtimeFacts}
        </ExpandableRow>
      </SettingsGroup>
    )
  }

  return (
    <SettingsGroup title="Connector">
      {update ? (
        <>
          <ToggleRow
            label={t('自动启动本机 Connector', 'Automatically start Connector')}
            description={t(
              '在插件内运行 Agents Anywhere Connector，使手机或 Web 端可连接 DSH 与本机其他 Agent；检测到已安装桌面端时将自动交由桌面端管理。',
              'Runs Agents Anywhere Connector to expose DSH and other local agents; automatically yields when Agents Anywhere Desktop is installed.',
            )}
            checked={enabledChecked}
            disabled={connectionBusy}
            onChange={enabled => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled }) }}
          />
          <ToggleRow
            label={t('自动更新内置 Connector', 'Auto-update bundled Connector')}
            description={t(
              '在兼容当前插件协议的前提下，自动拉取 Agents Anywhere 最新 Connector 修复，无需升级整个插件。',
              'Automatically fetches compatible Connector updates from Agents Anywhere without upgrading the whole plugin.',
            )}
            checked={autoUpdateChecked}
            disabled={autoUpdateBusy}
            onChange={enabled => { void ctrl.runAction('autoUpdate', { action: 'connectorAutoUpdate', enabled }) }}
          />
          <ExpandableRow
            label={t('内置 Connector 版本', 'Bundled Connector version')}
            badge={update.source === 'cached' ? t('热更新', 'Hot-updated') : t('内置', 'Bundled')}
            description={updateFeedback?.detail ? (
              <span className="aaBridgeUpdateDesc">
                <span>{versionText}</span>
                <span
                  className={`aaBridgeUpdateDetail aaBridgeUpdateDetail_${updateFeedback.detailTone ?? 'warning'}`}
                  role={updateFeedback.detailTone === 'error' ? 'alert' : 'status'}
                >
                  · {updateFeedback.detail}
                </span>
              </span>
            ) : versionText}
            actions={(
              <>
                {updateFeedback && (
                  <span
                    className="aaBridgeStatusInline"
                    role={updateFeedback.dotState === 'error' ? 'alert' : 'status'}
                    title={updateFeedback.title}
                  >
                    <StateDot state={updateFeedback.dotState} />
                    {updateFeedback.label}
                  </span>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  icon={checkingUpdate
                    ? <IconLoadingOutlineRegular size={13} className="aaBridgeSpin" />
                    : <IconRefreshOutlineRegular size={13} />}
                  disabled={checkingUpdate}
                  onClick={() => { void ctrl.runAction('checkUpdate', { action: 'connectorCheckUpdate' }) }}
                >
                  {t('检查更新', 'Check for updates')}
                </Button>
              </>
            )}
            open={detailsOpen}
            onToggle={() => setDetailsOpen(current => !current)}
            expandLabel={t('展开 Connector 运行信息', 'Expand Connector runtime info')}
            collapseLabel={t('收起 Connector 运行信息', 'Collapse Connector runtime info')}
          >
            {update.source === 'cached' && (
              <FactRow
                label={t('插件内置版本', 'Bundled baseline')}
                value={formatConnectorVersion(update.bundledVersion, update.bundledCommit)}
              />
            )}
            {runtimeFacts}
          </ExpandableRow>
        </>
      ) : (
        <ExpandableRow
          label={t('自动启动本机 Connector', 'Automatically start Connector')}
          description={t(
            '在插件内运行 Agents Anywhere Connector，使手机或 Web 端可连接 DSH 与本机其他 Agent；检测到已安装桌面端时将自动交由桌面端管理。',
            'Runs Agents Anywhere Connector to expose DSH and other local agents; automatically yields when Agents Anywhere Desktop is installed.',
          )}
          actions={(
            <Switch
              label={t('自动启动本机 Connector', 'Automatically start Connector')}
              checked={enabledChecked}
              disabled={connectionBusy}
              onChange={enabled => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled }) }}
            />
          )}
          open={detailsOpen}
          onToggle={() => setDetailsOpen(current => !current)}
          expandLabel={t('展开 Connector 详细信息', 'Expand Connector details')}
          collapseLabel={t('收起 Connector 详细信息', 'Collapse Connector details')}
        >
          {runtimeFacts}
        </ExpandableRow>
      )}
    </SettingsGroup>
  )
}

export function ConnectorResourcesGroup({ language }: { language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  return (
    <SettingsGroup title={t('关于', 'About')}>
      <ControlRow label={t('相关链接', 'Resources')}>
        {HOME_LINKS.map(({ zh: zhLabel, en: enLabel, url, icon }) => (
          <Button
            key={url}
            variant="outline"
            size="sm"
            icon={icon === 'download' ? <IconDownloadOutlineRegular size={13} /> : <IconLinkOutlineRegular size={13} />}
            onClick={() => openExternal(url)}
          >
            {t(zhLabel, enLabel)}
          </Button>
        ))}
      </ControlRow>
    </SettingsGroup>
  )
}
