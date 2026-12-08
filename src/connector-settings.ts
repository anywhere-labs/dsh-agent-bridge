/** Machine-local Agents Anywhere Connector preferences (`connector.json`) and shared data directory resolution. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore } from './json-store.js'
import { DEFAULT_CONNECTOR_SETTINGS, type ConnectorSettings } from './management-contract.js'

export const DEFAULT_CONNECTOR_SERVER_URL = 'https://v3.agents-anywhere.com/api/control'

export function defaultConnectorDataDir(): string {
  const configured = process.env.AA_CONNECTOR_DATA_DIR?.trim()
  return configured || join(homedir(), '.agents-anywhere', 'connector-v3')
}

export function normalizeServerUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Invalid server URL')
  const trimmed = raw.trim().replace(/\/+$/u, '')
  if (trimmed === '') return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Server URL must be a valid http:// or https:// URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must use http:// or https://')
  }
  return trimmed
}

export function parseConnectorSettings(value: unknown): ConnectorSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid connector settings')
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') throw new Error('Invalid connector settings: enabled must be a boolean')
  if (record.autoUpdate !== undefined && typeof record.autoUpdate !== 'boolean') {
    throw new Error('Invalid connector settings: autoUpdate must be a boolean')
  }
  const serverUrl = record.serverUrl === undefined ? '' : normalizeServerUrl(record.serverUrl)
  return {
    enabled: record.enabled,
    serverUrl,
    ...(record.autoUpdate !== undefined ? { autoUpdate: record.autoUpdate } : {}),
  }
}

const connectorStore = createJsonStore<ConnectorSettings>({
  filename: 'connector.json',
  defaults: () => ({ ...DEFAULT_CONNECTOR_SETTINGS }),
  parse: parseConnectorSettings,
  repairHint: 'Cannot read connector settings; save Connector preferences in the panel to repair connector.json',
})

export const connectorSettingsPath = connectorStore.path
export const readConnectorSettings = connectorStore.read
export const writeConnectorSettings = connectorStore.write
