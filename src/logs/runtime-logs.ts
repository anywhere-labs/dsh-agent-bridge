/**
 * Unified runtime log journal (`plugin` + `bridge` + `connector`).
 * - Persists `plugin` and `bridge` logs in rotating NDJSON segments (`bridge-NNNNNN.ndjson`, 2 MiB x 5, 7-day retention).
 * - Incrementally tails `connector-v3`'s read-only NDJSON segments (`connector-NNNNNN.ndjson`) on read.
 * - Maintains a single strictly monotonic safe-integer `seq` for cursor pagination (`beforeSeq`/`afterSeq`).
 */
import { appendFile, chmod, mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Log } from '../host/log.js'
import type {
  RuntimeLogEntry, RuntimeLogLevel, RuntimeLogOutcome, RuntimeLogPage, RuntimeLogQuery, RuntimeLogSource,
} from '../management-contract.js'
import { errorDetails, redactFields, sanitizeLogLine } from './sanitize.js'

export const MAX_RUNTIME_ENTRIES = 10_000
export const DEFAULT_RUNTIME_PAGE_SIZE = 200
export const MAX_RUNTIME_PAGE_SIZE = 500
export const DEFAULT_MAX_SEGMENT_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_SEGMENTS = 5
export const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_PENDING_WRITES = 512

export const LEVEL_RANK: Record<RuntimeLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

const BRIDGE_SEGMENT_RE = /^bridge-(\d{6})\.ndjson$/u
const CONNECTOR_SEGMENT_RE = /^connector-(\d{6})\.ndjson$/u
const DOTTED_EVENT_RE = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+/u
const VALID_QUERY_PARAMS = new Set(['source', 'minLevel', 'beforeSeq', 'afterSeq', 'limit'])

interface RawNdjsonRecord {
  seq?: unknown
  ts?: unknown
  level?: unknown
  source?: unknown
  name?: unknown
  message?: unknown
  fields?: unknown
  details?: unknown
  exception?: unknown
}

interface SegmentInfo {
  index: number
  filePath: string
}

interface PendingLocalEntry {
  time: string
  source: 'plugin' | 'bridge'
  level: RuntimeLogLevel
  name: string
  message: string
  details: string | null
  exception: string | null
  method?: string
  outcome: RuntimeLogOutcome
  fields?: Record<string, unknown>
}

export interface RuntimeLogStoreOptions {
  logsDir: string
  connectorLogsDir?: string
  isConnectorAvailable?: () => boolean
  maxSegmentBytes?: number
  maxSegments?: number
  maxEntryBytes?: number
  maxEntries?: number
  retentionMs?: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function normalizeLogLevel(rawLevel: string): RuntimeLogLevel {
  const lower = rawLevel.toLowerCase()
  if (lower === 'warning' || lower === 'warn') return 'warn'
  if (lower === 'error' || lower === 'critical') return 'error'
  if (lower === 'debug' || lower === 'trace') return 'debug'
  return 'info'
}

export function parseStructuredEntry(raw: {
  level: string
  message: string
  details?: string | null
  fields?: Record<string, unknown>
}): {
  level: RuntimeLogLevel
  method?: string
  outcome: RuntimeLogOutcome
  details: string | null
} {
  const level = normalizeLogLevel(raw.level)
  const message = raw.message
  const eventMatch = DOTTED_EVENT_RE.exec(message)
  const eventName = eventMatch?.[0] ?? ''

  let parsed: Record<string, unknown> | undefined = raw.fields ? { ...raw.fields } : undefined
  if (raw.details) {
    try {
      const obj = asRecord(JSON.parse(raw.details))
      if (obj) parsed = { ...(parsed ?? {}), ...obj }
    } catch { /* unstructured details */ }
  }
  if (eventName) {
    const tail = message.slice(eventName.length).trim()
    if (tail.startsWith('{')) {
      try {
        const obj = asRecord(JSON.parse(tail))
        if (obj) parsed = { ...(parsed ?? {}), ...obj }
      } catch { /* unstructured tail */ }
    }
  }

  const parsedMethod = typeof parsed?.method === 'string' && parsed.method ? parsed.method : undefined
  const method = parsedMethod ?? (eventName ? eventName.replace(/\.(started|completed|failed)$/u, '') : undefined)

  let outcome: RuntimeLogOutcome
  if (
    level === 'error'
    || eventName.endsWith('.failed')
    || eventName.endsWith('_failed')
    || eventName === 'rpc.rejected'
    || parsed?.outcome === 'failure'
  ) {
    outcome = 'failure'
  } else if (eventName.endsWith('.started') || parsed?.outcome === 'pending') {
    outcome = 'pending'
  } else if (
    eventName.endsWith('.completed')
    || eventName === 'bridge.listening'
    || eventName === 'bridge.connected'
    || eventName === 'connector.ready'
    || eventName === 'connector.connected'
    || parsed?.outcome === 'success'
  ) {
    outcome = 'success'
  } else {
    outcome = 'info'
  }

  const details = parsed && Object.keys(parsed).length > 0
    ? JSON.stringify(parsed, null, 2)
    : (raw.details && raw.details !== '{}' ? raw.details : null)

  return {
    level,
    ...(method ? { method } : {}),
    outcome,
    details,
  }
}

export function validateRuntimeLogQuery(query?: RuntimeLogQuery): {
  source: RuntimeLogSource | null
  minLevel: RuntimeLogLevel | null
  beforeSeq: number | null
  afterSeq: number | null
  limit: number
} {
  const sourceRaw = query?.source ?? null
  if (sourceRaw !== null && sourceRaw !== 'plugin' && sourceRaw !== 'bridge' && sourceRaw !== 'connector') {
    throw new Error('运行日志查询参数无效。')
  }

  const levelRaw = query?.minLevel ?? null
  if (levelRaw !== null && levelRaw !== 'debug' && levelRaw !== 'info' && levelRaw !== 'warn' && levelRaw !== 'error') {
    throw new Error('运行日志查询参数无效。')
  }

  const beforeSeq = query?.beforeSeq ?? null
  if (beforeSeq !== null && (typeof beforeSeq !== 'number' || !Number.isSafeInteger(beforeSeq) || beforeSeq <= 0)) {
    throw new Error('运行日志查询参数无效。')
  }

  const afterSeq = query?.afterSeq ?? null
  if (afterSeq !== null && (typeof afterSeq !== 'number' || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
    throw new Error('运行日志查询参数无效。')
  }

  if (beforeSeq !== null && afterSeq !== null) {
    throw new Error('运行日志查询参数无效。')
  }

  let limit = DEFAULT_RUNTIME_PAGE_SIZE
  if (query?.limit !== undefined) {
    if (typeof query.limit !== 'number' || !Number.isSafeInteger(query.limit) || query.limit < 1) {
      throw new Error('运行日志查询参数无效。')
    }
    limit = Math.min(MAX_RUNTIME_PAGE_SIZE, query.limit)
  }

  return {
    source: sourceRaw,
    minLevel: levelRaw,
    beforeSeq,
    afterSeq,
    limit,
  }
}

export function parseRuntimeLogQueryParams(searchParams: URLSearchParams): RuntimeLogQuery {
  for (const key of searchParams.keys()) {
    if (!VALID_QUERY_PARAMS.has(key)) {
      throw new Error('运行日志查询参数无效。')
    }
  }
  const sourceParam = searchParams.get('source')
  const minLevelParam = searchParams.get('minLevel')
  const beforeParam = searchParams.get('beforeSeq')
  const afterParam = searchParams.get('afterSeq')
  const limitParam = searchParams.get('limit')

  const parseIntParam = (value: string | null): number | null => {
    if (value === null || value === '') return null
    if (!/^\d+$/u.test(value)) throw new Error('运行日志查询参数无效。')
    return Number(value)
  }

  const query: RuntimeLogQuery = {
    source: sourceParam === '' || sourceParam === null ? null : sourceParam as RuntimeLogSource,
    minLevel: minLevelParam === '' || minLevelParam === null ? null : minLevelParam as RuntimeLogLevel,
    beforeSeq: parseIntParam(beforeParam),
    afterSeq: parseIntParam(afterParam),
  }
  if (limitParam !== null && limitParam !== '') {
    query.limit = parseIntParam(limitParam) ?? -1
  }
  validateRuntimeLogQuery(query)
  return query
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  const suffix = '…[truncated]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (maxBytes <= suffixBytes) {
    return buf.subarray(0, Math.max(0, maxBytes)).toString('utf8')
  }
  let end = maxBytes - suffixBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return `${buf.subarray(0, end).toString('utf8')}${suffix}`
}

function formatBridgeSegmentName(index: number): string {
  return `bridge-${String(index).padStart(6, '0')}.ndjson`
}

async function listSegments(dir: string, pattern: RegExp): Promise<SegmentInfo[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const segments: SegmentInfo[] = []
  for (const name of names) {
    const match = pattern.exec(name)
    if (!match) continue
    segments.push({ index: Number(match[1]), filePath: join(dir, name) })
  }
  segments.sort((a, b) => a.index - b.index)
  return segments
}

async function readCompleteLinesFromOffset(filePath: string, offset: number): Promise<{
  lines: string[]
  nextOffset: number
  fileSize: number
}> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    if (info.size <= offset) {
      return { lines: [], nextOffset: offset, fileSize: info.size }
    }
    const byteLength = info.size - offset
    const buffer = Buffer.allocUnsafe(byteLength)
    let totalRead = 0
    while (totalRead < byteLength) {
      const { bytesRead } = await handle.read(buffer, totalRead, byteLength - totalRead, offset + totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
    const slice = buffer.subarray(0, totalRead)
    const lastNewline = slice.lastIndexOf(0x0a)
    if (lastNewline < 0) {
      return { lines: [], nextOffset: offset, fileSize: info.size }
    }
    const text = slice.subarray(0, lastNewline).toString('utf8')
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
    return {
      lines,
      nextOffset: offset + lastNewline + 1,
      fileSize: info.size,
    }
  } finally {
    await handle.close()
  }
}

export class RuntimeLogStore {
  readonly logsDir: string
  readonly connectorLogsDir: string | undefined
  private readonly isConnectorAvailable: (() => boolean) | undefined
  private readonly maxSegmentBytes: number
  private readonly maxSegments: number
  private readonly maxEntryBytes: number
  private readonly maxEntries: number
  private readonly retentionMs: number

  private secrets: string[] = []
  private entries: RuntimeLogEntry[] = []
  private nextSeq = 0

  private initialized = false
  private initPromise: Promise<void> | undefined
  private pendingInitialLocal: PendingLocalEntry[] = []
  private writeChain: Promise<void> = Promise.resolve()
  private pendingWriteCount = 0
  private droppedWrites = 0

  private currentSegmentIndex = 1
  private currentSegmentSize = 0
  private localDirReady = false

  private connectorSyncPromise: Promise<void> | undefined
  private connectorHasFiles = false
  private connectorSegmentIndex: number | null = null
  private connectorByteOffset = 0
  private lastConnectorRawSeq = 0

  constructor(options: RuntimeLogStoreOptions) {
    this.logsDir = options.logsDir
    this.connectorLogsDir = options.connectorLogsDir
    this.isConnectorAvailable = options.isConnectorAvailable
    this.maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES
    this.maxSegments = options.maxSegments ?? DEFAULT_MAX_SEGMENTS
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
    this.maxEntries = options.maxEntries ?? MAX_RUNTIME_ENTRIES
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
  }

  addSecret(secret: string): void {
    if (!secret || this.secrets.includes(secret)) return
    this.secrets = [...this.secrets, secret]
  }

  private inferLogMeta(
    defaultSource: 'plugin' | 'bridge',
    defaultName: string,
    message: string,
  ): { source: 'plugin' | 'bridge'; name: string } {
    if (message.startsWith('agent-bridge/aap:')) {
      return { source: defaultSource, name: 'dsh-bridge.aap' }
    }
    if (message.startsWith('agent-bridge rpc:')) {
      return { source: defaultSource, name: 'dsh-bridge.rpc' }
    }
    return { source: defaultSource, name: defaultName }
  }

  createLog(source: 'plugin' | 'bridge', baseLog: Log, defaultName?: string): Log {
    const fallbackName = defaultName ?? (source === 'plugin' ? 'dsh-plugin' : 'dsh-bridge')
    const emit = (level: RuntimeLogLevel) => (message: string, error?: unknown) => {
      baseLog[level](message, error)
      const meta = this.inferLogMeta(source, fallbackName, message)
      this.record({
        source: meta.source,
        level,
        name: meta.name,
        message,
        ...(error !== undefined ? { error } : {}),
      })
    }
    return {
      debug: emit('debug'),
      info: emit('info'),
      warn: emit('warn'),
      error: emit('error'),
    }
  }

  record(input: {
    source: 'plugin' | 'bridge'
    level: RuntimeLogLevel
    name: string
    message: string
    fields?: Record<string, unknown>
    error?: unknown
  }): void {
    const time = new Date().toISOString()
    const cleanMessage = sanitizeLogLine(input.message, this.secrets)
    const rawFields: Record<string, unknown> = {
      ...(input.fields ? redactFields(input.fields, this.secrets) as Record<string, unknown> : {}),
      ...(input.error !== undefined ? errorDetails(input.error, 0, this.secrets) : {}),
    }
    const hasFields = Object.keys(rawFields).length > 0
    const parsed = parseStructuredEntry({
      level: input.level,
      message: cleanMessage,
      ...(hasFields ? { fields: rawFields } : {}),
    })
    const safeName = sanitizeLogLine(input.name, this.secrets)
    const pendingEntry: PendingLocalEntry = {
      time,
      source: input.source,
      level: parsed.level,
      name: safeName,
      message: cleanMessage,
      details: parsed.details,
      exception: null,
      ...(parsed.method ? { method: parsed.method } : {}),
      outcome: parsed.outcome,
      ...(hasFields ? { fields: rawFields } : {}),
    }

    if (!this.initialized) {
      if (this.pendingInitialLocal.length >= MAX_PENDING_WRITES) {
        this.droppedWrites += 1
        return
      }
      this.pendingInitialLocal.push(pendingEntry)
      return
    }

    if (this.droppedWrites > 0 && this.pendingWriteCount < MAX_PENDING_WRITES) {
      const dropped = this.droppedWrites
      this.droppedWrites = 0
      this.appendInitializedLocal({
        time,
        source: 'plugin',
        level: 'warn',
        name: 'dsh-plugin',
        message: 'diagnostics.dropped',
        details: JSON.stringify({ droppedLogEntries: dropped }, null, 2),
        exception: null,
        method: 'diagnostics.dropped',
        outcome: 'info',
        fields: { droppedLogEntries: dropped },
      })
    }

    this.appendInitializedLocal(pendingEntry)
  }

  private appendInitializedLocal(pendingEntry: PendingLocalEntry): void {
    const seq = ++this.nextSeq
    const entry: RuntimeLogEntry = {
      seq,
      time: pendingEntry.time,
      source: pendingEntry.source,
      level: pendingEntry.level,
      name: pendingEntry.name,
      message: pendingEntry.message,
      details: pendingEntry.details,
      exception: pendingEntry.exception,
      ...(pendingEntry.method ? { method: pendingEntry.method } : {}),
      outcome: pendingEntry.outcome,
    }
    this.entries.push(entry)
    this.trimEntries()

    if (this.pendingWriteCount >= MAX_PENDING_WRITES) {
      this.droppedWrites += 1
      return
    }
    this.pendingWriteCount += 1
    this.writeChain = this.writeChain
      .then(() => this.persistRecord({
        seq,
        ts: pendingEntry.time,
        source: pendingEntry.source,
        level: pendingEntry.level,
        name: pendingEntry.name,
        message: pendingEntry.message,
        ...(pendingEntry.fields ? { fields: pendingEntry.fields } : {}),
      }))
      .catch(() => undefined)
      .finally(() => { this.pendingWriteCount -= 1 })
  }

  private trimEntries(): void {
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
  }

  private formatBoundedNdjsonLine(record: {
    seq: number
    ts: string
    source: 'plugin' | 'bridge'
    level: RuntimeLogLevel
    name: string
    message: string
    fields?: Record<string, unknown>
  }): string {
    let payload: Record<string, unknown> = {
      seq: record.seq,
      ts: record.ts,
      source: record.source,
      level: record.level,
      name: record.name,
      message: record.message,
      ...(record.fields && Object.keys(record.fields).length > 0 ? { fields: record.fields } : {}),
    }
    let line = `${JSON.stringify(payload)}\n`
    if (Buffer.byteLength(line, 'utf8') <= this.maxEntryBytes) return line

    payload = {
      seq: record.seq,
      ts: record.ts,
      source: record.source,
      level: record.level,
      name: record.name,
      message: record.message,
      ...(record.fields ? { fields: { truncated: true } } : {}),
    }
    line = `${JSON.stringify(payload)}\n`
    if (Buffer.byteLength(line, 'utf8') <= this.maxEntryBytes) return line

    const emptyBytes = Buffer.byteLength(`${JSON.stringify({ ...payload, message: '' })}\n`, 'utf8')
    let budget = Math.max(0, this.maxEntryBytes - emptyBytes)
    payload = { ...payload, message: truncateUtf8(record.message, budget) }
    line = `${JSON.stringify(payload)}\n`
    while (Buffer.byteLength(line, 'utf8') > this.maxEntryBytes && budget > 0) {
      budget = Math.max(0, budget - Math.max(16, Buffer.byteLength(line, 'utf8') - this.maxEntryBytes))
      payload = { ...payload, message: truncateUtf8(record.message, budget) }
      line = `${JSON.stringify(payload)}\n`
    }
    return line
  }

  private async ensureLocalDir(): Promise<void> {
    if (this.localDirReady) return
    await mkdir(this.logsDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(this.logsDir, 0o700).catch(() => undefined)
    }
    this.localDirReady = true
  }

  private async persistRecord(record: {
    seq: number
    ts: string
    source: 'plugin' | 'bridge'
    level: RuntimeLogLevel
    name: string
    message: string
    fields?: Record<string, unknown>
  }): Promise<void> {
    await this.ensureLocalDir()
    const line = this.formatBoundedNdjsonLine(record)
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (this.currentSegmentSize > 0 && this.currentSegmentSize + lineBytes > this.maxSegmentBytes) {
      this.currentSegmentIndex += 1
      this.currentSegmentSize = 0
    }
    const segPath = join(this.logsDir, formatBridgeSegmentName(this.currentSegmentIndex))
    const existed = await stat(segPath).then(() => true, () => false)
    await appendFile(segPath, line, { encoding: 'utf8', mode: 0o600 })
    if (!existed) {
      if (process.platform !== 'win32') {
        await chmod(segPath, 0o600).catch(() => undefined)
      }
      await this.pruneBridgeSegments()
    }
    this.currentSegmentSize += lineBytes
  }

  private async pruneBridgeSegments(): Promise<void> {
    const segments = await listSegments(this.logsDir, BRIDGE_SEGMENT_RE)
    while (segments.length > this.maxSegments) {
      const oldest = segments.shift()!
      await unlink(oldest.filePath).catch(() => undefined)
    }
  }

  private parseConnectorRecord(line: string): { rawSeq: number; entry: Omit<RuntimeLogEntry, 'seq'> } | undefined {
    let raw: RawNdjsonRecord
    try {
      raw = JSON.parse(line) as RawNdjsonRecord
    } catch {
      return undefined
    }
    if (
      typeof raw.seq !== 'number'
      || !Number.isSafeInteger(raw.seq)
      || typeof raw.ts !== 'string'
      || typeof raw.level !== 'string'
      || typeof raw.source !== 'string'
      || typeof raw.message !== 'string'
    ) {
      return undefined
    }
    const cleanMessage = sanitizeLogLine(raw.message, this.secrets)
    const rawFields = asRecord(raw.fields)
    const cleanFields = rawFields ? redactFields(rawFields, this.secrets) as Record<string, unknown> : undefined
    const parsed = parseStructuredEntry({
      level: raw.level,
      message: cleanMessage,
      ...(cleanFields ? { fields: cleanFields } : {}),
    })
    return {
      rawSeq: raw.seq,
      entry: {
        time: raw.ts,
        source: 'connector',
        level: parsed.level,
        name: sanitizeLogLine(raw.source, this.secrets),
        message: cleanMessage,
        details: parsed.details,
        exception: null,
        ...(parsed.method ? { method: parsed.method } : {}),
        outcome: parsed.outcome,
      },
    }
  }

  private parseBridgeRecord(line: string): { rawSeq: number; entry: Omit<RuntimeLogEntry, 'seq'> } | undefined {
    let raw: RawNdjsonRecord
    try {
      raw = JSON.parse(line) as RawNdjsonRecord
    } catch {
      return undefined
    }
    if (
      typeof raw.seq !== 'number'
      || !Number.isSafeInteger(raw.seq)
      || typeof raw.ts !== 'string'
      || typeof raw.level !== 'string'
      || typeof raw.message !== 'string'
    ) {
      return undefined
    }
    const source: 'plugin' | 'bridge' = raw.source === 'plugin' || raw.name === 'dsh-plugin' ? 'plugin' : 'bridge'
    const cleanMessage = sanitizeLogLine(raw.message, this.secrets)
    const rawFields = asRecord(raw.fields)
    const cleanFields = rawFields ? redactFields(rawFields, this.secrets) as Record<string, unknown> : undefined
    const cleanDetails = typeof raw.details === 'string' ? sanitizeLogLine(raw.details, this.secrets) : null
    const cleanException = typeof raw.exception === 'string' ? sanitizeLogLine(raw.exception, this.secrets) : null
    const parsed = parseStructuredEntry({
      level: raw.level,
      message: cleanMessage,
      details: cleanDetails,
      ...(cleanFields ? { fields: cleanFields } : {}),
    })
    return {
      rawSeq: raw.seq,
      entry: {
        time: raw.ts,
        source,
        level: parsed.level,
        name: typeof raw.name === 'string' ? sanitizeLogLine(raw.name, this.secrets) : (source === 'plugin' ? 'dsh-plugin' : 'dsh-bridge'),
        message: cleanMessage,
        details: parsed.details,
        exception: cleanException,
        ...(parsed.method ? { method: parsed.method } : {}),
        outcome: parsed.outcome,
      },
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return
    this.initPromise ??= this.initializeInternal()
    await this.initPromise
  }

  private async initializeInternal(): Promise<void> {
    const cutoffMs = Date.now() - this.retentionMs
    const combined: Array<{
      timeMs: number
      originRank: number
      rawSeq: number
      entry: Omit<RuntimeLogEntry, 'seq'>
      pending?: PendingLocalEntry
    }> = []

    // 1. Load & prune persisted bridge segments
    const bridgeSegments = await listSegments(this.logsDir, BRIDGE_SEGMENT_RE)
    while (bridgeSegments.length > this.maxSegments) {
      const oldest = bridgeSegments.shift()!
      await unlink(oldest.filePath).catch(() => undefined)
    }
    const survivingBridgeSegments: SegmentInfo[] = []
    for (const seg of bridgeSegments) {
      const info = await stat(seg.filePath).catch(() => undefined)
      if (info && info.mtimeMs < cutoffMs && seg !== bridgeSegments.at(-1)) {
        await unlink(seg.filePath).catch(() => undefined)
        continue
      }
      survivingBridgeSegments.push(seg)
    }
    if (survivingBridgeSegments.length > 0) {
      const latest = survivingBridgeSegments.at(-1)!
      this.currentSegmentIndex = latest.index
      this.currentSegmentSize = await stat(latest.filePath).then(s => s.size, () => 0)
      for (const seg of survivingBridgeSegments) {
        const text = await readFile(seg.filePath, 'utf8').catch(() => '')
        for (const rawLine of text.split('\n')) {
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          const parsed = this.parseBridgeRecord(trimmed)
          if (!parsed) continue
          const timeMs = Date.parse(parsed.entry.time) || 0
          if (timeMs > 0 && timeMs < cutoffMs) continue
          combined.push({ timeMs, originRank: 0, rawSeq: parsed.rawSeq, entry: parsed.entry })
        }
      }
    }

    // 2. Load initial connector segments (read-only)
    if (this.connectorLogsDir) {
      const connectorSegments = await listSegments(this.connectorLogsDir, CONNECTOR_SEGMENT_RE)
      this.connectorHasFiles = connectorSegments.length > 0
      for (let i = 0; i < connectorSegments.length; i += 1) {
        const seg = connectorSegments[i]!
        const isLast = i === connectorSegments.length - 1
        if (isLast) {
          const readRes = await readCompleteLinesFromOffset(seg.filePath, 0).catch(() => ({
            lines: [] as string[],
            nextOffset: 0,
            fileSize: 0,
          }))
          this.connectorSegmentIndex = seg.index
          this.connectorByteOffset = readRes.nextOffset
          for (const line of readRes.lines) {
            const parsed = this.parseConnectorRecord(line)
            if (!parsed) continue
            this.lastConnectorRawSeq = Math.max(this.lastConnectorRawSeq, parsed.rawSeq)
            const timeMs = Date.parse(parsed.entry.time) || 0
            if (timeMs > 0 && timeMs < cutoffMs) continue
            combined.push({ timeMs, originRank: 1, rawSeq: parsed.rawSeq, entry: parsed.entry })
          }
        } else {
          const text = await readFile(seg.filePath, 'utf8').catch(() => '')
          for (const rawLine of text.split('\n')) {
            const trimmed = rawLine.trim()
            if (!trimmed) continue
            const parsed = this.parseConnectorRecord(trimmed)
            if (!parsed) continue
            this.lastConnectorRawSeq = Math.max(this.lastConnectorRawSeq, parsed.rawSeq)
            const timeMs = Date.parse(parsed.entry.time) || 0
            if (timeMs > 0 && timeMs < cutoffMs) continue
            combined.push({ timeMs, originRank: 1, rawSeq: parsed.rawSeq, entry: parsed.entry })
          }
        }
      }
    }

    const queued = this.pendingInitialLocal.splice(0)
    if (this.droppedWrites > 0) {
      const dropped = this.droppedWrites
      this.droppedWrites = 0
      queued.unshift({
        time: new Date().toISOString(),
        source: 'plugin',
        level: 'warn',
        name: 'dsh-plugin',
        message: 'diagnostics.dropped',
        details: JSON.stringify({ droppedLogEntries: dropped }, null, 2),
        exception: null,
        method: 'diagnostics.dropped',
        outcome: 'info',
        fields: { droppedLogEntries: dropped },
      })
    }
    for (let i = 0; i < queued.length; i += 1) {
      const entry = queued[i]!
      combined.push({
        timeMs: Date.parse(entry.time) || 0,
        originRank: 2,
        rawSeq: i,
        entry: {
          time: entry.time,
          source: entry.source,
          level: entry.level,
          name: entry.name,
          message: entry.message,
          details: entry.details,
          exception: entry.exception,
          ...(entry.method ? { method: entry.method } : {}),
          outcome: entry.outcome,
        },
        pending: entry,
      })
    }

    combined.sort((a, b) => a.timeMs - b.timeMs || a.originRank - b.originRank || a.rawSeq - b.rawSeq)
    const boundedHistory = combined.slice(-this.maxEntries)
    this.initialized = true

    for (const item of boundedHistory) {
      if (item.pending) {
        this.appendInitializedLocal(item.pending)
      } else {
        this.entries.push({ seq: ++this.nextSeq, ...item.entry })
      }
    }
    this.trimEntries()
  }

  private async syncConnectorLogs(): Promise<void> {
    if (!this.connectorLogsDir) return
    if (this.connectorSyncPromise) {
      await this.connectorSyncPromise
      return
    }
    this.connectorSyncPromise = this.syncConnectorLogsInternal().finally(() => {
      this.connectorSyncPromise = undefined
    })
    await this.connectorSyncPromise
  }

  private async syncConnectorLogsInternal(): Promise<void> {
    if (!this.connectorLogsDir) return
    const segments = await listSegments(this.connectorLogsDir, CONNECTOR_SEGMENT_RE)
    if (segments.length === 0) {
      this.connectorHasFiles = false
      this.connectorSegmentIndex = null
      this.connectorByteOffset = 0
      return
    }
    this.connectorHasFiles = true

    const trackedSeg = this.connectorSegmentIndex !== null
      ? segments.find(seg => seg.index === this.connectorSegmentIndex)
      : undefined
    const trackedInfo = trackedSeg ? await stat(trackedSeg.filePath).catch(() => undefined) : undefined

    if (trackedSeg && trackedInfo && trackedInfo.size >= this.connectorByteOffset) {
      if (trackedInfo.size === this.connectorByteOffset && segments.at(-1)?.index === trackedSeg.index) {
        return
      }
      const startIndex = segments.indexOf(trackedSeg)
      for (let i = startIndex; i < segments.length; i += 1) {
        const seg = segments[i]!
        const offset = i === startIndex ? this.connectorByteOffset : 0
        const readRes = await readCompleteLinesFromOffset(seg.filePath, offset).catch(() => undefined)
        if (!readRes) continue
        this.connectorSegmentIndex = seg.index
        this.connectorByteOffset = readRes.nextOffset
        for (const line of readRes.lines) {
          const parsed = this.parseConnectorRecord(line)
          if (!parsed || parsed.rawSeq <= this.lastConnectorRawSeq) continue
          this.lastConnectorRawSeq = parsed.rawSeq
          this.entries.push({ seq: ++this.nextSeq, ...parsed.entry })
        }
      }
      this.trimEntries()
      return
    }

    // Tracked file disappeared (rotated past cursor) or shrank (reset): rescan surviving segments safely.
    const cutoffMs = Date.now() - this.retentionMs
    const candidateRecords: Array<{ rawSeq: number; entry: Omit<RuntimeLogEntry, 'seq'> }> = []
    let maxSeenSeq = 0
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!
      const readRes = await readCompleteLinesFromOffset(seg.filePath, 0).catch(() => undefined)
      if (!readRes) continue
      if (i === segments.length - 1) {
        this.connectorSegmentIndex = seg.index
        this.connectorByteOffset = readRes.nextOffset
      }
      for (const line of readRes.lines) {
        const parsed = this.parseConnectorRecord(line)
        if (!parsed) continue
        maxSeenSeq = Math.max(maxSeenSeq, parsed.rawSeq)
        const timeMs = Date.parse(parsed.entry.time) || 0
        if (timeMs > 0 && timeMs < cutoffMs) continue
        candidateRecords.push(parsed)
      }
    }
    const seqCutoff = maxSeenSeq > 0 && maxSeenSeq < this.lastConnectorRawSeq ? 0 : this.lastConnectorRawSeq
    if (seqCutoff === 0 && maxSeenSeq > 0) {
      this.lastConnectorRawSeq = 0
    }
    for (const item of candidateRecords) {
      if (item.rawSeq <= seqCutoff) continue
      this.lastConnectorRawSeq = Math.max(this.lastConnectorRawSeq, item.rawSeq)
      this.entries.push({ seq: ++this.nextSeq, ...item.entry })
    }
    this.trimEntries()
  }

  async read(query?: RuntimeLogQuery): Promise<RuntimeLogPage> {
    const normalized = validateRuntimeLogQuery(query)
    await this.ensureInitialized()
    await this.syncConnectorLogs()

    const filtered = this.entries.filter(entry => {
      if (normalized.source !== null && entry.source !== normalized.source) return false
      if (normalized.minLevel !== null && LEVEL_RANK[entry.level] < LEVEL_RANK[normalized.minLevel]) return false
      return true
    })

    let items: RuntimeLogEntry[]
    let hasMoreBefore: boolean
    let hasMoreAfter: boolean

    if (normalized.afterSeq !== null) {
      const afterSeq = normalized.afterSeq
      const matching = filtered.filter(entry => entry.seq > afterSeq)
      items = matching.slice(0, normalized.limit)
      hasMoreAfter = matching.length > normalized.limit
      hasMoreBefore = filtered.some(entry => entry.seq <= afterSeq)
    } else if (normalized.beforeSeq !== null) {
      const beforeSeq = normalized.beforeSeq
      const matching = filtered.filter(entry => entry.seq < beforeSeq)
      items = matching.slice(-normalized.limit)
      hasMoreBefore = matching.length > normalized.limit
      hasMoreAfter = filtered.some(entry => entry.seq >= beforeSeq)
    } else {
      items = filtered.slice(-normalized.limit)
      hasMoreBefore = filtered.length > normalized.limit
      hasMoreAfter = false
    }

    const available = normalized.source === 'connector'
      ? (this.connectorHasFiles || Boolean(this.isConnectorAvailable?.()) || this.entries.some(entry => entry.source === 'connector'))
      : true

    return {
      available,
      items,
      firstSeq: items[0]?.seq ?? null,
      lastSeq: items.at(-1)?.seq ?? null,
      total: filtered.length,
      hasMoreBefore,
      hasMoreAfter,
      logsPath: normalized.source === 'connector' ? (this.connectorLogsDir ?? null) : this.logsDir,
      updatedAt: new Date().toISOString(),
    }
  }

  async flush(): Promise<void> {
    await this.ensureInitialized()
    await this.writeChain
  }
}
