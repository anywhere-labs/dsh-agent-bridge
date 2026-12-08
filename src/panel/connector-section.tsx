/**
 * Agents Anywhere Connector UI built on official `@deepseek-ai/dsh-client-ui-primitives`
 * (`Button`, `Input`, `Modal`, `DisclosureRow`, `StateDot`, `Tag`) and compiled official styles.
 */
import { useEffect, useId, useRef, useState } from 'react'
import {
  Button, DisclosureRow, IconChevronDownOutlineRegular, IconDownloadOutlineRegular,
  IconGlobeOutlineRegular, IconLinkOutlineRegular, IconRightUpOutlineRegular,
  IconUserOutlineRegular, Input, Modal, StateDot, Tag, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { ControlRow, CopyActionButton, ExternalLink, RefreshIconButton, ToggleRow } from './controls.js'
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

function validServerUrl(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

export interface ConnectorController {
  readonly connector: ConnectorManagementState
  readonly busy: boolean
  readonly busyAction: string | null
  readonly error: string
  readonly dotState: StateDotState
  readonly connectionText: string
  readonly modeText: string
  readonly userText: string
  readonly webAppUrl: string
  readonly sameDefaultServer: boolean
  readonly serverUrl: string
  readonly setServerUrl: (value: string) => void
  readonly showServer: boolean
  readonly setShowServer: (value: boolean) => void
  readonly serverInvalid: boolean
  readonly verifyUrl: string | null
  readonly loginTarget: 'cloud' | 'server'
  readonly clearError: () => void
  runAction: (label: string, body?: object, onSuccess?: (next: ManagementState) => void) => Promise<void>
  startLogin: (target: 'cloud' | 'server') => void
}

export function useConnectorController(
  connector: ConnectorManagementState | undefined,
  language: string,
  disabled: boolean,
  onState: (next: ManagementState) => void,
): ConnectorController | undefined {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [serverUrl, setServerUrl] = useState(connector?.settings.serverUrl ?? '')
  const [showServer, setShowServer] = useState(Boolean(connector?.settings.serverUrl))
  const [loginTarget, setLoginTarget] = useState<'cloud' | 'server'>('cloud')
  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const mounted = useRef(true)
  const inFlight = useRef(false)
  const lastSyncedServerUrl = useRef<string | undefined>(connector?.settings.serverUrl)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const saved = connector?.settings.serverUrl
    if (saved === lastSyncedServerUrl.current) return
    lastSyncedServerUrl.current = saved
    if (saved) {
      setServerUrl(saved)
      setShowServer(true)
    }
  }, [connector?.settings.serverUrl])

  useEffect(() => {
    if (!connector?.pendingLogin) setLoginUrl(null)
  }, [connector?.pendingLogin])

  useEffect(() => {
    const pending = connector?.pendingLogin
    if (!connector || connector.ownership !== 'managed' || !pending) return
    let cancelled = false
    const poll = async () => {
      if (cancelled || inFlight.current || Date.now() >= Date.parse(pending.expiresAt)) return
      try {
        const next = await callManagement({ action: 'connectorLoginPoll' })
        if (!cancelled && mounted.current) onState(next)
      } catch { /* Silent poll; manual refresh/check reports errors. */ }
    }
    const timer = setInterval(() => { void poll() }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [connector, onState])

  useEffect(() => {
    if (!connector) return
    let cancelled = false
    const syncState = async () => {
      if (cancelled || inFlight.current || disabled || Boolean(connector.pendingLogin)) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      try {
        const next = await callManagement()
        if (!cancelled && mounted.current) onState(next)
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
  }, [Boolean(connector), Boolean(connector?.pendingLogin), disabled, onState])

  if (!connector) return undefined

  async function runAction(label: string, body?: object, onSuccess?: (next: ManagementState) => void) {
    if (inFlight.current || disabled) return
    inFlight.current = true
    setBusyAction(label)
    setError('')
    try {
      const next = await callManagement(body)
      if (!mounted.current) return
      onState(next)
      onSuccess?.(next)
    } catch (cause) {
      if (mounted.current) setError(managementErrorText(cause, language))
    } finally {
      inFlight.current = false
      if (mounted.current) setBusyAction(null)
    }
  }

  function startLogin(target: 'cloud' | 'server') {
    setLoginTarget(target)
    setLoginUrl(null)
    const targetUrl = target === 'cloud' ? '' : serverUrl.trim()
    void runAction(`login:${target}`, { action: 'connectorLoginStart', serverUrl: targetUrl }, (next) => {
      if (target === 'cloud') {
        setServerUrl('')
        setShowServer(false)
      }
      const pending = next.connector?.pendingLogin
      const url = pending?.verificationUriComplete || pending?.verificationUri
      if (url) {
        setLoginUrl(url)
        openExternal(url)
      }
    })
  }

  const busy = disabled || busyAction !== null
  const status = connector.status
  const pending = connector.pendingLogin
  const verifyUrl = pending ? (pending.verificationUriComplete || pending.verificationUri) : loginUrl

  const dotState: StateDotState = connector.ownership === 'error' || connector.ownership === 'conflict' || status?.connection === 'error'
    ? 'error'
    : connector.ownership === 'starting' || Boolean(pending) || status?.connection === 'connecting' || busyAction !== null
      ? 'ongoing'
      : status?.online || (connector.ownership === 'delegated' && connector.delegatedKind === 'desktop' && !status)
        ? 'done'
        : 'warning'

  const connectionText = !status
    ? (connector.ownership === 'starting'
      ? t('正在启动…', 'Starting…')
      : connector.ownership === 'conflict'
        ? t('进程冲突', 'Conflict')
        : connector.ownership === 'delegated' && connector.delegatedKind === 'desktop'
          ? t('由桌面端管理', 'Managed by Desktop')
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
  const serverInvalid = showServer && serverUrl.trim() !== '' && !validServerUrl(serverUrl)
  const sameDefaultServer = Boolean(
    status?.serverUrl && status.serverUrl.trim().replace(/\/+$/u, '') === connector.defaultServerUrl.trim().replace(/\/+$/u, ''),
  )

  return {
    connector,
    busy,
    busyAction,
    error,
    dotState,
    connectionText,
    modeText,
    userText,
    webAppUrl,
    sameDefaultServer,
    serverUrl,
    setServerUrl: (value: string) => { setServerUrl(value); setError('') },
    showServer,
    setShowServer: (value: boolean) => { setShowServer(value); setError('') },
    serverInvalid,
    verifyUrl,
    loginTarget,
    clearError: () => setError(''),
    runAction,
    startLogin,
  }
}

export function ConnectorHeroCard({ ctrl, language }: { ctrl: ConnectorController; language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const formId = useId()
  const { connector, busy, busyAction, error, dotState, connectionText, modeText, userText, webAppUrl, sameDefaultServer } = ctrl
  const status = connector.status
  const pending = connector.pendingLogin
  const failure = error || connector.lastError || status?.lastError

  if (connector.ownership === 'delegated') {
    const delegatedLabel = connector.delegatedKind === 'desktop'
      ? t('桌面端接管', 'Desktop managed')
      : t('外部进程接管', 'External managed')
    const subtitle = status?.loggedIn
      ? [userText, status.deviceName, modeText].filter(Boolean).join(' · ')
      : (connector.delegatedKind === 'desktop'
        ? t('Agents Anywhere 桌面端正在运行，远程连接已自动交由桌面端管理。', 'Agents Anywhere Desktop is running; remote access is managed by Desktop.')
        : t('已交由外部 aa-connector 进程接管', 'Handled by external aa-connector process'))
    return (
      <>
        <div className="aaBridgeHeroCard">
          <div className="aaBridgeRow">
            <div className="aaBridgeIdentity">
              <span className="aaBridgeAvatar"><IconUserOutlineRegular size={20} /></span>
              <span className="aaBridgeIdentityCopy">
                <span className="aaBridgeName">
                  <span>Agents Anywhere</span>
                  <Tag className="aaBridgeStatusTag" tone="info">{delegatedLabel}</Tag>
                </span>
                <span className="aaBridgeSecondary">{subtitle}</span>
              </span>
            </div>
            {status?.loggedIn && (
              <ExternalLink className="aaBridgeAccountInfo" href={webAppUrl}>
                {t('打开 Web', 'Open Web')}<IconRightUpOutlineRegular size={12} />
              </ExternalLink>
            )}
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('远程连接', 'Remote connection')}</span>
            <span className="aaBridgeActions">
              <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
              <RefreshIconButton
                label={t('刷新状态', 'Refresh status')}
                spinning={busyAction === 'refresh'}
                disabled={busy}
                onClick={() => { void ctrl.runAction('refresh') }}
              />
              {connector.delegatedKind === 'desktop' && connector.desktop?.canOpen ? (
                <Button variant="primary" size="sm" disabled={busy}
                  onClick={() => { void ctrl.runAction('openDesktop', { action: 'connectorOpenDesktop' }) }}>
                  {busyAction === 'openDesktop' ? t('正在打开…', 'Opening…') : t('打开 Agents Anywhere', 'Open Agents Anywhere')}
                </Button>
              ) : status?.loggedIn && (
                <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />} disabled={busy}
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

  if (connector.ownership === 'managed' && pending) {
    return (
      <>
        <div className="aaBridgeCard aaBridgeSignedOut">
          <div className="aaBridgeSignedOutTitle">{t('请在浏览器中完成登录', 'Finish signing in in your browser')}</div>
          <div className="aaBridgeSignedOutDescription">
            {t('完成授权后将自动返回。授权码：', 'Status updates automatically after authorization. Code: ')}
            <code className="aaBridgeCodeChip">{pending.userCode}</code>
          </div>
          <div className="aaBridgeActions">
            {ctrl.verifyUrl && (
              <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                onClick={() => openExternal(ctrl.verifyUrl!)}>
                {t('在浏览器中打开', 'Open in browser')}
              </Button>
            )}
            <CopyActionButton text={pending.userCode} label={t('复制授权码', 'Copy code')} copiedLabel={t('已复制', 'Copied')} />
            <Button variant="outline" size="sm" disabled={busy}
              onClick={() => { void ctrl.runAction('poll', { action: 'connectorLoginPoll' }) }}>
              {busyAction === 'poll' ? t('检查中…', 'Checking…') : t('立即检查', 'Check status')}
            </Button>
            <Button variant="outline" size="sm" disabled={busy}
              onClick={() => { void ctrl.runAction('cancelLogin', { action: 'connectorLoginCancel' }) }}>
              {t('取消', 'Cancel')}
            </Button>
          </div>
        </div>
        {failure && <p className="aaBridgeError" role="alert">{failure}</p>}
      </>
    )
  }

  if (connector.ownership === 'managed' && status && !status.loggedIn) {
    const agentsLink = <ExternalLink className="aaBridgeInlineLink" href={AGENTS_ANYWHERE_URL}>Agents Anywhere</ExternalLink>
    return (
      <>
        <div className="aaBridgeCard aaBridgeSignedOut">
          <div className="aaBridgeSignedOutTitle">
            {zh ? <>登录 {agentsLink}</> : <>Sign in to {agentsLink}</>}
          </div>
          <div className="aaBridgeSignedOutDescription">
            {t('在手机或 Web 端访问这台电脑上的 DSH 与其他 Agent、会话和工作空间。', 'Access DSH and your local agents, sessions, and workspaces from any device.')}
          </div>
          <div className="aaBridgeActions">
            <Button variant="primary" size="sm" disabled={busy} onClick={() => ctrl.startLogin('cloud')}>
              {busyAction === 'login:cloud' ? t('正在连接…', 'Connecting…') : t('登录 Agents Anywhere Cloud', 'Sign in to Cloud')}
            </Button>
            {!ctrl.showServer && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => ctrl.setShowServer(true)}>
                {t('连接自建服务器', 'Self-hosted server')}
              </Button>
            )}
          </div>
          {ctrl.showServer && (
            <form
              id={formId}
              className="aaBridgeServerForm"
              onSubmit={(event) => {
                event.preventDefault()
                if (validServerUrl(ctrl.serverUrl) && !busy) ctrl.startLogin('server')
              }}
            >
              <Input
                id={`${formId}-url`}
                className="aaBridgeServerInput"
                icon={<IconGlobeOutlineRegular size={16} />}
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
                disabled={busy}
                value={ctrl.serverUrl}
                onChange={(event) => ctrl.setServerUrl(event.target.value)}
                placeholder={t('例如 http://127.0.0.1:8080', 'e.g. https://your-server.com')}
                aria-invalid={ctrl.serverInvalid || Boolean(error && ctrl.loginTarget === 'server')}
              />
              <Button variant="primary" size="sm" type="submit" disabled={busy || !validServerUrl(ctrl.serverUrl)}>
                {busyAction === 'login:server' ? t('正在连接…', 'Connecting…') : t('连接服务器', 'Connect')}
              </Button>
            </form>
          )}
          {ctrl.serverInvalid && (
            <p className={detail.reason}>{t('请输入有效的 http:// 或 https:// 地址', 'Enter a valid http:// or https:// URL')}</p>
          )}
        </div>
        {failure && <p className="aaBridgeError" role="alert">{failure}</p>}
      </>
    )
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
              <span className="aaBridgeAvatar"><IconUserOutlineRegular size={20} /></span>
              <span className="aaBridgeIdentityCopy">
                <span className="aaBridgeName">{userText}</span>
                <span className="aaBridgeSecondary">{metaLine || t('已登录', 'Signed in')}</span>
              </span>
            </div>
            <ExternalLink className="aaBridgeAccountInfo" href={webAppUrl}>
              {t('打开 Web', 'Open Web')}<IconRightUpOutlineRegular size={12} />
            </ExternalLink>
          </div>
          <div className="aaBridgeDivider" />
          <div className="aaBridgeRow">
            <span>{t('远程连接', 'Remote connection')}</span>
            <span className="aaBridgeActions">
              <span className="aaBridgeStatusInline"><StateDot state={dotState} /><span>{connectionText}</span></span>
              <RefreshIconButton
                label={t('刷新状态', 'Refresh status')}
                spinning={busyAction === 'refresh'}
                disabled={busy}
                onClick={() => { void ctrl.runAction('refresh') }}
              />
              {status.needsEnrollmentChoice ? (
                <>
                  <Button variant="primary" size="sm" disabled={busy}
                    onClick={() => { void ctrl.runAction('online:encrypted', { action: 'connectorOnline', mode: 'encrypted' }) }}>
                    {t('加密模式上线（推荐）', 'Encrypted mode')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={busy}
                    onClick={() => { void ctrl.runAction('online:normal', { action: 'connectorOnline', mode: 'normal' }) }}>
                    {t('普通模式上线', 'Normal mode')}
                  </Button>
                </>
              ) : (
                <>
                  {!status.online ? (
                    <Button variant="primary" size="sm" disabled={busy}
                      onClick={() => { void ctrl.runAction('online', { action: 'connectorOnline' }) }}>
                      {t('上线', 'Go online')}
                    </Button>
                  ) : (
                    <Button variant="outline" size="sm" disabled={busy}
                      onClick={() => { void ctrl.runAction('offline', { action: 'connectorOffline' }) }}>
                      {t('离线', 'Go offline')}
                    </Button>
                  )}
                  <Button variant="primary" size="sm" icon={<IconGlobeOutlineRegular size={14} />}
                    onClick={() => openExternal(webAppUrl)}>
                    {t('打开 Web', 'Open Web')}
                  </Button>
                </>
              )}
            </span>
          </div>
        </div>
        {failure && <p className="aaBridgeError" role="alert">{failure}</p>}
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
              spinning={busyAction === 'refresh'}
              disabled={busy}
              onClick={() => { void ctrl.runAction('refresh') }}
            />
            {connector.desktop?.status === 'error' ? (
              <Button variant="outline" size="sm" disabled={busy}
                onClick={() => { void ctrl.runAction('refresh') }}>
                {busyAction === 'refresh' ? t('检查中…', 'Checking…') : t('重新检查', 'Check again')}
              </Button>
            ) : connector.ownership === 'disabled' && !connector.settings.enabled && (
              <Button variant="primary" size="sm" disabled={busy}
                onClick={() => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled: true }) }}>
                {t('开启远程接入', 'Enable')}
              </Button>
            )}
            {connector.desktop?.status !== 'error' && connector.ownership !== 'conflict' && connector.settings.enabled && (
              <Button variant="primary" size="sm" disabled={busy}
                onClick={() => { void ctrl.runAction('start', { action: 'connectorStart' }) }}>
                {busyAction === 'start' ? t('启动中…', 'Starting…') : t('启动 Connector', 'Start')}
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
  const { connector, busy } = ctrl
  if (connector.pairings.length === 0) return null
  return (
    <div className="aaBridgeHeroCard">
      {connector.pairings.map((pairing: ConnectorPairingSummary, index) => (
        <div key={pairing.pairingId}>
          {index > 0 && <div className="aaBridgeDivider" />}
          <div className="aaBridgeRow">
            <span className="aaBridgeRowCopy">
              <span>{pairing.clientLabel}{pairing.platform ? ` (${pairing.platform})` : ''}</span>
              {pairing.sasCode && <span className="aaBridgeSecondary">{t('配对码：', 'SAS: ')}<code>{pairing.sasCode}</code></span>}
            </span>
            <span className="aaBridgeActions">
              {pairing.status === 'awaiting_allow' && (
                <Button variant="primary" size="sm" disabled={busy}
                  onClick={() => { void ctrl.runAction('pairing', { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'allow' }) }}>
                  {t('允许配对', 'Allow')}
                </Button>
              )}
              {pairing.status === 'awaiting_approval' && (
                <Button variant="primary" size="sm" disabled={busy}
                  onClick={() => { void ctrl.runAction('pairing', { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'approve' }) }}>
                  {t('确认配对', 'Approve')}
                </Button>
              )}
              <Button variant="outline" size="sm" disabled={busy}
                onClick={() => { void ctrl.runAction('pairing', { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'reject' }) }}>
                {t('拒绝', 'Reject')}
              </Button>
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

export function ConnectorSettingsRows({ ctrl, language }: { ctrl: ConnectorController; language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [detailsOpen, setDetailsOpen] = useState(false)
  const { connector, busy, busyAction } = ctrl
  const status = connector.status
  const update = connector.update
  const summary = status
    ? `v${status.connectorVersion} · PID ${status.pid}`
    : (connector.settings.enabled ? t('自动启动已开启', 'Auto-start on') : t('已关闭', 'Disabled'))

  return (
    <>
      {connector.ownership !== 'delegated' && (
        <ToggleRow
          label={t('自动启动本机 Connector', 'Automatically start Connector')}
          description={t(
            '在插件内运行 Agents Anywhere Connector，使手机或 Web 端可连接 DSH 与本机其他 Agent；检测到桌面端运行时自动让渡。',
            'Runs Agents Anywhere Connector to expose DSH and other local agents; automatically yields when Desktop runs.',
          )}
          checked={connector.settings.enabled}
          disabled={busy}
          onChange={enabled => { void ctrl.runAction('toggle', { action: 'connectorToggle', enabled }) }}
        />
      )}

      {connector.ownership !== 'delegated' && update && (
        <>
          <ToggleRow
            label={t('自动更新内置 Connector', 'Auto-update bundled Connector')}
            description={t(
              '在兼容当前插件协议的前提下，自动拉取 Agents Anywhere 最新 Connector 修复，无需升级整个插件。',
              'Automatically fetches compatible Connector updates from Agents Anywhere without upgrading the whole plugin.',
            )}
            checked={update.autoUpdate}
            disabled={busy}
            onChange={enabled => { void ctrl.runAction('autoUpdate', { action: 'connectorAutoUpdate', enabled }) }}
          />
          <ControlRow
            label={t('内置 Connector 版本', 'Bundled Connector version')}
            badge={update.source === 'cached' ? t('热更新', 'Hot-updated') : t('内置', 'Bundled')}
            description={
              update.lastMessage
                ? `${update.version}${update.commit ? ` (${update.commit.slice(0, 8)})` : ''} · ${update.lastMessage}`
                : `${update.version}${update.commit ? ` (${update.commit.slice(0, 8)})` : ''}`
            }
          >
            <Button
              variant="outline"
              size="sm"
              disabled={busy || update.checking}
              onClick={() => { void ctrl.runAction('checkUpdate', { action: 'connectorCheckUpdate' }) }}
            >
              {busyAction === 'checkUpdate' || update.checking ? t('检查中…', 'Checking…') : t('检查更新', 'Check for updates')}
            </Button>
          </ControlRow>
        </>
      )}

      <DisclosureRow
        title={t('Connector 运行信息', 'Connector runtime')}
        icon={<IconChevronDownOutlineRegular />}
        previewChevron={false}
        open={detailsOpen}
        expandable
        expandOnRowClick
        collapsedContent={<span className="aaBridgeDisclosureSummary">{summary}</span>}
        onToggle={() => setDetailsOpen(current => !current)}
      >
        <div className="aaBridgeDisclosureBody">
          <dl className={detail.facts}>
            {update && (
              <div>
                <dt>{t('Connector 来源', 'Connector source')}</dt>
                <dd><code>{`${update.source === 'cached' ? t('热更新缓存', 'Hot-updated cache') : t('插件内置', 'Bundled')} · ${update.version}${update.commit ? ` (${update.commit.slice(0, 8)})` : ''}`}</code></dd>
              </div>
            )}
            {status?.deviceId && <div><dt>{t('设备 ID', 'Device ID')}</dt><dd><code>{status.deviceId}</code></dd></div>}
            {status?.serverUrl && <div><dt>{t('服务地址', 'Server URL')}</dt><dd><code>{status.serverUrl}</code></dd></div>}
            {status && <div><dt>{t('运行进程', 'Process')}</dt><dd><code>{`PID ${status.pid} · v${status.connectorVersion}`}</code></dd></div>}
            <div><dt>{t('数据目录', 'Data directory')}</dt><dd><code>{status?.dataDir || connector.dataDir}</code></dd></div>
          </dl>
        </div>
      </DisclosureRow>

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
    </>
  )
}

export function ConnectorSignOutRow({ ctrl, language }: { ctrl: ConnectorController; language: string }) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [confirmLogout, setConfirmLogout] = useState(false)
  const { connector, busy, busyAction, error } = ctrl
  const status = connector.status
  if (connector.ownership !== 'managed' || !status?.loggedIn) return null
  return (
    <div className="aaBridgeDivider">
      <ControlRow label={t('退出登录', 'Sign out')}>
        <Button variant="primary" size="sm" className="aaBridgeDangerFill" disabled={busy} aria-haspopup="dialog"
          onClick={() => { ctrl.clearError(); setConfirmLogout(true) }}>
          {t('退出', 'Sign out')}
        </Button>
      </ControlRow>
      <Modal
        open={confirmLogout}
        title={t('退出登录', 'Sign out')}
        closeLabel={t('关闭退出登录确认', 'Close sign-out confirmation')}
        description={t('退出登录后，本机 Agents Anywhere 远程连接将停止。确定要退出登录吗？', 'Remote connection on this device will stop after signing out. Continue?')}
        onClose={() => { if (!busy) setConfirmLogout(false) }}
        footer={
          <>
            <Button variant="outline" data-modal-autofocus disabled={busy} onClick={() => setConfirmLogout(false)}>
              {t('取消', 'Cancel')}
            </Button>
            <Button variant="primary" className="aaBridgeDangerFill" disabled={busy} onClick={() => {
              void ctrl.runAction('logout', { action: 'connectorLogout', unbind: false }, () => setConfirmLogout(false))
            }}>
              {busyAction === 'logout' ? t('正在退出…', 'Signing out…') : t('确认退出', 'Confirm sign out')}
            </Button>
          </>
        }
      >
        {error ? <p className={detail.reason} role="alert">{error}</p> : null}
      </Modal>
    </div>
  )
}
