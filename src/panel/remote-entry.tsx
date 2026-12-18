/**
 * Sidebar footer remote-connection entry (`sidebar.footer.action`) + v2-faithful Modal
 * + global E2EE pairing approval popup for Agents Anywhere v3.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  Button, IconCloseOutlineRegular, Input, Modal, StateDot, Tooltip, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ConnectionState, ConnectorLiveSummary, ConnectorManagementState, ConnectorPairingSummary, ManagementState,
} from '../management-contract.js'
import { watchConnections } from './connections.js'
import {
  ConnectorSettingsGroup, normalizeCustomServerUrl, useConnectorController,
  type ConnectorController, type ConnectorStateMode,
} from './connector-section.js'
import { resolveConnectorDisplayVersion } from './connector-update-view.js'
import { createPanelTranslator, type PanelTranslate } from './i18n.js'
import { PanelI18nProvider, usePanelI18n } from './i18n-context.js'
import { LogsSection, LogSourceTabs, type LogViewMode } from './logs-section.js'
import { callManagement, managementErrorText, readManagementWhenReady } from './management-client.js'
import { MobileLoginSection } from './mobile-login.js'

export const OPEN_REMOTE_MODAL_EVENT = 'dsh-agent-bridge:open-remote-modal'

type ModalTab = 'connection' | 'settings' | 'logs'
const MODAL_TABS: readonly ModalTab[] = ['connection', 'settings', 'logs']

const HOME_LINKS = [
  { key: 'remoteModal.linkDownloadDesktop' as const, url: 'https://www.agents-anywhere.com', icon: 'download' as const },
  { key: 'remoteModal.linkCommunity' as const, url: 'https://github.com/anywhere-labs/Agents-Anywhere#%E4%BA%A4%E6%B5%81%E4%B8%8E%E5%8F%8D%E9%A6%88', icon: 'community' as const },
  { key: 'remoteModal.linkStarGithub' as const, url: 'https://github.com/anywhere-labs/Agents-Anywhere', icon: 'star' as const },
] as const

function SmartphoneSidebarIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
      <path d="M12 18h.01" />
    </svg>
  )
}

function GlobeIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </svg>
  )
}

function CloudIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </svg>
  )
}

function ServerIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="20" height="8" x="2" y="2" rx="2" ry="2" />
      <rect width="20" height="8" x="2" y="14" rx="2" ry="2" />
      <line x1="6" x2="6.01" y1="6" y2="6" />
      <line x1="6" x2="6.01" y1="18" y2="18" />
    </svg>
  )
}

function DownloadIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" x2="12" y1="15" y2="3" />
    </svg>
  )
}

function MessageCircleIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
    </svg>
  )
}

function StarIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  )
}

function UserAvatarIcon({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  )
}

function ShieldLockGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  )
}

function activeModalDialog(panel: HTMLElement): HTMLElement {
  const doc = panel.ownerDocument
  const view = doc.defaultView
  if (!view) return panel
  const dialogs = Array.from(doc.querySelectorAll<HTMLElement>('[role="dialog"]'))
  for (let i = dialogs.length - 1; i >= 0; i -= 1) {
    const dialog = dialogs[i]!
    if (dialog === panel) return dialog
    if (dialog.getAttribute('aria-modal') === 'false' || dialog.closest('[hidden], [inert]')) continue
    const visibility = view.getComputedStyle(dialog).visibility
    if (visibility === 'hidden' || visibility === 'collapse') continue
    let visible = true
    for (let el: HTMLElement | null = dialog; el; el = el.parentElement) {
      if (view.getComputedStyle(el).display === 'none') {
        visible = false
        break
      }
    }
    if (visible) return dialog
  }
  return panel
}

function toConnectorLiveSummary(connector: ConnectorManagementState): ConnectorLiveSummary {
  const connectorVersion = connector.status?.connectorVersion?.trim()
    || (connector.ownership !== 'delegated' ? connector.update?.version?.trim() : '')
    || undefined
  return {
    ownership: connector.ownership,
    ...(connector.delegatedKind ? { delegatedKind: connector.delegatedKind } : {}),
    ...(connector.desktop ? { desktopStatus: connector.desktop.status } : {}),
    ...(connectorVersion ? { connectorVersion } : {}),
    loggedIn: Boolean(connector.status?.loggedIn),
    online: Boolean(connector.status?.online),
    ...(connector.status?.connection ? { connection: connector.status.connection } : {}),
    ...(connector.status?.mode !== undefined ? { mode: connector.status.mode } : {}),
    ...(connector.status ? { needsEnrollmentChoice: connector.status.needsEnrollmentChoice } : {}),
    ...(connector.status?.user?.name || connector.status?.user?.email
      ? { userName: connector.status.user.name || connector.status.user.email }
      : {}),
    ...(connector.status?.deviceName !== undefined ? { deviceName: connector.status.deviceName } : {}),
    pairings: connector.pairings,
  }
}

function liveIndicatorState(summary: ConnectorLiveSummary | undefined): StateDotState | null {
  if (!summary) return null
  if (summary.pairings.length > 0) return 'warning'
  if (summary.ownership === 'error' || summary.ownership === 'conflict') return 'warning'
  if (summary.online && summary.connection === 'online') return 'done'
  if (summary.ownership === 'starting' || summary.connection === 'connecting') return 'ongoing'
  if (summary.loggedIn && summary.needsEnrollmentChoice) return 'warning'
  return null
}

function InlinePairingBlock({ ctrl }: { ctrl: ConnectorController }) {
  const { t } = usePanelI18n()
  const pairings = ctrl.connector.pairings
  if (pairings.length === 0) return null
  return (
    <div className="aaBridgeV2PairingBox" role="region" aria-label={t('remoteModal.pairingModalTitle')}>
      {pairings.map(pairing => {
        const busy = ctrl.isActionBusy(`pairing:${pairing.pairingId}`)
        return (
          <div key={pairing.pairingId} className="aaBridgeV2PairingRow">
            <div className="aaBridgeV2PairingCopy">
              <strong>{pairing.clientLabel}{pairing.platform ? ` (${pairing.platform})` : ''}</strong>
              {pairing.sasCode && (
                <span className="aaBridgePairingSas">
                  {t('connector.pairingSasPrefix')}<code>{pairing.sasCode}</code>
                </span>
              )}
            </div>
            <div className="aaBridgeActions">
              {pairing.status === 'awaiting_allow' && (
                <Button variant="primary" size="sm" disabled={busy}
                  onClick={() => { void ctrl.runAction(`pairing:${pairing.pairingId}`, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'allow' }) }}>
                  {t('connector.pairingAllow')}
                </Button>
              )}
              {pairing.status === 'awaiting_approval' && (
                <Button variant="primary" size="sm" disabled={busy}
                  onClick={() => { void ctrl.runAction(`pairing:${pairing.pairingId}`, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'approve' }) }}>
                  {t('connector.pairingApprove')}
                </Button>
              )}
              <Button variant="outline" size="sm" disabled={busy}
                onClick={() => { void ctrl.runAction(`pairing:${pairing.pairingId}`, { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'reject' }) }}>
                {t('connector.pairingReject')}
              </Button>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function V2ConnectionTab({ ctrl }: { ctrl: ConnectorController }) {
  const { t } = usePanelI18n()
  const { connector } = ctrl
  const status = connector.status
  const loggedIn = Boolean(status?.loggedIn)
  const delegated = connector.ownership === 'delegated'
  const canOpenDesktop = Boolean(connector.desktop?.canOpen)

  const [failedAvatar, setFailedAvatar] = useState<string | null>(null)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [showServer, setShowServer] = useState(false)
  const [customServerError, setCustomServerError] = useState('')
  const serverFormId = useId()

  // Signed-in v2 AccountPanel layout (works for both managed & delegated logged-in Connectors).
  if (loggedIn) {
    const user = status?.user
    const displayName = user?.name?.trim() || user?.email?.trim() || status?.deviceName?.trim() || 'Agents Anywhere'
    const secondary = user?.email && user.email !== displayName
      ? user.email
      : [status?.deviceName, ctrl.modeText].filter(Boolean).join(' · ')
    const serverDisplay = status?.serverUrl || connector.settings.serverUrl || connector.defaultServerUrl
    const avatarUrl = user?.avatar && user.avatar !== failedAvatar ? user.avatar : null

    const runningLabel = status?.online || status?.connection === 'online'
      ? (delegated ? t('remoteModal.runningDelegated') : t('remoteModal.running'))
      : ctrl.connectionText
    const runningDot: StateDotState = status?.online || status?.connection === 'online'
      ? 'done'
      : status?.connection === 'connecting' || connector.ownership === 'starting'
        ? 'ongoing'
        : 'warning'

    const loggingOut = ctrl.isActionBusy('logout')
    const enrolling = ctrl.isActionBusy('online:encrypted') || ctrl.isActionBusy('online:normal')

    return (
      <section className="aaBridgeV2Panel" aria-busy={ctrl.connectionBusy}>
        <div className="aaBridgeV2Profile" aria-label={t('connector.accountTitle')}>
          <span className="aaBridgeV2Avatar">
            {avatarUrl ? (
              <img src={avatarUrl} alt={displayName} onError={() => setFailedAvatar(avatarUrl)} />
            ) : (
              <UserAvatarIcon size={28} />
            )}
          </span>
          <div className="aaBridgeV2Identity">
            <p className="aaBridgeV2Name">{displayName}</p>
            {secondary && <p className="aaBridgeV2Secondary">{secondary}</p>}
            {serverDisplay && <p className="aaBridgeV2Server">{serverDisplay}</p>}
          </div>
        </div>

        <div className="aaBridgeV2ConnectorRow" role="status" aria-live="polite">
          <span>Connector</span>
          <span className="aaBridgeV2Indicator">
            <StateDot state={runningDot} />
            <span>{runningLabel}</span>
          </span>
        </div>

        <InlinePairingBlock ctrl={ctrl} />

        {connector.ownership === 'managed' && status?.needsEnrollmentChoice && (
          <div className="aaBridgeV2Actions">
            <Button
              variant="primary"
              className="aaBridgeV2FullButton"
              disabled={ctrl.connectionBusy}
              onClick={() => { void ctrl.runAction('online:encrypted', { action: 'connectorOnline', mode: 'encrypted' }) }}
            >
              {enrolling ? t('common.loading') : t('connector.enrollEncrypted')}
            </Button>
            <Button
              variant="outline"
              className="aaBridgeV2FullButton"
              disabled={ctrl.connectionBusy}
              onClick={() => { void ctrl.runAction('online:normal', { action: 'connectorOnline', mode: 'normal' }) }}
            >
              {t('connector.enrollNormal')}
            </Button>
          </div>
        )}

        <div className="aaBridgeV2Actions">
          <Button
            variant="primary"
            className="aaBridgeV2FullButton"
            icon={<GlobeIcon size={16} />}
            disabled={ctrl.connectionBusy}
            onClick={() => window.open(ctrl.webAppUrl, '_blank', 'noopener,noreferrer')}
          >
            {t('connector.openWeb')}
          </Button>

          <MobileLoginSection
            layout="button"
            disabled={ctrl.connectionBusy}
            canUpgradeAuth={connector.ownership === 'managed'}
            onUpgradeAuth={() => {
              const target = ctrl.sameDefaultServer ? 'cloud' : 'server'
              ctrl.startLogin(target, target === 'server' ? (status?.serverUrl || connector.settings.serverUrl) : undefined)
            }}
          />

          {connector.ownership === 'managed' ? (
            <Button
              variant="ghost"
              className="aaBridgeV2FullButton"
              disabled={ctrl.connectionBusy}
              aria-haspopup="dialog"
              onClick={() => {
                ctrl.clearError()
                setConfirmLogout(true)
              }}
            >
              {loggingOut ? t('connector.signingOut') : t('connector.signOut')}
            </Button>
          ) : canOpenDesktop ? (
            <Button
              variant="ghost"
              className="aaBridgeV2FullButton"
              disabled={ctrl.openingDesktop}
              onClick={() => { void ctrl.runAction('openDesktop', { action: 'connectorOpenDesktop' }) }}
            >
              {ctrl.openingDesktop ? t('connector.opening') : t('connector.openDesktop')}
            </Button>
          ) : null}
        </div>

        {ctrl.error && <p className="aaBridgeV2Error" role="alert">{ctrl.error}</p>}

        <Modal
          open={confirmLogout}
          title={t('connector.signOut')}
          closeLabel={t('connector.signOutCloseLabel')}
          description={t('connector.signOutConfirmDesc')}
          onClose={() => { if (!loggingOut) setConfirmLogout(false) }}
          footer={
            <>
              <Button variant="outline" disabled={loggingOut} onClick={() => setConfirmLogout(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={loggingOut}
                onClick={() => {
                  void ctrl.runAction('logout', { action: 'connectorLogout' }, () => { setConfirmLogout(false) })
                }}
              >
                {loggingOut ? t('connector.signingOut') : t('connector.signOutConfirmBtn')}
              </Button>
            </>
          }
        >
          {ctrl.error && <p className="aaBridgeV2Error" role="alert">{ctrl.error}</p>}
        </Modal>
      </section>
    )
  }

  // Delegated to desktop app, not running / not signed in yet.
  if (delegated) {
    const desktopStopped = connector.desktop?.status === 'installed'
    const desc = desktopStopped
      ? t('connector.delegated.desktopStoppedDesc')
      : connector.delegatedKind === 'desktop'
        ? t('connector.delegated.desktopDesc')
        : t('connector.delegated.otherInstanceDesc')
    return (
      <section className="aaBridgeV2Section">
        <p className="aaBridgeV2Placeholder" role="status">{desc}</p>
        {canOpenDesktop && (
          <Button
            variant="primary"
            className="aaBridgeV2FullButton"
            disabled={ctrl.openingDesktop}
            onClick={() => { void ctrl.runAction('openDesktop', { action: 'connectorOpenDesktop' }) }}
          >
            {ctrl.openingDesktop
              ? t('connector.launching')
              : desktopStopped
                ? t('connector.launchDesktop')
                : t('connector.openDesktop')}
          </Button>
        )}
        {ctrl.error && <p className="aaBridgeV2Error" role="alert">{ctrl.error}</p>}
      </section>
    )
  }

  // Disabled / stopped / conflict / error before sign-in.
  if (connector.ownership === 'disabled' || connector.ownership === 'conflict' || connector.ownership === 'error') {
    const isDisabled = connector.ownership === 'disabled'
    const message = isDisabled
      ? t('connector.disabledDesc')
      : connector.ownership === 'conflict'
        ? t('connector.conflictDesc')
        : (connector.lastError || t('connector.preparingDesc'))
    return (
      <section className="aaBridgeV2Section">
        <p className="aaBridgeV2Placeholder" role={isDisabled ? 'status' : 'alert'}>{message}</p>
        {isDisabled ? (
          <Button
            variant="primary"
            className="aaBridgeV2FullButton"
            disabled={ctrl.connectionBusy}
            onClick={() => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled: true }) }}
          >
            {t('connector.enableRemote')}
          </Button>
        ) : (
          <Button
            variant="outline"
            className="aaBridgeV2FullButton"
            disabled={ctrl.connectionBusy}
            onClick={() => { void ctrl.runAction('start', { action: 'connectorStart' }) }}
          >
            {t('common.checkAgain')}
          </Button>
        )}
        {ctrl.error && <p className="aaBridgeV2Error" role="alert">{ctrl.error}</p>}
      </section>
    )
  }

  // Managed logged-out v2 OnboardingSection layout.
  const pending = connector.pendingLogin
  const startingCloud = ctrl.isActionBusy('login:cloud')
  const startingServer = ctrl.isActionBusy('login:server')
  const connecting = Boolean(pending) || connector.ownership === 'starting'
  const unavailable = ctrl.connectionBusy || connector.ownership === 'starting'

  const submitCustomServer = () => {
    setCustomServerError('')
    try {
      const normalized = normalizeCustomServerUrl(ctrl.serverUrl)
      ctrl.setServerUrl(normalized)
      ctrl.startLogin('server', normalized)
    } catch {
      setCustomServerError(t('connector.invalidCustomServerUrl'))
    }
  }

  return (
    <section className="aaBridgeV2Section" aria-busy={ctrl.connectionBusy}>
      <p className="aaBridgeV2LoginDesc">{t('remoteModal.loginDesc')}</p>

      <Button
        variant="primary"
        className="aaBridgeV2FullButton"
        icon={startingCloud ? <StateDot state="ongoing" /> : <CloudIcon size={16} />}
        disabled={unavailable}
        onClick={() => {
          setCustomServerError('')
          ctrl.startLogin('cloud')
        }}
      >
        {startingCloud ? t('connector.status.connecting') : t('connector.signInCloud')}
      </Button>

      {showServer ? (
        <form
          id={serverFormId}
          className="aaBridgeV2Form"
          onSubmit={event => {
            event.preventDefault()
            if (ctrl.serverUrl.trim() && !unavailable) submitCustomServer()
          }}
        >
          <p className="aaBridgeV2Separator" aria-hidden="true">OR</p>
          <div className="aaBridgeV2Fields">
            <label className="aaBridgeV2FieldLabel" htmlFor={`${serverFormId}-url`}>
              {t('connector.selfHostedLabel')}
            </label>
            <Input
              id={`${serverFormId}-url`}
              className="aaBridgeV2Input"
              icon={<ServerIcon size={16} />}
              type="text"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              required
              disabled={unavailable}
              value={ctrl.serverUrl}
              onChange={event => {
                ctrl.setServerUrl(event.target.value)
                setCustomServerError('')
                ctrl.clearError()
              }}
              placeholder={t('connector.selfHostedPlaceholder')}
              aria-invalid={Boolean(customServerError)}
            />
            <Button
              variant="primary"
              className="aaBridgeV2FullButton"
              type="submit"
              icon={startingServer ? <StateDot state="ongoing" /> : undefined}
              disabled={unavailable || !ctrl.serverUrl.trim()}
            >
              {startingServer ? t('connector.status.connecting') : t('connector.connectServer')}
            </Button>
          </div>
        </form>
      ) : (
        <Button
          variant="ghost"
          className="aaBridgeV2FullButton aaBridgeV2SecondaryBtn"
          disabled={ctrl.connectionBusy}
          aria-expanded={showServer}
          aria-controls={serverFormId}
          onClick={() => {
            setShowServer(true)
            setCustomServerError('')
            ctrl.clearError()
          }}
        >
          {t('connector.selfHostedLabel')}
        </Button>
      )}

      {pending && (
        <div className="aaBridgeV2PendingBlock">
          <p className="aaBridgeV2StatusLine" role="status">
            <StateDot state="ongoing" />
            <span>
              {t('connector.pending.descPrefix')}
              <code className="aaBridgeV2Code">{pending.userCode}</code>
            </span>
          </p>
          {ctrl.verifyUrl && (
            <p className="aaBridgeV2Hint">
              <a className="aaBridgeV2Link" href={ctrl.verifyUrl} target="_blank" rel="noreferrer">
                {t('remoteModal.openBrowserFallback')}
              </a>
            </p>
          )}
          <Button
            variant="ghost"
            className="aaBridgeV2FullButton aaBridgeV2SecondaryBtn"
            disabled={ctrl.connectionBusy}
            onClick={() => { void ctrl.runAction('cancelLogin', { action: 'connectorLoginCancel' }) }}
          >
            {t('remoteModal.cancelConnect')}
          </Button>
        </div>
      )}

      {!pending && connecting && (
        <p className="aaBridgeV2StatusLine" role="status">
          <StateDot state="ongoing" />
          <span>{t('connector.status.starting')}</span>
        </p>
      )}

      {(customServerError || ctrl.error) && (
        <p className="aaBridgeV2Error" role="alert">{customServerError || ctrl.error}</p>
      )}
    </section>
  )
}

function RemoteModalBody({
  open,
  tab,
  onTabChange,
  onConnectorSync,
  onResolvedPairings,
}: {
  open: boolean
  tab: ModalTab
  onTabChange: (next: ModalTab) => void
  onConnectorSync?: (connector: ConnectorManagementState) => void
  onResolvedPairings?: () => void
}) {
  const { t } = usePanelI18n()
  const tabId = useId()
  const [state, setState] = useState<ManagementState | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [logView, setLogView] = useState<LogViewMode>('all')
  const stateRef = useRef<ManagementState | undefined>(undefined)
  stateRef.current = state

  const loadState = useCallback(async (signal?: AbortSignal) => {
    setLoading(prev => prev || !stateRef.current)
    setError(null)
    try {
      const next = signal ? await readManagementWhenReady(signal) : await callManagement()
      if (!signal?.aborted) {
        setState(next)
        if (next.connector) onConnectorSync?.(next.connector)
      }
    } catch (cause) {
      if (!signal?.aborted) setError(cause)
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [onConnectorSync])

  useEffect(() => {
    if (!open) return
    const abort = new AbortController()
    void loadState(abort.signal)
    return () => { abort.abort() }
  }, [open, loadState])

  const handleApplyConnectorState = useCallback((next: ManagementState, mode: ConnectorStateMode) => {
    setState(prev => {
      if (mode === 'poll' && prev) {
        return {
          ...prev,
          ...(next.connector ? { connector: next.connector } : {}),
        }
      }
      return next
    })
    if (next.connector) onConnectorSync?.(next.connector)
    setError(null)
    if (mode === 'action') onResolvedPairings?.()
  }, [onConnectorSync, onResolvedPairings])

  const connectorCtrl = useConnectorController(state?.connector, handleApplyConnectorState)

  const tabLabel = (value: ModalTab): string => (
    value === 'connection'
      ? t('remoteModal.tabConnection')
      : value === 'settings'
        ? t('remoteModal.tabSettings')
        : t('remoteModal.tabLogs')
  )

  return (
    <div className="aaBridgeV2Body">
      <div className="aaBridgeV2Tabs" role="tablist" aria-label={t('remoteModal.tabsLabel')}>
        {MODAL_TABS.map(value => (
          <Button
            key={value}
            variant={tab === value ? 'outline' : 'ghost'}
            role="tab"
            id={`${tabId}-${value}`}
            aria-selected={tab === value}
            aria-controls={`${tabId}-panel`}
            tabIndex={tab === value ? 0 : -1}
            onClick={() => onTabChange(value)}
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const index = event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? MODAL_TABS.length - 1
                  : (MODAL_TABS.indexOf(value) + (event.key === 'ArrowRight' ? 1 : -1) + MODAL_TABS.length) % MODAL_TABS.length
              const next = MODAL_TABS[index]!
              onTabChange(next)
              document.getElementById(`${tabId}-${next}`)?.focus()
            }}
          >
            {tabLabel(value)}
          </Button>
        ))}
      </div>

      <div id={`${tabId}-panel`} role="tabpanel" aria-labelledby={`${tabId}-${tab}`}>
        {tab === 'logs' ? (
          <div className="aaBridgeRemoteModalLogs">
            <div className="aaBridgeRemoteModalLogBar">
              <LogSourceTabs view={logView} onChange={setLogView} />
            </div>
            <LogsSection active={open && tab === 'logs'} view={logView} onViewChange={setLogView} />
          </div>
        ) : !state ? (
          error ? (
            <div className="aaBridgeV2Section">
              <p className="aaBridgeV2Error" role="alert">{managementErrorText(error, t)}</p>
              <Button variant="primary" className="aaBridgeV2FullButton" disabled={loading} onClick={() => { void loadState() }}>
                {t('common.retry')}
              </Button>
            </div>
          ) : (
            <p className="aaBridgeV2Placeholder" role="status">{t('common.loading')}</p>
          )
        ) : tab === 'settings' ? (
          connectorCtrl ? (
            <ConnectorSettingsGroup ctrl={connectorCtrl} />
          ) : (
            <p className="aaBridgeV2Placeholder">{t('connector.preparingDesc')}</p>
          )
        ) : (
          connectorCtrl ? (
            <V2ConnectionTab ctrl={connectorCtrl} />
          ) : (
            <p className="aaBridgeV2Placeholder">{t('connector.preparingDesc')}</p>
          )
        )}

        {tab === 'connection' && (
          <nav className="aaBridgeV2HomeLinks" aria-label={t('remoteModal.linksLabel')}>
            {HOME_LINKS.map(link => (
              <Button
                key={link.url}
                variant="outline"
                icon={
                  link.icon === 'download'
                    ? <DownloadIcon size={16} />
                    : link.icon === 'community'
                      ? <MessageCircleIcon size={16} />
                      : <StarIcon size={16} />
                }
                onClick={() => window.open(link.url, '_blank', 'noopener,noreferrer')}
              >
                {t(link.key)}
              </Button>
            ))}
          </nav>
        )}
      </div>
    </div>
  )
}

function GlobalPairingModal({
  pairings,
  onClose,
  onResolved,
}: {
  pairings: readonly ConnectorPairingSummary[]
  onClose: () => void
  onResolved: () => void
}) {
  const { t } = usePanelI18n()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState('')

  const resolve = async (pairingId: string, decision: 'allow' | 'approve' | 'reject') => {
    if (busyId) return
    setBusyId(pairingId)
    setError('')
    try {
      await callManagement({ action: 'connectorResolvePairing', pairingId, decision })
      onResolved()
    } catch (cause) {
      setError(managementErrorText(cause, t))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Modal
      open={pairings.length > 0}
      onClose={() => { if (!busyId) onClose() }}
      title={t('remoteModal.pairingModalTitle')}
      closeLabel={t('remoteModal.pairingModalClose')}
      description={t('remoteModal.pairingModalDesc')}
      className="aaBridgePairingDialog"
      footer={
        <Button variant="outline" size="sm" disabled={Boolean(busyId)} onClick={onClose}>
          {t('remoteModal.pairingDismiss')}
        </Button>
      }
    >
      <div className="aaBridgePairingDialogBody">
        {pairings.map(pairing => {
          const busy = busyId === pairing.pairingId
          return (
            <div key={pairing.pairingId} className="aaBridgePairingItem">
              <div className="aaBridgePairingItemHead">
                <span className="aaBridgePairingShield"><ShieldLockGlyph size={18} /></span>
                <span className="aaBridgeRowCopy">
                  <strong>{pairing.clientLabel}{pairing.platform ? ` (${pairing.platform})` : ''}</strong>
                  {pairing.sasCode && (
                    <span className="aaBridgePairingSas">
                      {t('connector.pairingSasPrefix')}<code>{pairing.sasCode}</code>
                    </span>
                  )}
                </span>
              </div>
              <div className="aaBridgeActions">
                {pairing.status === 'awaiting_allow' && (
                  <Button variant="primary" size="sm" disabled={busy}
                    onClick={() => { void resolve(pairing.pairingId, 'allow') }}>
                    {t('connector.pairingAllow')}
                  </Button>
                )}
                {pairing.status === 'awaiting_approval' && (
                  <Button variant="primary" size="sm" disabled={busy}
                    onClick={() => { void resolve(pairing.pairingId, 'approve') }}>
                    {t('connector.pairingApprove')}
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={busy}
                  onClick={() => { void resolve(pairing.pairingId, 'reject') }}>
                  {t('connector.pairingReject')}
                </Button>
              </div>
            </div>
          )
        })}
        {error && <p className="aaBridgeError" role="alert">{error}</p>}
      </div>
    </Modal>
  )
}

export function RemoteControlEntry({
  wide,
  language,
}: {
  wide: boolean
  language: string
}) {
  const t: PanelTranslate = createPanelTranslator(language)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<ModalTab>('connection')
  const [liveConnector, setLiveConnector] = useState<ConnectorLiveSummary | undefined>(undefined)
  const [dismissedPairingIds, setDismissedPairingIds] = useState<ReadonlySet<string>>(() => new Set())
  const triggerRef = useRef<HTMLElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)

  const syncLiveFromManagement = useCallback((connector: ConnectorManagementState) => {
    setLiveConnector(toConnectorLiveSummary(connector))
  }, [])

  const refreshLiveOnce = useCallback(() => {
    void callManagement().then(next => {
      if (next.connector) {
        setLiveConnector(toConnectorLiveSummary(next.connector))
      }
    }).catch(() => undefined)
  }, [])

  // Maintain a single lightweight NDJSON stream for live online status & instant global E2EE pairing popups.
  useEffect(() => {
    return watchConnections(
      (state: ConnectionState) => {
        if (state.connector) {
          setLiveConnector(state.connector)
          const activeIds = new Set(state.connector.pairings.map(item => item.pairingId))
          setDismissedPairingIds(prev => {
            if (prev.size === 0) return prev
            let changed = false
            const next = new Set<string>()
            for (const id of prev) {
              if (activeIds.has(id)) next.add(id)
              else changed = true
            }
            return changed ? next : prev
          })
        }
      },
      () => {},
    )
  }, [])

  // Allow Plugins card ("打开面板") and v2->v3 upgrade prompt to open this exact remote modal.
  useEffect(() => {
    const onOpenRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ tab?: ModalTab }>).detail
      setTab(detail?.tab === 'settings' || detail?.tab === 'logs' ? detail.tab : 'connection')
      setOpen(true)
    }
    window.addEventListener(OPEN_REMOTE_MODAL_EVENT, onOpenRequest)
    return () => { window.removeEventListener(OPEN_REMOTE_MODAL_EVENT, onOpenRequest) }
  }, [])

  const closeModal = useCallback(() => {
    const dialog = contentRef.current?.closest<HTMLElement>('[role="dialog"]')
    if (dialog && activeModalDialog(dialog) !== dialog) return
    setOpen(false)
    if (triggerRef.current?.isConnected) triggerRef.current.focus()
  }, [])

  const openModal = (event?: { currentTarget: HTMLElement }) => {
    triggerRef.current = event?.currentTarget ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setTab('connection')
    setOpen(true)
  }

  const pendingPairings = liveConnector?.pairings ?? []
  const unacknowledgedPairings = open
    ? []
    : pendingPairings.filter(item =>
      (item.status === 'awaiting_allow' || item.status === 'awaiting_approval')
      && !dismissedPairingIds.has(item.pairingId),
    )

  const indicator = liveIndicatorState(liveConnector)
  const connectorVersionLabel = resolveConnectorDisplayVersion(liveConnector)

  return (
    <PanelI18nProvider t={t} language={t('language')}>
      <Tooltip label={t('title')} disabled={wide || open} delayMs={500}>
        <span className={`aaBridgeSidebarTrigger${wide ? '' : ' aaBridgeSidebarTriggerRail'}`}>
          <Button
            variant="ghost"
            className="aaBridgeSidebarButton"
            icon={
              <span className="aaBridgeSidebarIconWrap">
                <SmartphoneSidebarIcon size={16} />
                {indicator && <span className="aaBridgeSidebarDot"><StateDot state={indicator} /></span>}
              </span>
            }
            aria-label={t('title')}
            aria-haspopup="dialog"
            aria-expanded={open}
            data-agent-bridge-remote-trigger=""
            onClick={openModal}
          >
            {wide ? (
              <span className="aaBridgeSidebarLabel">
                <span>{t('title')}</span>
                {pendingPairings.length > 0 && (
                  <span className="aaBridgeSidebarBadge" title={t('remoteModal.pairingPendingCount', { count: pendingPairings.length })}>
                    {pendingPairings.length}
                  </span>
                )}
              </span>
            ) : null}
          </Button>
        </span>
      </Tooltip>

      <Modal
        open={open}
        onClose={closeModal}
        title="Agents Anywhere"
        headless
        className={`aaBridgeV2Dialog aaBridgeV2WordmarkDialog${tab === 'logs' ? ' aaBridgeV2LogsDialog' : ' aaBridgeV2AccountDialog'}`}
      >
        <div ref={contentRef} className="aaBridgeV2DialogContent">
          <div className="aaBridgeV2DialogHeader">
            <div className="aaBridgeV2DialogTitleGroup">
              <h2>Agents Anywhere</h2>
              {connectorVersionLabel && (
                <span
                  className="aaBridgeV2VersionBadge"
                  title={t('remoteModal.connectorVersionTitle', { version: connectorVersionLabel })}
                  data-connector-version={connectorVersionLabel}
                >
                  {connectorVersionLabel}
                </span>
              )}
            </div>
            <button
              type="button"
              className="aaBridgeV2DialogClose"
              aria-label={t('remoteModal.closeLabel')}
              onClick={closeModal}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
          <div className="aaBridgeV2DialogBody">
            <RemoteModalBody
              open={open}
              tab={tab}
              onTabChange={setTab}
              onConnectorSync={syncLiveFromManagement}
              onResolvedPairings={refreshLiveOnce}
            />
          </div>
        </div>
      </Modal>

      <GlobalPairingModal
        pairings={unacknowledgedPairings}
        onClose={() => {
          setDismissedPairingIds(prev => {
            const next = new Set(prev)
            for (const item of unacknowledgedPairings) next.add(item.pairingId)
            return next
          })
        }}
        onResolved={refreshLiveOnce}
      />
    </PanelI18nProvider>
  )
}
