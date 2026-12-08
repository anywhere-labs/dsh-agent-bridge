/** Persisted pre-startup Connector bootstrap/stderr journal (`connector-output.json`). */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConnectorLogEntry, ConnectorLogPage, ConnectorLogQuery } from '../management-contract.js'
import { writePrivateJson } from '../startup-settings.js'
import { sanitizeLogLine } from './sanitize.js'

export const MAX_CONNECTOR_LINES = 10_000
export const CONNECTOR_PAGE_SIZE = 200
export const CONNECTOR_OUTPUT_FILENAME = 'connector-output.json'
const MAX_LINE = 4096

async function entriesAt(directory: string): Promise<ConnectorLogEntry[]> {
  try {
    const raw = JSON.parse(await readFile(join(directory, CONNECTOR_OUTPUT_FILENAME), 'utf8')) as unknown
    if (!Array.isArray(raw)) return []
    return raw
      .filter((entry): entry is ConnectorLogEntry =>
        Boolean(entry)
        && typeof entry === 'object'
        && Number.isSafeInteger((entry as ConnectorLogEntry).id)
        && typeof (entry as ConnectorLogEntry).time === 'string'
        && typeof (entry as ConnectorLogEntry).text === 'string')
      .slice(-MAX_CONNECTOR_LINES)
  } catch {
    return []
  }
}

export async function readConnectorLogs(
  directory: string,
  query: ConnectorLogQuery = {},
): Promise<ConnectorLogPage> {
  if (
    !query
    || typeof query !== 'object'
    || Array.isArray(query)
    || Object.keys(query).some(key => key !== 'before' && key !== 'after')
    || [query.before, query.after].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    || (query.before !== undefined && query.after !== undefined)
  ) {
    throw new Error('Connector 日志分页参数无效。')
  }
  const entries = await entriesAt(directory)
  const candidates = entries.filter(entry =>
    (query.before === undefined || entry.id < query.before)
    && (query.after === undefined || entry.id > query.after))
  return {
    entries: query.after === undefined ? candidates.slice(-CONNECTOR_PAGE_SIZE) : candidates.slice(0, CONNECTOR_PAGE_SIZE),
    hasMore: candidates.length > CONNECTOR_PAGE_SIZE,
    oldestId: entries[0]?.id ?? null,
    newestId: entries.at(-1)?.id ?? null,
  }
}

/** Atomic snapshots retaining up to 10k terminal/bootstrap lines across restarts. */
export class ConnectorBootstrapLogs {
  private entries: ConnectorLogEntry[] = []
  private ready: Promise<void>
  private writes: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private remainder = ''
  private secrets: string[] = []
  private sequence = 0
  private dirty = false

  constructor(private readonly directory: string) {
    this.ready = entriesAt(directory).catch(() => [] as ConnectorLogEntry[]).then(entries => {
      this.entries = entries
      this.sequence = Math.max(Date.now() * 1000, entries.at(-1)?.id ?? 0)
    })
  }

  setSecrets(secrets: readonly string[]): void {
    this.secrets = [...new Set(secrets.filter(Boolean))]
  }

  addSecret(secret: string): void {
    if (!secret || this.secrets.includes(secret)) return
    this.secrets = [...this.secrets, secret]
  }

  async startSession(secrets: readonly string[] = []): Promise<void> {
    await this.flush()
    this.entries = await entriesAt(this.directory).catch(() => [] as ConnectorLogEntry[])
    this.sequence = Math.max(Date.now() * 1000, this.entries.at(-1)?.id ?? 0)
    this.setSecrets(secrets)
  }

  record(event: string): void {
    this.append(`[process] ${event}`)
  }

  output(chunk: string): void {
    this.remainder += chunk
    const lines = this.remainder.split(/\r\n|[\r\n]/u)
    this.remainder = lines.pop() ?? ''
    for (const line of lines) {
      if (line) this.append(line)
    }
    if (this.remainder.length > MAX_LINE * 4) {
      this.remainder = '[overlong output omitted]'
    }
  }

  finish(): void {
    if (this.remainder) this.append(this.remainder)
    this.remainder = ''
  }

  private append(text: string): void {
    const time = new Date().toISOString()
    const safe = sanitizeLogLine(text, this.secrets)
    const line = safe.length > MAX_LINE ? `${safe.slice(0, MAX_LINE)}…` : safe
    this.ready = this.ready.then(() => {
      this.entries.push({ id: ++this.sequence, time, text: line })
      if (this.entries.length > MAX_CONNECTOR_LINES) {
        this.entries.splice(0, this.entries.length - MAX_CONNECTOR_LINES)
      }
      this.dirty = true
    })
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.flush().catch(() => undefined)
      }, 100)
      this.timer.unref()
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    await this.ready
    if (this.dirty) {
      this.writes = this.writes.catch(() => undefined).then(async () => {
        await this.ready
        if (!this.dirty) return
        this.dirty = false
        try {
          await writePrivateJson(this.directory, CONNECTOR_OUTPUT_FILENAME, [...this.entries])
        } catch (error) {
          this.dirty = true
          throw error
        }
      })
    }
    await this.writes
  }
}
