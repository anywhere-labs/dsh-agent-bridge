/** Browser client helpers for Agent Bridge runtime logs and pre-startup diagnostics. */
import {
  CONNECTOR_LOGS_PATH, OPEN_LOGS_DIR_PATH, RUNTIME_LOGS_PATH, STARTUP_DIAGNOSTICS_PATH,
  type ConnectorLogPage, type ConnectorLogQuery, type LogDirectoryTarget, type OpenLogsDirResult,
  type RuntimeLogPage, type RuntimeLogQuery, type StartupFailureDiagnostic,
} from '../management-contract.js'
import { ManagementError } from './management-client.js'

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...(signal ? { signal } : {}) })
  if (response.status === 404 || response.status === 503) {
    throw new ManagementError('unavailable', response.status)
  }
  const value = await response.json().catch(() => undefined) as (T & { error?: string }) | undefined
  if (!response.ok) {
    throw value && typeof value === 'object' && typeof value.error === 'string' && value.error
      ? new Error(value.error)
      : new ManagementError('http', response.status)
  }
  if (value === undefined) {
    throw new ManagementError('invalid', response.status)
  }
  return value
}

export async function readRuntimeLogs(query?: RuntimeLogQuery, signal?: AbortSignal): Promise<RuntimeLogPage> {
  const params = new URLSearchParams()
  if (query?.source) params.set('source', query.source)
  if (query?.minLevel) params.set('minLevel', query.minLevel)
  if (query?.beforeSeq !== undefined && query.beforeSeq !== null) params.set('beforeSeq', String(query.beforeSeq))
  if (query?.afterSeq !== undefined && query.afterSeq !== null) params.set('afterSeq', String(query.afterSeq))
  if (query?.limit !== undefined) params.set('limit', String(query.limit))
  const qs = params.toString()
  const page = await fetchJson<RuntimeLogPage>(qs ? `${RUNTIME_LOGS_PATH}?${qs}` : RUNTIME_LOGS_PATH, signal)
  if (!Array.isArray(page?.items) || typeof page.available !== 'boolean') {
    throw new ManagementError('invalid', 200)
  }
  return page
}

export async function readConnectorLogs(query?: ConnectorLogQuery, signal?: AbortSignal): Promise<ConnectorLogPage> {
  const params = new URLSearchParams()
  if (query?.before !== undefined) params.set('before', String(query.before))
  if (query?.after !== undefined) params.set('after', String(query.after))
  const qs = params.toString()
  const page = await fetchJson<ConnectorLogPage>(qs ? `${CONNECTOR_LOGS_PATH}?${qs}` : CONNECTOR_LOGS_PATH, signal)
  if (!Array.isArray(page?.entries) || typeof page.hasMore !== 'boolean') {
    throw new ManagementError('invalid', 200)
  }
  return page
}

export async function readStartupDiagnostics(signal?: AbortSignal): Promise<StartupFailureDiagnostic[]> {
  const list = await fetchJson<StartupFailureDiagnostic[]>(STARTUP_DIAGNOSTICS_PATH, signal)
  if (!Array.isArray(list)) {
    throw new ManagementError('invalid', 200)
  }
  return list
}

export async function openLogsDirectory(target: LogDirectoryTarget): Promise<OpenLogsDirResult> {
  const response = await fetch(OPEN_LOGS_DIR_PATH, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target }),
  })
  if (response.status === 404 || response.status === 503) {
    throw new ManagementError('unavailable', response.status)
  }
  const value = await response.json().catch(() => undefined) as (OpenLogsDirResult & { error?: string }) | undefined
  if (!response.ok) {
    throw value && typeof value === 'object' && typeof value.error === 'string' && value.error
      ? new Error(value.error)
      : new ManagementError('http', response.status)
  }
  if (!value || value.opened !== true || typeof value.path !== 'string') {
    throw new ManagementError('invalid', 200)
  }
  return value
}
