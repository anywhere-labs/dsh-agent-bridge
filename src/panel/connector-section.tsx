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
import { usePanelI18n } from './i18n-context.js'
import { callManagement, managementErrorText } from './management-client.js'
import { detail } from './official-styles.js'
import type {
  ConnectorManagementState, ConnectorPairingSummary, ManagementState,
} from '../management-contract.js'

const LOGIN_POLL_INTERVAL_MS = 2_500
const CONNECTOR_POLL_INTERVAL_MS = 4_000
const AGENTS_ANYWHERE_URL = 'https://www.agents-anywhere.com'

const HOME_LINKS = [
  { key: 'connector.linkDownload' as const, url: AGENTS_ANYWHERE_URL, icon: 'download' as const },
  { key: 'connector.linkCommunity' as const, url: 'https://github.com/anywhere-labs/Agents-Anywhere#%E4%BA%A4%E6%B5%81%E4%B8%8E%E5%8F%8D%E9%A6%88', icon: 'link' as const },
  { key: 'connector.linkAapProtocol' as const, url: 'https://github.com/anywhere-labs/anywhere-agent-protocol', icon: 'link' as const },
  { key: 'connector.linkGithub' as const, url: 'https://github.com/anywhere-labs/Agents-Anywhere', icon: 'link' as const },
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
  onApplyState: (next: ManagementState, mode: ConnectorStateMode) => void,
): ConnectorController | undefined {
  const { t } = usePanelI18n()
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
        const msg = managementErrorText(cause, t)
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
      : status?.online || (connector.ownership === 'delegated' && connector.delegatedKind === 'desktop' && !status && !isDesktopInstalled)
        ? 'done'
        : 'warning'

  const connectionText = !status
    ? (connector.ownership === 'starting'
      ? t('connector.status.starting')
      : connector.ownership === 'conflict'
        ? t('connector.status.conflict')
        : isDesktopInstalled
          ? t('connector.status.desktopStopped')
          : connector.ownership === 'delegated' && connector.delegatedKind === 'desktop'
            ? t('connector.status.managedDesktop')
            : connector.ownership === 'delegated' && connector.delegatedKind === 'external'
              ? t('connector.status.managedOtherInstance')
              : connector.ownership === 'delegated'
                ? t('connector.status.managedExternal')
                : t('connector.status.stopped'))
    : pending
      ? t('connector.status.waitingSignIn')
      : status.needsEnrollmentChoice
        ? t('connector.status.chooseEnrollment')
        : status.connection === 'online'
          ? t('connector.status.online')
          : status.connection === 'connecting'
            ? t('connector.status.connecting')
            : status.connection === 'error'
              ? t('connector.status.error')
              : t('connector.status.offline')

  const modeText = status?.mode === 'encrypted'
    ? t('connector.mode.encrypted')
    : status?.mode === 'normal'
      ? t('connector.mode.normal')
      : t('connector.mode.notEnrolled')

  const userText = !status?.loggedIn
    ? t('connector.user.notSignedIn')
    : status.user
      ? (status.user.name || status.user.email || status.user.id)
      : t('connector.user.device')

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

function ConnectorInlineLoginCard({ ctrl }: {
  ctrl: ConnectorController
}) {
  const { t } = usePanelI18n()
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
      {t('connector.legalPrefix')}
      <ExternalLink href={termsUrl}>{t('connector.termsOfService')}</ExternalLink>
      {t('connector.legalAnd')}
      <ExternalLink href={privacyUrl}>{t('connector.privacyPolicy')}</ExternalLink>
      {t('connector.legalSuffix')}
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
      setValidationError(t('connector.invalidCustomServerUrl'))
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
          ? t('connector.waitingAuthTitle')
          : <>{t('connector.signInTitlePrefix')}{agentsLink}</>}
      </div>
      {showingChoice ? (
        <div className="aaBridgeSignedOutDescription">
          {t('connector.signInDesc')}
        </div>
      ) : pending && (
        <div className="aaBridgeSignedOutDescription">
          {t('connector.waitingAuthDesc')}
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
                {t('connector.signInCloud')}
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
                    <span>{t('connector.or')}</span>
                    <span />
                  </div>
                  <div>
                    <label className="aaBridgeLoginFieldLabel" htmlFor="aa-bridge-selfhosted-url">
                      {t('connector.selfHostedLabel')}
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
                      placeholder={t('connector.selfHostedPlaceholder')}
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
                    {t('connector.connectServer')}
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
                  {t('connector.selfHostedLabel')}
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
                  {t('connector.useDifferentServer')}
                </Button>
              </div>

              {pending ? (
                <>
                  <div className="aaBridgeLoginCodeBox">
                    <span className="aaBridgeLoginCodeValue">{pending.userCode}</span>
                    <CopyActionButton text={pending.userCode} label={t('logs.copy')} copiedLabel={t('common.copied')} />
                  </div>
                  <div className="aaBridgeLoginWaitingActions">
                    {ctrl.verifyUrl && (
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<IconGlobeOutlineRegular size={14} />}
                        onClick={() => openExternal(ctrl.verifyUrl!)}
                      >
                        {t('connector.pending.openBrowser')}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={connectionBusy}
                      onClick={() => { void ctrl.runAction('poll', { action: 'connectorLoginPoll' }) }}
                    >
                      {isActionBusy('poll') ? t('common.checking') : t('connector.pending.checkNow')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={connectionBusy}
                      onClick={() => { void ctrl.runAction('cancelLogin', { action: 'connectorLoginCancel' }) }}
                    >
                      {t('common.cancel')}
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
                  {startingLogin ? t('connector.status.connecting') : t('connector.continueWithAgents')}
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

function OnlineModeSelector({ online, busy, onSelect }: {
  online: boolean
  busy: boolean
  onSelect: (next: 'online' | 'offline') => void
}) {
  const { t } = usePanelI18n()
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
      aria-label={t('connector.remoteStateLabel')}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => setOpen(prev => !prev)}
    >
      <span>{online ? t('connector.modeOnline') : t('connector.modeOffline')}</span>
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
        { id: 'online', label: t('connector.modeOnline') },
        { id: 'offline', label: t('connector.modeOffline') },
      ]}
      selectedId={current}
      onSelect={handleSelect}
      align="end"
      portal
      anchor={anchor}
    />
  )
}

export function ConnectorHeroCard({ ctrl }: { ctrl: ConnectorController }) {
  const { t } = usePanelI18n()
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
      ? t('connector.delegated.desktopStopped')
      : isDesktop
        ? t('connector.delegated.desktop')
        : connector.delegatedKind === 'external'
          ? t('connector.delegated.otherInstance')
          : t('connector.delegated.external')
    const subtitle = status?.loggedIn
      ? [userText, status.deviceName, modeText].filter(Boolean).join(' · ')
      : isDesktopInstalled
        ? t('connector.delegated.desktopStoppedDesc')
        : isDesktop
          ? t('connector.delegated.desktopDesc')
          : connector.delegatedKind === 'external'
            ? t('connector.delegated.otherInstanceDesc')
            : t('connector.delegated.externalDesc')
    return (
      <>
        <div className="aaBridgeHeroCard">
          <div className="aaBridgeRow">
            <div className="aaBridgeIdentity">
              <UserAvatar avatarUrl={status?.loggedIn ? status.user?.avatar : undefined} />
              <span className="aaBridgeIdentityCopy">
                <span className="aaBridgeName">
                  <span>Agents Anywhere</span>
                  <Tag className="aaBridgeStatusTag" tone={isDesktopInstalled ? 'warning' : 'info'}>{delegatedLabel}</Tag>
                </span>
                <span className="aaBridgeSecondary">{subtitle}</span>
              </span>
            </div>
            <span className="aaBridgeActions">
              <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
              <RefreshIconButton
                label={t('common.refreshStatus')}
                spinning={refreshing}
                disabled={refreshing || connectionBusy}
                onClick={() => { void ctrl.runAction('refresh', { action: 'connectorRefresh' }) }}
              />
            </span>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('connector.remoteConnection')}</span>
            <span className="aaBridgeActions">
              {isDesktop && connector.desktop?.canOpen ? (
                <>
                  {status?.loggedIn && (
                    <Button variant="outline" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                      onClick={() => openExternal(webAppUrl)}>
                      {t('connector.openWeb')}
                    </Button>
                  )}
                  <Button variant="primary" size="sm" disabled={openingDesktop}
                    onClick={() => { void ctrl.runAction('openDesktop', { action: 'connectorOpenDesktop' }) }}>
                    {isDesktopInstalled
                      ? (openingDesktop ? t('connector.launching') : t('connector.launchDesktop'))
                      : (openingDesktop ? t('connector.opening') : t('connector.openDesktop'))}
                  </Button>
                </>
              ) : status?.loggedIn && (
                <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                  onClick={() => openExternal(webAppUrl)}>
                  {t('connector.openWeb')}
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
    return <ConnectorInlineLoginCard ctrl={ctrl} />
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
                <span className="aaBridgeSecondary">{metaLine || t('connector.user.signedIn')}</span>
              </span>
            </div>
            <span className="aaBridgeActions">
              <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
              <RefreshIconButton
                label={t('common.refreshStatus')}
                spinning={refreshing}
                disabled={refreshing || connectionBusy}
                onClick={() => { void ctrl.runAction('refresh', { action: 'connectorRefresh' }) }}
              />
            </span>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('connector.remoteConnection')}</span>
            <span className="aaBridgeActions">
              {status.needsEnrollmentChoice ? (
                <>
                  <Button variant="primary" size="sm" disabled={connectionBusy}
                    onClick={() => { void ctrl.runAction('online:encrypted', { action: 'connectorOnline', mode: 'encrypted' }) }}>
                    {t('connector.enrollEncrypted')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={connectionBusy}
                    onClick={() => { void ctrl.runAction('online:normal', { action: 'connectorOnline', mode: 'normal' }) }}>
                    {t('connector.enrollNormal')}
                  </Button>
                </>
              ) : (
                <>
                  <OnlineModeSelector
                    online={status.online}
                    busy={connectionBusy}
                    onSelect={(next) => {
                      void ctrl.runAction(next, { action: next === 'online' ? 'connectorOnline' : 'connectorOffline' })
                    }}
                  />
                  <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                    onClick={() => openExternal(webAppUrl)}>
                    {t('connector.openWeb')}
                  </Button>
                </>
              )}
            </span>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('connector.signOut')}</span>
            <span className="aaBridgeActions">
              <Button variant="outline" size="sm" className={detail.danger} disabled={connectionBusy} aria-haspopup="dialog"
                onClick={() => { ctrl.clearError(); setConfirmLogout(true) }}>
                {t('connector.signOutBtn')}
              </Button>
            </span>
          </div>
        </div>
        {failure && !confirmLogout && <p className="aaBridgeError" role="alert">{failure}</p>}
        <Modal
          open={confirmLogout}
          title={t('connector.signOut')}
          closeLabel={t('connector.signOutCloseLabel')}
          description={t('connector.signOutConfirmDesc')}
          onClose={() => { if (!connectionBusy) setConfirmLogout(false) }}
          footer={
            <>
              <Button variant="outline" data-modal-autofocus disabled={connectionBusy} onClick={() => setConfirmLogout(false)}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" className="aaBridgeDangerFill" disabled={connectionBusy} onClick={() => {
                void ctrl.runAction('logout', { action: 'connectorLogout', unbind: false }, () => setConfirmLogout(false))
              }}>
                {isActionBusy('logout') ? t('connector.signingOut') : t('connector.signOutConfirmBtn')}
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
    ? (connector.desktop.message || t('connector.desktopVerifyError'))
    : connector.ownership === 'disabled'
      ? t('connector.disabledDesc')
      : connector.ownership === 'conflict'
        ? t('connector.conflictDesc')
        : t('connector.preparingDesc')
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
              label={t('common.refreshStatus')}
              spinning={refreshing}
              disabled={refreshing || connectionBusy}
              onClick={() => { void ctrl.runAction('refresh') }}
            />
            {connector.desktop?.status === 'error' ? (
              <Button variant="outline" size="sm" disabled={refreshing}
                onClick={() => { void ctrl.runAction('refresh') }}>
                {refreshing ? t('common.checking') : t('common.checkAgain')}
              </Button>
            ) : connector.ownership === 'disabled' && !connector.settings.enabled && (
              <Button variant="primary" size="sm" disabled={connectionBusy}
                onClick={() => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled: true }) }}>
                {t('connector.enableRemote')}
              </Button>
            )}
            {connector.desktop?.status !== 'error' && connector.ownership !== 'conflict' && connector.settings.enabled && (
              <Button variant="primary" size="sm" disabled={connectionBusy}
                onClick={() => { void ctrl.runAction('start', { action: 'connectorStart' }) }}>
                {isActionBusy('start') ? t('connector.startingAction') : t('connector.startConnector')}
              </Button>
            )}
          </span>
        </div>
      </div>
      {failure && <p className="aaBridgeError" role="alert">{failure}</p>}
    </>
  )
}

export function ConnectorPairingsCard({ ctrl }: { ctrl: ConnectorController }) {
  const { t } = usePanelI18n()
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
                {pairing.sasCode && <span className="aaBridgeSecondary">{t('connector.pairingSasPrefix')}<code>{pairing.sasCode}</code></span>}
              </span>
              <span className="aaBridgeActions">
                {pairing.status === 'awaiting_allow' && (
                  <Button variant="primary" size="sm" disabled={pairingBusy}
                    onClick={() => { void ctrl.runAction(pairingAction, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'allow' }) }}>
                    {t('connector.pairingAllow')}
                  </Button>
                )}
                {pairing.status === 'awaiting_approval' && (
                  <Button variant="primary" size="sm" disabled={pairingBusy}
                    onClick={() => { void ctrl.runAction(pairingAction, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'approve' }) }}>
                    {t('connector.pairingApprove')}
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={pairingBusy}
                  onClick={() => { void ctrl.runAction(pairingAction, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'reject' }) }}>
                  {t('connector.pairingReject')}
                </Button>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function ConnectorSettingsGroup({ ctrl }: { ctrl: ConnectorController }) {
  const { t, language } = usePanelI18n()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const { connector, connectionBusy, checkingUpdate, checkUpdateError, autoUpdateBusy, enabledChecked, autoUpdateChecked } = ctrl
  const status = connector.status
  const update = connector.update
  const versionText = update ? formatConnectorVersion(update.version, update.commit) : ''
  const updateFeedback = update
    ? formatConnectorUpdateFeedback(update, { checking: checkingUpdate, checkError: checkUpdateError, language, t })
    : undefined
  const runtimeFacts = (
    <>
      {status?.deviceId && <FactRow label={t('connector.deviceId')} value={status.deviceId} />}
      {status?.serverUrl && <FactRow label={t('connector.serverUrl')} value={status.serverUrl} />}
      {status && <FactRow label={t('connector.process')} value={`PID ${status.pid} · v${status.connectorVersion}`} />}
      <FactRow label={t('connector.dataDir')} value={status?.dataDir || connector.dataDir} />
    </>
  )

  if (connector.ownership === 'delegated') {
    const summary = status
      ? `v${status.connectorVersion} · PID ${status.pid}`
      : connector.delegatedKind === 'desktop' && connector.desktop?.status === 'installed'
        ? t('connector.runtime.desktopStopped')
        : connector.delegatedKind === 'desktop'
          ? t('connector.runtime.desktopRunning')
          : connector.delegatedKind === 'external'
            ? t('connector.runtime.otherInstance')
            : t('connector.runtime.externalProcess')
    return (
      <SettingsGroup title="Connector">
        <ExpandableRow
          label={t('connector.runtimeTitle')}
          description={t('connector.runtimeDesc')}
          summary={summary}
          open={detailsOpen}
          onToggle={() => setDetailsOpen(current => !current)}
          expandLabel={t('connector.runtimeExpand')}
          collapseLabel={t('connector.runtimeCollapse')}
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
            label={t('connector.autoStartLabel')}
            description={t('connector.autoStartDesc')}
            checked={enabledChecked}
            disabled={connectionBusy}
            onChange={enabled => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled }) }}
          />
          <ToggleRow
            label={t('connector.autoUpdateLabel')}
            description={t('connector.autoUpdateDesc')}
            checked={autoUpdateChecked}
            disabled={autoUpdateBusy}
            onChange={enabled => { void ctrl.runAction('autoUpdate', { action: 'connectorAutoUpdate', enabled }) }}
          />
          <ExpandableRow
            label={t('connector.versionLabel')}
            badge={update.source === 'cached' ? t('connector.tagHotUpdated') : t('connector.tagBundled')}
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
                  {t('connector.checkUpdates')}
                </Button>
              </>
            )}
            open={detailsOpen}
            onToggle={() => setDetailsOpen(current => !current)}
            expandLabel={t('connector.runtimeExpand')}
            collapseLabel={t('connector.runtimeCollapse')}
          >
            {update.source === 'cached' && (
              <FactRow
                label={t('connector.bundledBaseline')}
                value={formatConnectorVersion(update.bundledVersion, update.bundledCommit)}
              />
            )}
            {runtimeFacts}
          </ExpandableRow>
        </>
      ) : (
        <ExpandableRow
          label={t('connector.autoStartLabel')}
          description={t('connector.autoStartDesc')}
          actions={(
            <Switch
              label={t('connector.autoStartLabel')}
              checked={enabledChecked}
              disabled={connectionBusy}
              onChange={enabled => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled }) }}
            />
          )}
          open={detailsOpen}
          onToggle={() => setDetailsOpen(current => !current)}
          expandLabel={t('connector.detailsExpand')}
          collapseLabel={t('connector.detailsCollapse')}
        >
          {runtimeFacts}
        </ExpandableRow>
      )}
    </SettingsGroup>
  )
}

export function ConnectorSimpleUpdates({ ctrl }: { ctrl: ConnectorController }) {
  const { t, language } = usePanelI18n()
  const { connector, checkingUpdate, checkUpdateError, autoUpdateBusy, autoUpdateChecked } = ctrl
  const update = connector.update
  if (connector.ownership === 'delegated' || !update) return null
  const versionText = formatConnectorVersion(update.version, update.commit)
  const updateFeedback = formatConnectorUpdateFeedback(update, {
    checking: checkingUpdate,
    checkError: checkUpdateError,
    language,
    t,
  })
  return (
    <>
      <ToggleRow
        label={t('connector.autoUpdateLabel')}
        description={t('connector.autoUpdateDesc')}
        checked={autoUpdateChecked}
        disabled={autoUpdateBusy}
        onChange={enabled => { void ctrl.runAction('autoUpdate', { action: 'connectorAutoUpdate', enabled }) }}
      />
      <ControlRow
        label={t('simple.connectorVersionLabel')}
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
      >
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
          {t('connector.checkUpdates')}
        </Button>
      </ControlRow>
    </>
  )
}

export function ConnectorResourcesGroup() {
  const { t } = usePanelI18n()
  return (
    <SettingsGroup title={t('connector.aboutTitle')}>
      <ControlRow label={t('connector.resources')}>
        {HOME_LINKS.map(({ key, url, icon }) => (
          <Button
            key={url}
            variant="outline"
            size="sm"
            icon={icon === 'download' ? <IconDownloadOutlineRegular size={13} /> : <IconLinkOutlineRegular size={13} />}
            onClick={() => openExternal(url)}
          >
            {t(key)}
          </Button>
        ))}
      </ControlRow>
    </SettingsGroup>
  )
}
