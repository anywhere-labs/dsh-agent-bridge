/**
 * Agents Anywhere v3 Mobile Login QR section modeled after v2's `MobileConnection`,
 * generating standard `version: 3` QR codes (`type: "agents-anywhere.mobile-login"`)
 * via `MOBILE_LOGIN_PATH` and rendering them client-side with zero external dependencies.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  MOBILE_LOGIN_PATH, type ConnectorMobileLoginSnapshot,
} from '../management-contract.js'
import { usePanelI18n } from './i18n-context.js'
import { buildQrSvgPath, encodeQrMatrix } from './qr-svg.js'

const POLL_INTERVAL_MS = 1_500

class MobileLoginClientError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message)
  }
}

async function callMobileLogin(body: object, signal?: AbortSignal): Promise<ConnectorMobileLoginSnapshot> {
  const response = await fetch(MOBILE_LOGIN_PATH, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
  const parsed = await response.json().catch(() => undefined) as (ConnectorMobileLoginSnapshot & { error?: string; code?: string }) | undefined
  if (!response.ok || parsed?.error) {
    throw new MobileLoginClientError(
      parsed?.code ?? `http_${response.status}`,
      response.status,
      parsed?.error || `HTTP ${response.status}`,
    )
  }
  if (!parsed?.loginToken || !parsed.status) {
    throw new MobileLoginClientError('invalid_response', response.status, 'Invalid mobile login response')
  }
  return parsed
}

function SmartphoneGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
      <path d="M12 18h.01" />
    </svg>
  )
}

export function MobileLoginSection({
  disabled = false,
  canUpgradeAuth = false,
  onUpgradeAuth,
  autoExpand = false,
  layout = 'row',
}: {
  disabled?: boolean
  canUpgradeAuth?: boolean
  onUpgradeAuth?: () => void
  autoExpand?: boolean
  layout?: 'row' | 'button'
}) {
  const { t, language } = usePanelI18n()
  const zh = language === 'zh'
  const [expanded, setExpanded] = useState(autoExpand)
  const [snapshot, setSnapshot] = useState<ConnectorMobileLoginSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fullAccessRequired, setFullAccessRequired] = useState(false)
  const revision = useRef(0)
  const working = useRef(false)
  const alive = useRef(true)
  const panelId = useId()

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      revision.current += 1
    }
  }, [])

  const run = useCallback(async (action: () => Promise<ConnectorMobileLoginSnapshot>) => {
    if (working.current || disabled) return
    working.current = true
    const version = ++revision.current
    setBusy(true)
    setError(null)
    setFullAccessRequired(false)
    try {
      const next = await action()
      if (alive.current && revision.current === version) {
        setSnapshot(next)
      }
    } catch (cause) {
      if (alive.current && revision.current === version) {
        if (cause instanceof MobileLoginClientError && cause.code === 'full_access_required') {
          setFullAccessRequired(true)
          setError(t('mobileLogin.fullAccessRequired'))
        } else {
          setError(cause instanceof Error && cause.message ? cause.message : t('mobileLogin.failed'))
        }
      }
    } finally {
      working.current = false
      if (alive.current) setBusy(false)
    }
  }, [disabled, t])

  const generate = useCallback(() => {
    setSnapshot(null)
    void run(() => callMobileLogin({ action: 'create' }))
  }, [run])

  useEffect(() => {
    if (autoExpand && expanded && !snapshot && !busy && !error && !disabled) {
      generate()
    }
  }, [autoExpand, expanded, snapshot, busy, error, disabled, generate])

  const status = snapshot?.status
  const loginToken = snapshot?.loginToken
  const expiresAt = snapshot?.expiresAt

  useEffect(() => {
    if (!expanded || busy || disabled || !loginToken || !status) return
    if (status !== 'pending_scan' && status !== 'pending_web_confirm' && status !== 'approved') return

    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const abort = new AbortController()
    const version = revision.current

    const poll = async () => {
      try {
        const next = await callMobileLogin({ action: 'status', loginToken }, abort.signal)
        if (!stopped && alive.current && version === revision.current) {
          setSnapshot(prev => {
            if (!prev) return next
            const deviceName = next.deviceName ?? prev.deviceName
            const clientPlatform = next.clientPlatform ?? prev.clientPlatform
            return {
              ...prev,
              status: next.status,
              expiresAt: next.expiresAt || prev.expiresAt,
              ...(deviceName !== undefined ? { deviceName } : {}),
              ...(clientPlatform !== undefined ? { clientPlatform } : {}),
            }
          })
          setError(null)
          if (next.status !== 'pending_scan' && next.status !== 'pending_web_confirm' && next.status !== 'approved') {
            return
          }
        }
      } catch (cause) {
        if (stopped || !alive.current || version !== revision.current) return
        if (cause instanceof MobileLoginClientError && (cause.status === 410 || cause.status === 401)) {
          setSnapshot(prev => prev ? { ...prev, status: 'expired' } : prev)
          return
        }
        setError(cause instanceof Error && cause.message ? cause.message : t('mobileLogin.failed'))
      }
      if (!stopped && alive.current && version === revision.current) {
        timer = setTimeout(() => { void poll() }, POLL_INTERVAL_MS)
      }
    }

    const deadlineMs = expiresAt ? Date.parse(expiresAt) : Number.NaN
    const expiryTimer = Number.isFinite(deadlineMs)
      ? setTimeout(() => {
        stopped = true
        clearTimeout(timer)
        setSnapshot(prev => prev?.loginToken === loginToken ? { ...prev, status: 'expired' } : prev)
      }, Math.max(0, deadlineMs - Date.now()))
      : undefined

    timer = setTimeout(() => { void poll() }, POLL_INTERVAL_MS)
    return () => {
      stopped = true
      abort.abort()
      clearTimeout(timer)
      clearTimeout(expiryTimer)
    }
  }, [expanded, busy, disabled, loginToken, status, expiresAt, t])

  const qrSvg = useMemo(() => {
    if (!snapshot || snapshot.status !== 'pending_scan') return null
    try {
      const payload = {
        type: 'agents-anywhere.mobile-login',
        version: 3,
        serverUrl: snapshot.serverUrl,
        userId: snapshot.userId,
        userLabel: snapshot.userLabel,
        loginToken: snapshot.loginToken,
        expiresAt: snapshot.expiresAt,
      }
      const matrix = encodeQrMatrix(JSON.stringify(payload), 'M')
      return buildQrSvgPath(matrix, 4)
    } catch {
      return null
    }
  }, [snapshot])

  const formattedExpiry = useMemo(() => {
    if (!snapshot?.expiresAt) return ''
    const parsed = new Date(snapshot.expiresAt)
    if (Number.isNaN(parsed.getTime())) return ''
    return parsed.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
    })
  }, [snapshot?.expiresAt, zh])

  const statusText = status === 'pending_web_confirm'
    ? t('mobileLogin.pendingConfirm', { device: snapshot?.deviceName?.trim() || t('mobileLogin.defaultPhone') })
    : status === 'approved'
      ? t('mobileLogin.approved')
      : status === 'consumed'
        ? t('mobileLogin.consumed')
        : status === 'rejected'
          ? t('mobileLogin.rejected')
          : status === 'expired'
            ? t('mobileLogin.expired')
            : t('mobileLogin.scanHint')

  const dotState = status === 'consumed'
    ? 'done'
    : status === 'pending_scan' || status === 'pending_web_confirm' || status === 'approved'
      ? 'ongoing'
      : 'warning'

  const toggleExpand = () => {
    if (expanded) {
      setExpanded(false)
      revision.current += 1
    } else {
      setExpanded(true)
      generate()
    }
  }

  const qrContent = expanded ? (
    <div id={panelId} className={layout === 'button' ? 'aaBridgeV2MobileContent' : 'aaBridgeMobileQrBody'} aria-busy={busy}>
      {busy ? (
        <p className="aaBridgeMobileQrStatus" role="status">
          <StateDot state="ongoing" />
          <span>{t('mobileLogin.processing')}</span>
        </p>
      ) : (
        <>
          {qrSvg && status === 'pending_scan' && (
            <div className="aaBridgeMobileQrFrame">
              <svg
                role="img"
                aria-label={t('mobileLogin.qrAlt')}
                viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                width={layout === 'button' ? 236 : 208}
                height={layout === 'button' ? 236 : 208}
                shapeRendering="crispEdges"
              >
                <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
                <path d={qrSvg.pathData} fill="#111111" />
              </svg>
            </div>
          )}
          {snapshot && (
            <p className="aaBridgeMobileQrStatus" role="status" aria-live="polite">
              <StateDot state={dotState} />
              <span>{statusText}</span>
            </p>
          )}
          {status === 'pending_scan' && formattedExpiry && (
            <p className="aaBridgeMobileQrHint">{t('mobileLogin.validUntil', { time: formattedExpiry })}</p>
          )}
          {status === 'pending_web_confirm' && loginToken && (
            <div className="aaBridgeMobileQrActions">
              <Button
                variant="outline"
                size={layout === 'button' ? 'md' : 'sm'}
                disabled={disabled || busy}
                onClick={() => { void run(() => callMobileLogin({ action: 'confirm', loginToken, approved: false })) }}
              >
                {t('mobileLogin.reject')}
              </Button>
              <Button
                variant="primary"
                size={layout === 'button' ? 'md' : 'sm'}
                disabled={disabled || busy}
                onClick={() => { void run(() => callMobileLogin({ action: 'confirm', loginToken, approved: true })) }}
              >
                {t('mobileLogin.confirm')}
              </Button>
            </div>
          )}
        </>
      )}
      {error && <p className="aaBridgeError" role="alert">{error}</p>}
      {fullAccessRequired && canUpgradeAuth && onUpgradeAuth && (
        <div className="aaBridgeMobileQrActions">
          <Button variant="primary" size={layout === 'button' ? 'md' : 'sm'} disabled={disabled || busy} onClick={onUpgradeAuth}>
            {t('mobileLogin.upgradeAuth')}
          </Button>
        </div>
      )}
      {!busy && !fullAccessRequired && (!snapshot || status === 'expired' || status === 'rejected' || status === 'consumed' || error) && (
        <Button variant="ghost" size={layout === 'button' ? 'md' : 'sm'} disabled={disabled} onClick={generate}>
          {status === 'consumed' ? t('mobileLogin.connectAnother') : t('mobileLogin.regenerate')}
        </Button>
      )}
    </div>
  ) : null

  if (layout === 'button') {
    return (
      <div className="aaBridgeV2MobileWrap">
        <Button
          variant="outline"
          className="aaBridgeV2FullButton"
          icon={<SmartphoneGlyph size={16} />}
          disabled={disabled || busy}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={toggleExpand}
        >
          {expanded ? t('mobileLogin.closeQr') : t('remoteModal.mobileConnect')}
        </Button>
        {qrContent}
      </div>
    )
  }

  return (
    <div className="aaBridgeMobileQrWrap">
      <div className="aaBridgeRow">
        <span>{t('mobileLogin.title')}</span>
        <span className="aaBridgeActions">
          <Button
            variant="outline"
            size="sm"
            icon={<SmartphoneGlyph size={14} />}
            disabled={disabled || busy}
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={toggleExpand}
          >
            {expanded ? t('mobileLogin.closeQr') : t('mobileLogin.openQr')}
          </Button>
        </span>
      </div>
      {qrContent}
    </div>
  )
}
