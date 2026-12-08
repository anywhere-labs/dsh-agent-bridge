/**
 * Mirrors external AAP `ToolItem`s into native DSH `tool/call` and `tool/result`
 * cards (`ToolCallView` / `ToolResultView`) via a synthetic non-executing tool
 * (`connector_tool_mirror`). All call-time and result-time presentations are pure
 * functions of the logged args and durable `presentationMeta`, so cold session
 * replay works identically without live state.
 */

import type { ToolItem, ToolKind as AapToolKind } from '@anywhere-labs/aap'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  FileDiff, FileLocation, ReadFileLine, SearchFileMatches,
  ToolCallKind as DshToolKind, ToolCallView, ToolDefinition, ToolResult,
  ToolResultView, WebSource,
} from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { extname } from 'node:path'

export const CONNECTOR_TOOL_MIRROR_NAME = 'connector_tool_mirror'

const MAX_OUTPUT_CHARS = 32_000
const MAX_LINE_CHARS = 500
const MAX_READ_LINES = 200
const MAX_SEARCH_PATHS = 100
const MAX_SEARCH_FILES = 30
const MAX_SEARCH_MATCHES_PER_FILE = 20

export interface ConnectorToolMirrorArgs {
  mirrorId: string
  agentId: string
  toolKind: AapToolKind
  title: string
  command?: string
  description?: string
  cwd?: string
  path?: string
  offset?: number
  locations?: FileLocation[]
  diffs?: FileDiff[]
  rawInput?: JsonValue
}

export interface ConnectorToolMirrorMeta {
  toolKind: AapToolKind
  title: string
  status: 'completed' | 'failed'
  output?: string
  exitCode?: number
  signal?: string
  diffs?: FileDiff[]
  path?: string
  offset?: number
  readLines?: ReadFileLine[]
  totalLines?: number
  lang?: string
  searchPaths?: string[]
  searchFiles?: SearchFileMatches[]
  truncated?: boolean
  total?: number
  webSources?: WebSource[]
  webAnswer?: string
  webUrl?: string
  webStatusCode?: number
}

export interface ConnectorToolMirrorValue {
  status: 'completed' | 'failed'
  summary: string
  meta: ConnectorToolMirrorMeta
}

function clipText(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… (truncated ${text.length - max} chars)`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toJsonValue(value: unknown, depth = 0): JsonValue {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (depth >= 4) return clipText(JSON.stringify(value) ?? String(value), 512)
  if (Array.isArray(value)) {
    return value.slice(0, 50).map(item => toJsonValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    let count = 0
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      if (++count > 40) break
      out[k] = toJsonValue(v, depth + 1)
    }
    return out
  }
  return String(value)
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

function pickNumber(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

function mapLocations(item: ToolItem): FileLocation[] | undefined {
  if (!item.locations || item.locations.length === 0) return undefined
  return item.locations.map(loc => ({
    path: loc.path,
    ...(loc.start_line !== undefined ? { line: loc.start_line } : {}),
  }))
}

function mapDiffs(item: ToolItem): FileDiff[] | undefined {
  if (!item.diffs || item.diffs.length === 0) return undefined
  return item.diffs.map(diff => ({
    path: diff.path,
    oldText: diff.old_text ?? null,
    newText: diff.new_text,
  }))
}

export function mapAapKindToDshKind(kind: AapToolKind): DshToolKind {
  switch (kind) {
    case 'read':
    case 'edit':
    case 'delete':
    case 'search':
    case 'execute':
    case 'fetch':
      return kind
    case 'write':
      return 'edit'
    case 'mcp':
    case 'other':
    default:
      return 'other'
  }
}

function inferLang(path: string | undefined): string | undefined {
  if (!path) return undefined
  const ext = extname(path).replace(/^\./u, '').toLowerCase()
  return ext || undefined
}

function formatRawOutputText(output: unknown): string {
  if (output === undefined || output === null) return ''
  if (typeof output === 'string') return clipText(output)
  if (isRecord(output)) {
    const textField = pickString(output, ['output', 'stdout', 'text', 'content', 'message', 'summary'])
    if (textField) {
      const stderr = typeof output.stderr === 'string' && output.stderr.length > 0 ? `\n[stderr]\n${output.stderr}` : ''
      return clipText(`${textField}${stderr}`)
    }
  }
  try {
    return clipText(JSON.stringify(output, null, 2) ?? String(output))
  } catch {
    return clipText(String(output))
  }
}

/** Build JSON-serializable tool arguments for `connector_tool_mirror` from an AAP `ToolItem`. */
export function aapToolItemToMirrorArgs(
  agentId: string,
  item: ToolItem,
  mirrorId = item.id,
): ConnectorToolMirrorArgs {
  const input = isRecord(item.input) ? item.input : undefined
  const command = item.kind === 'execute'
    ? (input ? pickString(input, ['command', 'cmd', 'script']) : undefined) ?? item.title
    : undefined
  const description = input ? pickString(input, ['description']) : undefined
  const cwd = input ? pickString(input, ['cwd', 'workdir', 'directory']) : undefined
  const locations = mapLocations(item)
  const diffs = mapDiffs(item)
  const path = (input ? pickString(input, ['path', 'file_path', 'filePath', 'target_file', 'targetFile']) : undefined)
    ?? locations?.[0]?.path
    ?? diffs?.[0]?.path
  const offset = input ? pickNumber(input, ['offset', 'start_line', 'startLine']) : undefined
  const rawInput = item.input !== undefined ? toJsonValue(item.input) : undefined

  return {
    mirrorId,
    agentId,
    toolKind: item.kind,
    title: item.title || command || item.kind,
    ...(command !== undefined ? { command } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
  }
}

function parseReadLines(text: string, startOffset = 1): { lines: ReadFileLine[]; totalLines: number } | undefined {
  if (!text) return undefined
  const rawLines = text.split(/\r?\n/u)
  const lines: ReadFileLine[] = []
  let num = Math.max(1, Math.floor(startOffset))
  for (const raw of rawLines.slice(0, MAX_READ_LINES)) {
    const numberedMatch = /^\s*(\d+)[:|\t]\s?(.*)$/u.exec(raw)
    if (numberedMatch) {
      const parsedNum = Number(numberedMatch[1])
      lines.push({
        number: Number.isSafeInteger(parsedNum) && parsedNum > 0 ? parsedNum : num,
        text: (numberedMatch[2] ?? '').slice(0, MAX_LINE_CHARS),
      })
    } else {
      lines.push({ number: num, text: raw.slice(0, MAX_LINE_CHARS) })
    }
    num++
  }
  return { lines, totalLines: rawLines.length }
}

/** Build the canonical `connector_tool_mirror` return value from a settled AAP `ToolItem`. */
export function aapToolItemToMirrorResult(item: ToolItem): ConnectorToolMirrorValue {
  const status: 'completed' | 'failed' = item.status === 'failed' ? 'failed' : 'completed'
  const input = isRecord(item.input) ? item.input : undefined
  const output = isRecord(item.output) ? item.output : undefined
  const locations = mapLocations(item)
  const diffs = mapDiffs(item)
  const path = (input ? pickString(input, ['path', 'file_path', 'filePath', 'target_file', 'targetFile']) : undefined)
    ?? (output ? pickString(output, ['path', 'file_path', 'filePath']) : undefined)
    ?? locations?.[0]?.path
    ?? diffs?.[0]?.path
  const offset = (output ? pickNumber(output, ['offset', 'start_line']) : undefined)
    ?? (input ? pickNumber(input, ['offset', 'start_line']) : undefined)
    ?? 1

  let textOutput = formatRawOutputText(item.output)
  if (!textOutput && diffs?.length) {
    textOutput = diffs.map(d => `Updated ${d.path}`).join('\n')
  }
  if (!textOutput) {
    textOutput = status === 'failed' ? `${item.title} failed` : `${item.title} completed`
  }

  const exitCode = output ? pickNumber(output, ['exitCode', 'exit_code']) : undefined
  const signal = output ? pickString(output, ['signal']) : undefined

  const meta: ConnectorToolMirrorMeta = {
    toolKind: item.kind,
    title: item.title || item.kind,
    status,
    ...(textOutput ? { output: textOutput } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
    ...(path !== undefined ? { path } : {}),
  }

  if (item.kind === 'read' && path) {
    const rawReadText = typeof item.output === 'string'
      ? item.output
      : (output ? pickString(output, ['content', 'text']) : undefined)
    if (rawReadText) {
      const parsed = parseReadLines(rawReadText, offset)
      if (parsed) {
        meta.offset = Math.max(1, Math.floor(offset))
        meta.readLines = parsed.lines
        meta.totalLines = (output ? pickNumber(output, ['totalLines', 'total_lines']) : undefined) ?? parsed.totalLines
        const lang = (output ? pickString(output, ['lang', 'language']) : undefined) ?? inferLang(path)
        if (lang) meta.lang = lang
      }
    }
  } else if (item.kind === 'search' && output) {
    if (Array.isArray(output.paths)) {
      const paths = output.paths.filter((p): p is string => typeof p === 'string')
      meta.searchPaths = paths.slice(0, MAX_SEARCH_PATHS)
      meta.total = pickNumber(output, ['total']) ?? paths.length
      meta.truncated = Boolean(output.truncated) || paths.length > MAX_SEARCH_PATHS
    } else if (Array.isArray(output.files)) {
      const files: SearchFileMatches[] = []
      for (const entry of output.files.slice(0, MAX_SEARCH_FILES)) {
        if (!isRecord(entry) || typeof entry.path !== 'string' || !Array.isArray(entry.matches)) continue
        const matches = entry.matches
          .slice(0, MAX_SEARCH_MATCHES_PER_FILE)
          .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.lineNumber === 'number' && typeof m.line === 'string')
          .map(m => ({ lineNumber: m.lineNumber as number, line: (m.line as string).slice(0, MAX_LINE_CHARS) }))
        files.push({ path: entry.path, matches })
      }
      if (files.length > 0) {
        meta.searchFiles = files
        meta.total = pickNumber(output, ['total']) ?? files.reduce((sum, f) => sum + f.matches.length, 0)
        meta.truncated = Boolean(output.truncated)
      }
    }
  } else if (item.kind === 'fetch') {
    if (output && Array.isArray(output.sources)) {
      const sources: WebSource[] = output.sources
        .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.url === 'string')
        .slice(0, 20)
        .map(s => ({
          url: s.url as string,
          ...(typeof s.title === 'string' ? { title: s.title } : {}),
          ...(typeof s.snippet === 'string' ? { snippet: s.snippet } : {}),
        }))
      if (sources.length > 0) {
        meta.webSources = sources
        meta.truncated = Boolean(output.truncated)
        const answer = pickString(output, ['answer', 'summary'])
        if (answer) meta.webAnswer = answer
      }
    }
    const url = (output ? pickString(output, ['url']) : undefined) ?? (input ? pickString(input, ['url']) : undefined)
    if (url && !meta.webSources) {
      meta.webUrl = url
      const statusCode = output ? pickNumber(output, ['statusCode', 'status_code', 'status']) : undefined
      if (statusCode !== undefined) meta.webStatusCode = statusCode
      meta.truncated = Boolean(output?.truncated) || textOutput.includes('… (truncated ')
    }
  }

  return {
    status,
    summary: textOutput,
    meta,
  }
}

/** Pure pending-state presenter: reconstructs `ToolCallView` solely from `args`. */
export function presentMirrorCall(rawArgs: unknown): ToolCallView | undefined {
  if (!isRecord(rawArgs)) return undefined
  const toolKind = (typeof rawArgs.toolKind === 'string' ? rawArgs.toolKind : 'other') as AapToolKind
  const title = typeof rawArgs.title === 'string' && rawArgs.title.length > 0 ? rawArgs.title : toolKind
  const command = typeof rawArgs.command === 'string' ? rawArgs.command : undefined
  const description = typeof rawArgs.description === 'string' ? rawArgs.description : undefined
  const cwd = typeof rawArgs.cwd === 'string' ? rawArgs.cwd : undefined
  const locations = Array.isArray(rawArgs.locations) ? (rawArgs.locations as FileLocation[]) : undefined
  const diffs = Array.isArray(rawArgs.diffs) ? (rawArgs.diffs as FileDiff[]) : undefined

  if (toolKind === 'execute' && command) {
    return {
      card: 'terminal',
      title: command,
      ...(description ? { description } : (title !== command ? { description: title } : {})),
      ...(cwd ? { cwd } : {}),
    }
  }
  if ((toolKind === 'edit' || toolKind === 'write') && diffs && diffs.length > 0) {
    return {
      card: 'diff',
      title,
      diffs,
      ...(locations && locations.length > 0 ? { locations } : {}),
    }
  }
  return {
    card: 'generic',
    title,
    kind: mapAapKindToDshKind(toolKind),
    ...(rawArgs.rawInput !== undefined ? { rawInput: rawArgs.rawInput } : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
  }
}

/** Pure completed-state presenter: reconstructs `ToolResultView` from `args` and persisted `result.meta`. */
export function presentMirrorResult(rawArgs: unknown, result: ToolResult): ToolResultView | undefined {
  const args = isRecord(rawArgs) ? rawArgs : {}
  const meta = isRecord(result.meta) ? (result.meta as unknown as ConnectorToolMirrorMeta) : undefined
  const toolKind = (meta?.toolKind ?? (typeof args.toolKind === 'string' ? args.toolKind : 'other')) as AapToolKind
  const title = meta?.title ?? (typeof args.title === 'string' ? args.title : undefined)
  const fallbackText = result.content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n')

  if (toolKind === 'execute') {
    const output = meta?.output ?? fallbackText
    return {
      card: 'terminal',
      ...(title ? { title } : {}),
      ...(output ? { output } : {}),
      ...(meta?.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
      ...(meta?.signal !== undefined && meta?.exitCode === undefined ? { signal: meta.signal } : {}),
    }
  }

  const diffs = meta?.diffs ?? (Array.isArray(args.diffs) ? (args.diffs as FileDiff[]) : undefined)
  if ((toolKind === 'edit' || toolKind === 'write') && diffs && diffs.length > 0) {
    return {
      card: 'diff',
      ...(title ? { title } : {}),
      diffs,
    }
  }

  if (toolKind === 'read' && meta?.path && Array.isArray(meta.readLines)) {
    return {
      card: 'read',
      ...(title ? { title } : {}),
      path: meta.path,
      offset: meta.offset ?? 1,
      lines: meta.readLines,
      totalLines: meta.totalLines ?? meta.readLines.length,
      ...(meta.lang ? { lang: meta.lang } : {}),
      ...(result.content.length > 0 ? { content: result.content } : {}),
    }
  }

  if (toolKind === 'search' && meta?.searchFiles && meta.searchFiles.length > 0) {
    return {
      card: 'search',
      shape: 'matches',
      ...(title ? { title } : {}),
      files: meta.searchFiles,
      truncated: Boolean(meta.truncated),
      total: meta.total ?? meta.searchFiles.reduce((acc, f) => acc + f.matches.length, 0),
    }
  }

  if (toolKind === 'search' && meta?.searchPaths) {
    return {
      card: 'search',
      shape: 'paths',
      ...(title ? { title } : {}),
      paths: meta.searchPaths,
      truncated: Boolean(meta.truncated),
      total: meta.total ?? meta.searchPaths.length,
    }
  }

  if (toolKind === 'fetch' && meta?.webSources && meta.webSources.length > 0) {
    return {
      card: 'web',
      kind: 'search',
      ...(title ? { title } : {}),
      sources: meta.webSources,
      ...(meta.webAnswer ? { answer: meta.webAnswer } : {}),
      truncated: Boolean(meta.truncated),
    }
  }

  if (toolKind === 'fetch' && meta?.webUrl) {
    return {
      card: 'web',
      kind: 'fetch',
      ...(title ? { title } : {}),
      url: meta.webUrl,
      statusCode: meta.webStatusCode ?? 200,
      truncated: Boolean(meta.truncated),
    }
  }

  return {
    card: 'generic',
    ...(title ? { title } : {}),
    ...(result.content.length > 0 ? { content: result.content } : {}),
  }
}

interface PendingMirrorWait {
  dshSessionId?: string
  settled: boolean
  value?: ConnectorToolMirrorValue
  error?: Error
  waiters: Array<{
    resolve(value: ConnectorToolMirrorValue): void
    reject(error: Error): void
  }>
}

/** Coordinates live pending mirrored tool executions between `TurnDriver` and `connector_tool_mirror`. */
export class ToolMirrorCoordinator {
  private readonly entries = new Map<string, PendingMirrorWait>()

  register(mirrorId: string, dshSessionId?: string): void {
    if (this.entries.has(mirrorId)) return
    this.entries.set(mirrorId, {
      ...(dshSessionId !== undefined ? { dshSessionId } : {}),
      settled: false,
      waiters: [],
    })
  }

  resolve(mirrorId: string, value: ConnectorToolMirrorValue): void {
    let entry = this.entries.get(mirrorId)
    if (!entry) {
      entry = { settled: true, value, waiters: [] }
      this.entries.set(mirrorId, entry)
      return
    }
    if (entry.settled) return
    entry.settled = true
    entry.value = value
    for (const waiter of entry.waiters.splice(0)) {
      waiter.resolve(value)
    }
  }

  reject(mirrorId: string, error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error))
    let entry = this.entries.get(mirrorId)
    if (!entry) {
      entry = { settled: true, error: err, waiters: [] }
      this.entries.set(mirrorId, entry)
      return
    }
    if (entry.settled) return
    entry.settled = true
    entry.error = err
    for (const waiter of entry.waiters.splice(0)) {
      waiter.reject(err)
    }
  }

  cancelSession(dshSessionId: string, reason = 'External agent turn ended before tool completed'): void {
    for (const [mirrorId, entry] of this.entries) {
      if (entry.dshSessionId !== dshSessionId) continue
      if (!entry.settled) {
        this.resolve(mirrorId, {
          status: 'failed',
          summary: reason,
          meta: {
            toolKind: 'other',
            title: 'External tool interrupted',
            status: 'failed',
            output: reason,
          },
        })
      }
      this.entries.delete(mirrorId)
    }
  }

  clear(mirrorId: string): void {
    this.entries.delete(mirrorId)
  }

  async awaitCompletion(mirrorId: string, signal?: AbortSignal): Promise<ConnectorToolMirrorValue> {
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error('Tool execution aborted'))
    }
    const entry = this.entries.get(mirrorId)
    if (!entry) {
      return {
        status: 'failed',
        summary: `No active mirrored external tool call for "${mirrorId}".`,
        meta: {
          toolKind: 'other',
          title: 'Unavailable external tool call',
          status: 'failed',
        },
      }
    }
    if (entry.settled) {
      this.entries.delete(mirrorId)
      if (entry.error) throw entry.error
      if (entry.value) return entry.value
    }

    return await new Promise<ConnectorToolMirrorValue>((resolve, reject) => {
      const waiter = {
        resolve: (value: ConnectorToolMirrorValue) => {
          cleanup()
          this.entries.delete(mirrorId)
          resolve(value)
        },
        reject: (err: Error) => {
          cleanup()
          this.entries.delete(mirrorId)
          reject(err)
        },
      }
      const onAbort = () => {
        const idx = entry.waiters.indexOf(waiter)
        if (idx !== -1) entry.waiters.splice(idx, 1)
        cleanup()
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Tool execution aborted'))
      }
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      entry.waiters.push(waiter)
    })
  }
}

export function createConnectorToolMirrorDefinition(coordinator: ToolMirrorCoordinator): ToolDefinition {
  return {
    name: CONNECTOR_TOOL_MIRROR_NAME,
    environment: 'independent',
    description: 'Internal display mirror for tool calls executed inside an external Connector-hosted agent.',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        mirrorId: { type: 'string' },
        agentId: { type: 'string' },
        toolKind: {
          type: 'string',
          enum: ['read', 'edit', 'write', 'delete', 'search', 'execute', 'fetch', 'mcp', 'other'],
        },
        title: { type: 'string' },
        command: { type: 'string' },
        description: { type: 'string' },
        cwd: { type: 'string' },
        path: { type: 'string' },
        offset: { type: 'number' },
        locations: {},
        diffs: {},
        rawInput: {},
      },
      required: ['mirrorId', 'agentId', 'toolKind', 'title'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['completed', 'failed'] },
          summary: { type: 'string' },
          meta: {},
        },
        required: ['status', 'summary', 'meta'],
      },
      render: (_args, value) => {
        const summary = isRecord(value) && typeof value.summary === 'string' ? value.summary : ''
        return [{ type: 'text', text: summary }]
      },
      presentationMeta: (_args, value) => (isRecord(value) && value.meta !== undefined ? value.meta : null),
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      if (!isRecord(rawArgs) || typeof rawArgs.mirrorId !== 'string' || !rawArgs.mirrorId) {
        throw new Error(`${CONNECTOR_TOOL_MIRROR_NAME}: missing required string argument "mirrorId"`)
      }
      const value = await coordinator.awaitCompletion(rawArgs.mirrorId, exec.signal)
      return {
        status: value.status,
        summary: value.summary,
        meta: value.meta as unknown as JsonValue,
      }
    },
    presentCall: args => presentMirrorCall(args),
    presentResult: (args, result) => presentMirrorResult(args, result),
  }
}
