/** Secret redaction and safe error diagnostics for runtime and pre-startup logs. */
import { stripVTControlCharacters } from 'node:util'
import type { StartupFailureDiagnostic } from '../management-contract.js'

const SENSITIVE_FIELD_KEY_RE =
  /^(?:.*(?:token|secret|password|passwd|api_?key|private_?key|authorization|cookie)|env)$/iu

const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,79}$/u
const STACK_FRAME_RE = /^\s+at .+:\d+:\d+\)?$/u

export function sanitizeLogLine(text: string, secrets: readonly string[] = []): string {
  let safe = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '')
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    safe = safe.split(secret).join('[REDACTED]').split(encodeURIComponent(secret)).join('[REDACTED]')
  }
  return safe
    .replace(/(?:mt_[A-Za-z0-9._-]+|mtun_[A-Za-z0-9._-]+)/gu, '[REDACTED]')
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s,"'{}]+/giu, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[REDACTED]@')
    .replace(/([?&](?:token|access_token|authToken|connectorToken|key|api_key|password|secret)=)[^\s&#]+/giu, '$1[REDACTED]')
    .replace(/(--(?:(?:access|auth|admin|refresh|connector)[-_]?)?(?:token|password|secret|api[-_]?key)\s+)[^\s,"'{}]+/giu, '$1[REDACTED]')
    .replace(/((?:authorization|bearer|password|passwd|secret|(?:access[_-]?|connector|auth|refresh[_-]?|admin[_-]?)?token|api[_-]?key|private[_-]?key|cookie)["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\s+\[REDACTED\])(?!\[REDACTED\])[^\s,"'{}&#]+/giu, '$1[REDACTED]')
}

export function redactFields(
  value: unknown,
  secrets: readonly string[] = [],
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') {
    return sanitizeLogLine(value, secrets)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map(item => redactFields(item, secrets, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_FIELD_KEY_RE.test(key)) {
      out[key] = '[REDACTED]'
    } else {
      out[key] = redactFields(item, secrets, seen)
    }
  }
  return out
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

/**
 * Extract only safe error metadata (error type, uppercase code, up to 12 stack frames, cause chain).
 * Raw exception messages and payloads are never retained across logs or diagnostics.
 */
export function errorDetails(
  error: unknown,
  depth = 0,
  secrets: readonly string[] = [],
): Record<string, unknown> {
  const value = asRecord(error)
  const code = typeof value.code === 'string' && ERROR_CODE_RE.test(value.code) ? value.code : undefined
  const stack = error instanceof Error
    ? error.stack?.split('\n')
      .filter(line => STACK_FRAME_RE.test(line))
      .slice(0, 12)
      .map(line => sanitizeLogLine(line.trim(), secrets))
    : undefined
  return {
    errorType: error instanceof Error ? error.name : typeof error,
    ...(code ? { errorCode: code } : {}),
    ...(stack && stack.length > 0 ? { stack } : {}),
    ...(value.cause !== undefined && depth < 3 ? { cause: errorDetails(value.cause, depth + 1, secrets) } : {}),
  }
}

export function classifyStartupFailure(
  error: unknown,
  source: 'plugin' | 'bridge',
): { code: string; message: string } {
  const value = asRecord(error)
  const cause = asRecord(value.cause)
  const code = typeof value.code === 'string'
    ? value.code
    : (typeof cause.code === 'string' ? cause.code : undefined)
  const rawMessage = error instanceof Error ? error.message : ''

  if (code === 'EADDRINUSE' || /Another DSH bridge owns|EADDRINUSE/u.test(rawMessage)) {
    return {
      code: 'BRIDGE_IN_USE',
      message: '本机连接被占用，无法启动。',
    }
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      code,
      message: '本机连接启动失败：访问权限不足。',
    }
  }
  if (code === 'ENOSPC' || code === 'EROFS') {
    return {
      code,
      message: '本机连接启动失败：无法保存连接信息。',
    }
  }
  if (source === 'bridge') {
    return {
      code: 'BRIDGE_START_FAILED',
      message: '本机连接未能启动。',
    }
  }
  return {
    code: 'CONNECTOR_START_FAILED',
    message: 'Connector 连接失败，详情见下方错误信息和终端输出。',
  }
}

export function startupFailureDiagnostic(
  error: unknown,
  source: 'plugin' | 'bridge',
  event: string,
  override?: { code?: string; message?: string },
  secrets: readonly string[] = [],
): StartupFailureDiagnostic {
  const classified = classifyStartupFailure(error, source)
  const code = override?.code ?? classified.code
  const message = override?.message ?? classified.message
  return {
    time: new Date().toISOString(),
    source,
    event,
    message,
    details: JSON.stringify({ code, ...errorDetails(error, 0, secrets) }),
  }
}
