/**
 * Pure presentation helpers for Connector update check feedback and version labels.
 */
import type { ConnectorManagementState, ConnectorUpdateState } from '../management-contract.js'
import { resolvePanelTranslator, type PanelTranslate } from './i18n.js'

export type ConnectorUpdateDotState = 'done' | 'ongoing' | 'warning' | 'error'
export type ConnectorUpdateDetailTone = 'warning' | 'error'

export interface ConnectorUpdateFeedback {
  readonly dotState: ConnectorUpdateDotState
  readonly label: string
  readonly title: string
  readonly detail?: string
  readonly detailTone?: ConnectorUpdateDetailTone
}

export interface ConnectorVersionSource {
  readonly ownership?: ConnectorManagementState['ownership']
  readonly connectorVersion?: string
  readonly status?: Pick<NonNullable<ConnectorManagementState['status']>, 'connectorVersion'>
  readonly update?: Pick<NonNullable<ConnectorManagementState['update']>, 'version'>
}

export function formatConnectorVersion(version: string, commit?: string): string {
  return `${version}${commit ? ` (${commit.slice(0, 8)})` : ''}`
}

export function formatConnectorVersionBadge(raw?: string | null): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return undefined
  return /^[vV]\d/u.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`
}

export function resolveConnectorDisplayVersion(
  connector?: ConnectorVersionSource | null,
): string | undefined {
  if (!connector) return undefined
  const fromStatus = formatConnectorVersionBadge(connector.status?.connectorVersion)
  if (fromStatus) return fromStatus
  const fromSummary = formatConnectorVersionBadge(connector.connectorVersion)
  if (fromSummary) return fromSummary
  if (connector.ownership !== 'delegated') {
    return formatConnectorVersionBadge(connector.update?.version)
  }
  return undefined
}

export function formatConnectorCheckTime(iso: string | undefined, zh: boolean): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function formatConnectorUpdateFeedback(
  update: ConnectorUpdateState,
  options: {
    readonly checking: boolean
    readonly checkError?: string | undefined
    readonly language: string
    readonly t?: PanelTranslate | undefined
  },
): ConnectorUpdateFeedback | undefined {
  const t = resolvePanelTranslator(options.t ?? options.language)
  const zh = t('language') === 'zh'
  if (options.checking) {
    return {
      dotState: 'ongoing',
      label: t('common.checking'),
      title: t('connector.update.checkingTitle'),
    }
  }
  if (options.checkError) {
    return {
      dotState: 'error',
      label: t('connector.update.checkFailed'),
      title: options.checkError,
      detail: options.checkError,
      detailTone: 'error',
    }
  }

  const checkedTime = formatConnectorCheckTime(update.lastCheckedAt, zh)
  const versionText = formatConnectorVersion(update.version, update.commit)

  switch (update.lastResult) {
    case 'updated':
      return {
        dotState: 'done',
        label: t('connector.update.updated'),
        title: checkedTime
          ? t('connector.update.updatedTitleWithTime', { version: versionText, time: checkedTime })
          : t('connector.update.updatedTitle', { version: versionText }),
      }
    case 'up-to-date': {
      if (update.lastMessage) {
        return {
          dotState: 'warning',
          label: t('connector.update.skipped'),
          title: checkedTime ? `${update.lastMessage} (${checkedTime})` : update.lastMessage,
          detail: update.lastMessage,
          detailTone: 'warning',
        }
      }
      return {
        dotState: 'done',
        label: t('connector.update.upToDate'),
        title: checkedTime
          ? t('connector.update.upToDateTitleWithTime', { time: checkedTime })
          : t('connector.update.upToDateTitle'),
      }
    }
    case 'incompatible': {
      const detail = update.lastMessage
        ? t('connector.update.incompatibleWithMessage', { message: update.lastMessage })
        : t('connector.update.incompatible')
      return {
        dotState: 'warning',
        label: t('connector.update.available'),
        title: checkedTime ? `${detail} (${checkedTime})` : detail,
        detail,
        detailTone: 'warning',
      }
    }
    case 'error': {
      const detail = update.lastMessage || t('connector.update.fetchError')
      return {
        dotState: 'error',
        label: t('connector.update.checkFailed'),
        title: checkedTime ? `${detail} (${checkedTime})` : detail,
        detail,
        detailTone: 'error',
      }
    }
    default:
      if (update.lastMessage) {
        return {
          dotState: 'warning',
          label: t('connector.update.notice'),
          title: update.lastMessage,
          detail: update.lastMessage,
          detailTone: 'warning',
        }
      }
      return undefined
  }
}
