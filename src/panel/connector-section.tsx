/**
 * Inline Agents Anywhere Connector onboarding, sign-in, and account card inside the plugin detail page.
 * Styled after `dsh-bridge-next` using only official primitives and `--dsw-*` tokens.
 */
import { useEffect, useId, useRef, useState } from 'react'
import {
  Button, IconCheckOutlineRegular, IconCopyOutlineRegular, IconRefreshOutlineRegular,
  Input, Modal, StateDot, Switch, Tag, useClipboardCopy, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { detail, field } from './official-styles.js'
import { callManagement, managementErrorText } from './management-client.js'
import {
  IconCloud, IconDownload, IconGlobe, IconMessageCircle, IconServer, IconStar, IconUser,
} from './remote-icons.js'
import type {
  ConnectorManagementState, ConnectorPairingSummary, ManagementState,
} from '../management-contract.js'

const LOGIN_POLL_INTERVAL_MS = 2_500

const HOME_LINKS = [
  { zh: '下载 Agents Anywhere 桌面端', en: 'Download Agents Anywhere Desktop', url: 'https://www.agents-anywhere.com', Icon: IconDownload },
  { zh: '加入内测交流群', en: 'Join Beta Community', url: 'https://github.com/anywhere-labs/Agents-Anywhere#%E4%BA%A4%E6%B5%81%E4%B8%8E%E5%8F%8D%E9%A6%88', Icon: IconMessageCircle },
  { zh: '去 GitHub 点 Star', en: 'Star on GitHub', url: 'https://github.com/anywhere-labs/Agents-Anywhere', Icon: IconStar },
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

export interface ConnectorSectionProps {
  connector: ConnectorManagementState
  language: string
  disabled: boolean
  onState: (next: ManagementState) => void
}

export function ConnectorSection({ connector, language, disabled, onState }: ConnectorSectionProps) {
  const zh = language.startsWith('zh')
  const t = (chinese: string, english: string) => zh ? chinese : english
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [serverUrl, setServerUrl] = useState(connector.settings.serverUrl)
  const [showServer, setShowServer] = useState(Boolean(connector.settings.serverUrl))
  const [loginTarget, setLoginTarget] = useState<'cloud' | 'server'>('cloud')
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [loginUrl, setLoginUrl] = useState<string | null>(null)

  const formId = useId()
  const errorId = useId()
  const mounted = useRef(true)
  const inFlight = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!connector.pendingLogin) setLoginUrl(null)
  }, [connector.pendingLogin])

  // Poll pending Device Flow login automatically until approved, denied, expired, or cancelled.
  useEffect(() => {
    const pending = connector.pendingLogin
    if (connector.ownership !== 'managed' || !pending) return
    let cancelled = false
    const poll = async () => {
      if (cancelled || inFlight.current || Date.now() >= Date.parse(pending.expiresAt)) return
      try {
        const next = await callManagement({ action: 'connectorLoginPoll' })
        if (!cancelled && mounted.current) onState(next)
      } catch { /* Silent background poll; explicit Check/Refresh surfaces errors. */ }
    }
    const timer = setInterval(() => { void poll() }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [connector.ownership, connector.pendingLogin, onState])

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
      const pending = next.connector?.pendingLogin
      const url = pending?.verificationUriComplete || pending?.verificationUri
      if (url) {
        setLoginUrl(url)
        window.open(url, '_blank', 'noopener,noreferrer')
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
      : status?.online
        ? 'done'
        : 'warning'

  const connectionText = !status
    ? t('未运行', 'Stopped')
    : pending
      ? t('等待授权登录…', 'Waiting for sign-in…')
      : status.needsEnrollmentChoice
        ? t('待选择上线模式', 'Choose device mode')
        : status.connection === 'online'
          ? t('运行中', 'Running')
          : status.connection === 'connecting'
            ? t('正在启动', 'Connecting…')
            : status.connection === 'error'
              ? t('运行异常', 'Connection error')
              : t('未连接（仅本机）', 'Offline')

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
  const needsCard = connector.ownership === 'delegated'
    || connector.ownership === 'managed'
    || connector.ownership === 'error'
    || connector.ownership === 'conflict'
    || (connector.ownership === 'disabled' && connector.settings.enabled)

  return <section className={detail.detailSection} aria-label={t('Agents Anywhere 远程接入', 'Agents Anywhere Connector')} aria-busy={busy}>
    <div className={detail.sectionHead}>
      <h4 className={detail.sectionTitle}>{t('Agents Anywhere Connector', 'Agents Anywhere Connector')}</h4>
      {connector.ownership === 'delegated'
        ? <Tag tone="info" className={detail.statusTag}>{connector.delegatedKind === 'desktop' ? t('桌面端接管', 'Desktop managed') : t('外部进程接管', 'External managed')}</Tag>
        : connector.ownership === 'disabled'
          ? <span className={detail.sectionCount}>{t('已关闭', 'Disabled')}</span>
          : <span className={detail.rowState}><StateDot state={dotState} />{connector.ownership === 'conflict' ? t('进程冲突', 'Conflict') : connectionText}</span>}
      <span className={detail.versionSpacer} />
      <Button variant="primary" size="sm" icon={<IconRefreshOutlineRegular size={13} />} disabled={busy}
        onClick={() => { void runAction('refresh') }}>
        {busyAction === 'refresh' ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh')}</Button>
    </div>

    {connector.ownership !== 'delegated' && <div className={field.field}>
      <div className={field.head}>
        <span className={field.label}>{t('自动启动本机 Connector', 'Automatically start Connector')}</span>
        <Switch label={t('自动启动本机 Connector', 'Automatically start Connector')}
          checked={connector.settings.enabled} disabled={busy}
          onChange={enabled => { void runAction('toggle', { action: 'connectorToggle', enabled }) }} />
      </div>
      <p className={field.hint}>{t(
        '在插件内启动 Agents Anywhere Connector，使手机或 Web 端可连接 DSH 与本机其他 Agent；检测到桌面端运行时自动让渡。',
        'Runs Agents Anywhere Connector to expose DSH and other local agents to Agents Anywhere; automatically yields if Desktop is running.',
      )}</p>
    </div>}

    {needsCard && <div className="aa-bridge-card">
      {connector.ownership === 'delegated' ? <div className="aa-bridge-profile-panel">
        <p className="aa-bridge-placeholder" role="status">
          {connector.delegatedKind === 'desktop'
            ? t('Agents Anywhere 桌面端正在运行。多 Agent 与远程接入已交由桌面端接管，本插件不会重复启动或停止它。',
              'Agents Anywhere Desktop is running. Multi-agent and remote access are handled by Desktop; this plugin will not start or stop it.')
            : t('检测到外部 aa-connector 进程正在运行，多 Agent 与远程接入已交由该进程接管；本插件不会重复启动或停止它。',
              'An external aa-connector process is running. Multi-agent and remote access are handled by it; this plugin will not start or stop it.')}
        </p>
        {status && <div className="aa-bridge-connector-row" role="status">
          <span>Connector</span>
          <span className="aa-bridge-indicator"><StateDot state={dotState} /><span>{connectionText}</span></span>
          <p className="aa-bridge-detail">
            {[userText, status.deviceName || status.deviceId, status.serverUrl, modeText, `PID ${status.pid} · v${status.connectorVersion}`]
              .filter(Boolean).join(' · ')}
          </p>
        </div>}
        <div className="aa-bridge-actions-inline">
          {status?.loggedIn && <Button variant="primary" size="sm" icon={<IconGlobe />} disabled={busy}
            onClick={() => window.open(webAppUrl, '_blank', 'noopener,noreferrer')}>
            {t('打开 Web', 'Open Web')}</Button>}
          <Button variant="outline" size="sm" disabled={busy}
            onClick={() => { void runAction('refresh') }}>
            {busyAction === 'refresh' ? t('检查中…', 'Checking…') : t('重新检查', 'Check again')}</Button>
        </div>
      </div> : <>
        {connector.ownership === 'managed' && status && !status.loggedIn && !pending && <div className="aa-bridge-section">
          <div className="aa-bridge-wordmark">Agents Anywhere</div>
          <p className="aa-bridge-login-desc">{t(
            '在所有设备间访问你的 Agent、会话和工作空间。',
            'Access your agents, sessions, and workspaces across all your devices.',
          )}</p>
          <Button
            variant="primary"
            className="aa-bridge-btn"
            icon={busyAction === 'login:cloud' ? <StateDot state="ongoing" /> : <IconCloud />}
            disabled={busy}
            onClick={() => startLogin('cloud')}
          >
            {busyAction === 'login:cloud' ? t('正在连接…', 'Connecting…') : t('登录 Agents Anywhere Cloud', 'Sign in to Agents Anywhere Cloud')}
          </Button>
          {showServer ? <form id={formId} className="aa-bridge-form" onSubmit={(event) => {
            event.preventDefault()
            if (validServerUrl(serverUrl) && !busy) startLogin('server')
          }}>
            <p className="aa-bridge-separator" aria-hidden="true">OR</p>
            <div className="aa-bridge-fields">
              <label className="aa-bridge-field-label" htmlFor={`${formId}-url`}>
                {t('连接到你自己的 Agents Anywhere 服务实例', 'Connect to your own Agents Anywhere server')}
              </label>
              <Input
                id={`${formId}-url`}
                className="aa-bridge-input"
                icon={<IconServer />}
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
                disabled={busy}
                value={serverUrl}
                onChange={(event) => { setServerUrl(event.target.value); setError('') }}
                placeholder={t('输入服务器地址，例如 https://your-server.com', 'Enter server URL, e.g. https://your-server.com')}
                aria-invalid={serverInvalid || Boolean(error && loginTarget === 'server')}
                aria-describedby={error ? errorId : undefined}
              />
              {serverInvalid && <p className="aa-bridge-error">{t('请输入有效的 http:// 或 https:// 地址', 'Enter a valid http:// or https:// URL')}</p>}
              <Button
                variant="primary"
                className="aa-bridge-btn"
                type="submit"
                icon={busyAction === 'login:server' ? <StateDot state="ongoing" /> : null}
                disabled={busy || !validServerUrl(serverUrl)}
              >
                {busyAction === 'login:server' ? t('正在连接…', 'Connecting…') : t('连接服务器', 'Connect server')}
              </Button>
            </div>
          </form> : <Button
            variant="ghost"
            className="aa-bridge-secondary-btn"
            disabled={busy}
            aria-expanded={showServer}
            aria-controls={formId}
            onClick={() => { setShowServer(true); setError('') }}
          >
            {t('连接到你自己的 Agents Anywhere 服务实例', 'Connect to your own Agents Anywhere server')}
          </Button>}
          <nav className="aa-bridge-home-links" aria-label={t('Agents Anywhere 相关链接', 'Agents Anywhere links')}>
            {HOME_LINKS.map(({ zh: zhLabel, en: enLabel, url, Icon }) => <Button
              key={url}
              variant="outline"
              icon={<Icon />}
              onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
            >{t(zhLabel, enLabel)}</Button>)}
          </nav>
        </div>}

        {connector.ownership === 'managed' && pending && <div className="aa-bridge-section">
          <div className="aa-bridge-wordmark">Agents Anywhere</div>
          <p className="aa-bridge-status" role="status">
            <StateDot state="ongoing" className="aa-bridge-status-dot" />
            <span>{t('已打开登录页面，完成登录后将自动返回。', 'Sign-in page opened; status updates automatically once approved.')}</span>
          </p>
          <p className="aa-bridge-hint">
            {t('授权码：', 'Code: ')}<code>{pending.userCode}</code>{' '}
            <CopyBtn text={pending.userCode} label={t('复制授权码', 'Copy code')} copiedLabel={t('已复制', 'Copied')} />
          </p>
          {verifyUrl && <p className="aa-bridge-hint">
            <a className="aa-bridge-link" href={verifyUrl} target="_blank" rel="noreferrer">
              {t('浏览器没有打开？点击继续', 'Browser did not open? Click to continue')}
            </a>
          </p>}
          <div className="aa-bridge-actions">
            <Button variant="outline" className="aa-bridge-btn" disabled={busy}
              onClick={() => { void runAction('poll', { action: 'connectorLoginPoll' }) }}>
              {busyAction === 'poll' ? t('检查中…', 'Checking…') : t('立即检查', 'Check status')}</Button>
            <Button variant="ghost" className="aa-bridge-secondary-btn" disabled={busy}
              onClick={() => { void runAction('cancelLogin', { action: 'connectorLoginCancel' }) }}>
              {t('取消本次连接', 'Cancel sign-in')}</Button>
          </div>
        </div>}

        {connector.ownership === 'managed' && status?.loggedIn && <div className="aa-bridge-profile-panel">
          <div className="aa-bridge-profile" aria-label={t('账号信息', 'Account')}>
            <span className="aa-bridge-avatar"><IconUser size={24} /></span>
            <div className="aa-bridge-identity">
              <p className="aa-bridge-name">{userText}</p>
              {status.user?.email && status.user.name && <p className="aa-bridge-secondary">{status.user.email}</p>}
              {status.deviceName && <p className="aa-bridge-secondary">{status.deviceName} · {modeText}</p>}
              {status.serverUrl && <p className="aa-bridge-server">{status.serverUrl}</p>}
            </div>
          </div>

          <div className="aa-bridge-connector-row" role="status" aria-live="polite">
            <span>Connector</span>
            <span className="aa-bridge-indicator"><StateDot state={dotState} /><span>{connectionText}</span></span>
            <p className="aa-bridge-detail">{`PID ${status.pid} · v${status.connectorVersion}`}{status.deviceId ? ` · ${status.deviceId}` : ''}</p>
          </div>

          <div className="aa-bridge-actions-inline">
            {status.needsEnrollmentChoice ? <>
              <Button variant="primary" size="sm" disabled={busy}
                onClick={() => { void runAction('online:encrypted', { action: 'connectorOnline', mode: 'encrypted' }) }}>
                {t('加密模式上线（推荐）', 'Go online (Encrypted)')}</Button>
              <Button variant="outline" size="sm" disabled={busy}
                onClick={() => { void runAction('online:normal', { action: 'connectorOnline', mode: 'normal' }) }}>
                {t('普通模式上线', 'Go online (Normal)')}</Button>
            </> : <>
              <Button variant="primary" size="sm" icon={<IconGlobe />} disabled={busy}
                onClick={() => window.open(webAppUrl, '_blank', 'noopener,noreferrer')}>
                {t('打开 Web', 'Open Web')}</Button>
              {!status.online
                ? <Button variant="outline" size="sm" disabled={busy}
                  onClick={() => { void runAction('online', { action: 'connectorOnline' }) }}>
                  {t('上线', 'Go online')}</Button>
                : <Button variant="outline" size="sm" disabled={busy}
                  onClick={() => { void runAction('offline', { action: 'connectorOffline' }) }}>
                  {t('离线', 'Go offline')}</Button>}
            </>}
            <Button variant="outline" size="sm" disabled={busy} aria-haspopup="dialog"
              onClick={() => { setError(''); setConfirmLogout(true) }}>
              {busyAction === 'logout' ? t('正在退出…', 'Signing out…') : t('退出登录', 'Sign out')}</Button>
          </div>

          <Modal
            open={confirmLogout}
            title={t('退出登录', 'Sign out')}
            closeLabel={t('关闭退出登录确认', 'Close sign-out confirmation')}
            description={t('退出登录后，本机连接将停止。确定要退出登录吗？', 'Remote connection on this device will stop after signing out. Continue?')}
            onClose={() => { if (!busy) setConfirmLogout(false) }}
            footer={<>
              <Button variant="outline" data-modal-autofocus disabled={busy} onClick={() => setConfirmLogout(false)}>
                {t('取消', 'Cancel')}</Button>
              <Button variant="primary" disabled={busy} onClick={() => {
                void runAction('logout', { action: 'connectorLogout', unbind: false }, () => setConfirmLogout(false))
              }}>{busyAction === 'logout' ? t('正在退出…', 'Signing out…') : t('确认退出', 'Confirm sign out')}</Button>
            </>}
          >
            {error ? <p className="aa-bridge-error" role="alert">{error}</p> : null}
          </Modal>
        </div>}

        {connector.pairings.length > 0 && <div className="aa-bridge-actions">
          {connector.pairings.map((pairing: ConnectorPairingSummary) => <div key={pairing.pairingId} className={field.field}>
            <div className={field.head}>
              <span className={field.label}>{pairing.clientLabel}{pairing.platform ? ` (${pairing.platform})` : ''}</span>
              {pairing.sasCode && <code>{pairing.sasCode}</code>}
            </div>
            <div className={detail.detailActions}>
              {pairing.status === 'awaiting_allow' && <Button variant="primary" size="sm" disabled={busy}
                onClick={() => { void runAction('pairing', { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'allow' }) }}>
                {t('允许配对', 'Allow')}</Button>}
              {pairing.status === 'awaiting_approval' && <Button variant="primary" size="sm" disabled={busy}
                onClick={() => { void runAction('pairing', { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'approve' }) }}>
                {t('确认配对', 'Approve')}</Button>}
              <Button variant="outline" size="sm" disabled={busy}
                onClick={() => { void runAction('pairing', { action: 'connectorResolvePairing', pairingId: pairing.pairingId, decision: 'reject' }) }}>
                {t('拒绝', 'Reject')}</Button>
            </div>
          </div>)}
        </div>}

        {(connector.ownership === 'error' || connector.ownership === 'conflict' || (connector.ownership === 'disabled' && connector.settings.enabled))
          && connector.ownership !== 'conflict' && connector.settings.enabled && <div className="aa-bridge-actions">
          <Button variant="primary" className="aa-bridge-btn" disabled={busy}
            onClick={() => { void runAction('start', { action: 'connectorStart' }) }}>
            {busyAction === 'start' ? t('启动中…', 'Starting…') : t('启动 Connector', 'Start Connector')}</Button>
        </div>}
      </>}

      {connector.lastError && <p className="aa-bridge-error" role="alert">{connector.lastError}</p>}
      {status?.lastError && <p className="aa-bridge-error" role="alert">{status.lastError}</p>}
      {error && <p id={errorId} className="aa-bridge-error" role="alert">{error}</p>}
    </div>}
  </section>
}

function CopyBtn({ text, label, copiedLabel }: { text: string; label: string; copiedLabel: string }) {
  const { copied, onCopy } = useClipboardCopy(text)
  return <Button variant="outline" size="sm" icon={copied ? <IconCheckOutlineRegular size={13} /> : <IconCopyOutlineRegular size={13} />}
    onClick={onCopy}>{copied ? copiedLabel : label}</Button>
}
