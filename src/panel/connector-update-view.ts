/**
 * Pure presentation helpers for Connector update check feedback and version labels.
 */
import type { ConnectorUpdateState } from '../management-contract.js'

export type ConnectorUpdateDotState = 'done' | 'ongoing' | 'warning' | 'error'
export type ConnectorUpdateDetailTone = 'warning' | 'error'

export interface ConnectorUpdateFeedback {
  readonly dotState: ConnectorUpdateDotState
  readonly label: string
  readonly title: string
  readonly detail?: string
  readonly detailTone?: ConnectorUpdateDetailTone
}

export function formatConnectorVersion(version: string, commit?: string): string {
  return `${version}${commit ? ` (${commit.slice(0, 8)})` : ''}`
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
  },
): ConnectorUpdateFeedback | undefined {
  const zh = options.language.startsWith('zh')
  if (options.checking) {
    return {
      dotState: 'ongoing',
      label: zh ? '检查中…' : 'Checking…',
      title: zh ? '正在检查内置 Connector 更新…' : 'Checking for Connector updates…',
    }
  }
  if (options.checkError) {
    return {
      dotState: 'error',
      label: zh ? '检查失败' : 'Check failed',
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
        label: zh ? '已更新' : 'Updated',
        title: zh
          ? `已热更新至 ${versionText}${checkedTime ? `（${checkedTime}）` : ''}`
          : `Updated to ${versionText}${checkedTime ? ` (${checkedTime})` : ''}`,
      }
    case 'up-to-date': {
      if (update.lastMessage) {
        return {
          dotState: 'warning',
          label: zh ? '已跳过新版' : 'Update skipped',
          title: checkedTime ? `${update.lastMessage} (${checkedTime})` : update.lastMessage,
          detail: update.lastMessage,
          detailTone: 'warning',
        }
      }
      return {
        dotState: 'done',
        label: zh ? '已是最新' : 'Up to date',
        title: zh
          ? `已是最新版本${checkedTime ? `（${checkedTime} 检查）` : ''}`
          : `Up to date${checkedTime ? ` (checked ${checkedTime})` : ''}`,
      }
    }
    case 'incompatible': {
      const detail = zh
        ? `需升级插件${update.lastMessage ? `：${update.lastMessage}` : ''}`
        : `Plugin update required${update.lastMessage ? `: ${update.lastMessage}` : ''}`
      return {
        dotState: 'warning',
        label: zh ? '发现新版' : 'Update available',
        title: checkedTime ? `${detail} (${checkedTime})` : detail,
        detail,
        detailTone: 'warning',
      }
    }
    case 'error': {
      const detail = update.lastMessage || (zh ? '无法获取更新清单' : 'Could not fetch update manifest')
      return {
        dotState: 'error',
        label: zh ? '检查失败' : 'Check failed',
        title: checkedTime ? `${detail} (${checkedTime})` : detail,
        detail,
        detailTone: 'error',
      }
    }
    default:
      if (update.lastMessage) {
        return {
          dotState: 'warning',
          label: zh ? '更新提示' : 'Update notice',
          title: update.lastMessage,
          detail: update.lastMessage,
          detailTone: 'warning',
        }
      }
      return undefined
  }
}
