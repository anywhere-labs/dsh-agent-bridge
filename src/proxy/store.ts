/**
 * Persistent mapping between DSH session ids (`dshSessionId`) and Connector-side
 * external agent sessions (`{ agentId, connectorSessionId, cwd, updatedAt }`).
 * Stored with mode `0600` using serialized atomic temp-file writes so cold
 * resumption and follow-up messages continue the exact external session.
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface ConnectorSessionBinding {
  agentId: string
  connectorSessionId: string
  cwd: string
  updatedAt: string
  modelId?: string
  reasoningEffort?: string
  title?: string
  name?: string
}

interface PersistedProxyStoreFile {
  v: 1
  sessions: Record<string, ConnectorSessionBinding>
}

export const PROXY_SESSIONS_FILENAME = 'connector-proxy-sessions.json'

function isValidBinding(value: unknown): value is ConnectorSessionBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.agentId === 'string' && record.agentId.length > 0
    && typeof record.connectorSessionId === 'string' && record.connectorSessionId.length > 0
    && typeof record.cwd === 'string'
    && typeof record.updatedAt === 'string'
    && (record.modelId === undefined || typeof record.modelId === 'string')
    && (record.reasoningEffort === undefined || typeof record.reasoningEffort === 'string')
    && (record.title === undefined || typeof record.title === 'string')
    && (record.name === undefined || typeof record.name === 'string')
  )
}

export class ConnectorProxyStore {
  readonly filePath: string
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly bindings = new Map<string, ConnectorSessionBinding>()

  constructor(homeDir: string, fileName = PROXY_SESSIONS_FILENAME) {
    this.filePath = join(homeDir, fileName)
  }

  async load(): Promise<void> {
    if (this.loaded) return
    if (this.loadPromise) {
      await this.loadPromise
      return
    }
    this.loadPromise = this.readFromDisk().finally(() => {
      this.loaded = true
      this.loadPromise = undefined
    })
    await this.loadPromise
  }

  private async readFromDisk(): Promise<void> {
    let rawText: string
    try {
      rawText = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    const sessions = (parsed as Partial<PersistedProxyStoreFile>).sessions
    if (typeof sessions !== 'object' || sessions === null || Array.isArray(sessions)) return
    this.bindings.clear()
    for (const [dshSessionId, entry] of Object.entries(sessions)) {
      if (dshSessionId && isValidBinding(entry)) {
        this.bindings.set(dshSessionId, { ...entry })
      }
    }
  }

  async get(dshSessionId: string): Promise<ConnectorSessionBinding | undefined> {
    await this.load()
    const entry = this.bindings.get(dshSessionId)
    return entry ? { ...entry } : undefined
  }

  async list(): Promise<Array<{ dshSessionId: string } & ConnectorSessionBinding>> {
    await this.load()
    return [...this.bindings.entries()].map(([dshSessionId, entry]) => ({ dshSessionId, ...entry }))
  }

  async set(dshSessionId: string, binding: Omit<ConnectorSessionBinding, 'updatedAt'> & { updatedAt?: string }): Promise<ConnectorSessionBinding> {
    const modelId = typeof binding.modelId === 'string' && binding.modelId.trim() ? binding.modelId.trim() : undefined
    const reasoningEffort = typeof binding.reasoningEffort === 'string' && binding.reasoningEffort.trim()
      ? binding.reasoningEffort.trim()
      : undefined
    const title = typeof binding.title === 'string' && binding.title.trim() ? binding.title.trim() : undefined
    const name = typeof binding.name === 'string' && binding.name.trim() ? binding.name.trim() : undefined
    const next: ConnectorSessionBinding = {
      agentId: binding.agentId,
      connectorSessionId: binding.connectorSessionId,
      cwd: binding.cwd,
      updatedAt: binding.updatedAt ?? new Date().toISOString(),
      ...(modelId ? { modelId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(title ? { title } : {}),
      ...(name ? { name } : {}),
    }
    const op = this.writeQueue.then(async () => {
      await this.load()
      this.bindings.set(dshSessionId, next)
      await this.flushToDisk()
    })
    this.writeQueue = op.catch(() => undefined)
    await op
    return { ...next }
  }

  async delete(dshSessionId: string): Promise<boolean> {
    let existed = false
    const op = this.writeQueue.then(async () => {
      await this.load()
      existed = this.bindings.delete(dshSessionId)
      if (existed) await this.flushToDisk()
    })
    this.writeQueue = op.catch(() => undefined)
    await op
    return existed
  }

  private async flushToDisk(): Promise<void> {
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const payload: PersistedProxyStoreFile = {
      v: 1,
      sessions: Object.fromEntries(
        [...this.bindings.entries()].map(([id, binding]) => [id, binding]),
      ),
    }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      if (process.platform !== 'win32') await chmod(tmpPath, 0o600).catch(() => undefined)
      await rename(tmpPath, this.filePath)
      if (process.platform !== 'win32') await chmod(this.filePath, 0o600).catch(() => undefined)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
  }
}
