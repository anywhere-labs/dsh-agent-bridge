/**
 * Shared pure conversions from DSH runtime data shapes (`ToolCallView`, `ToolResultView`,
 * stream records, `ContentBlock[]`, `todos`) into protocol-neutral or AAP shapes.
 * Keeps `src/aap/` decoupled from `src/acp/` and eliminates duplication with `src/proxy/`.
 */

import type { PlanEntry } from '@agentclientprotocol/sdk'
import type { ContentPart, ToolItem, ToolKind as AapToolKind } from '@anywhere-labs/aap'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import { record, type Fields } from './types.js'

const PLAN_STATUSES = new Set(['pending', 'in_progress', 'completed'])

export type ResolveDshAttachmentPath = (kind: 'image' | 'file', attachment: Fields) => string | undefined

/**
 * Expand compacted active-attempt stream records (`text-chunks`, `reasoning-chunks`, `chunk`)
 * into normalized stream delta chunks; returns `undefined` if any entry has an unknown shape.
 */
export function expandStreamRecords(records: readonly unknown[]): Fields[] | undefined {
  const chunks: Fields[] = []
  for (const raw of records) {
    const item = record(raw)
    switch (item.type) {
      case 'text-chunks':
      case 'reasoning-chunks': {
        if (typeof item.index !== 'number' || !Array.isArray(item.texts)) return undefined
        const type = item.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta'
        for (const text of item.texts) {
          if (typeof text !== 'string') return undefined
          chunks.push({ type, index: item.index, text })
        }
        break
      }
      case 'tool-call-chunks':
        break
      case 'chunk':
        if (record(item.chunk).type === undefined) return undefined
        chunks.push(record(item.chunk))
        break
      default:
        return undefined
    }
  }
  return chunks
}

export function parseArguments(text: unknown): unknown {
  if (typeof text !== 'string') return text
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export function blockText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks.map((block) => {
    const value = record(block)
    if (value.type === 'text' && typeof value.text === 'string') return value.text
    if (value.type === 'image') return '[图片]'
    if (value.type === 'file') {
      return `[文件 ${typeof record(value.attachment).name === 'string' ? record(value.attachment).name as string : ''}]`
    }
    return ''
  }).filter(Boolean).join('\n')
}

/** DSH `todos` list -> ACP `PlanEntry[]`. */
export function planEntries(todos: unknown): PlanEntry[] {
  if (!Array.isArray(todos)) return []
  const entries: PlanEntry[] = []
  for (const raw of todos) {
    const item = record(raw)
    if (typeof item.content !== 'string' || typeof item.status !== 'string' || !PLAN_STATUSES.has(item.status)) {
      continue
    }
    entries.push({ content: item.content, priority: 'medium', status: item.status as PlanEntry['status'] })
  }
  return entries
}

export function mapDshToolKindToAap(name: string, view: ToolCallView | undefined): AapToolKind {
  const lower = name.toLowerCase()
  if (lower.startsWith('mcp__')) return 'mcp'
  if (view) {
    if (view.card === 'diff') return 'edit'
    if (view.card === 'terminal') return 'execute'
    const kind = record(view).kind
    switch (kind) {
      case 'read': return 'read'
      case 'edit': return 'edit'
      case 'delete': return 'delete'
      case 'execute': return 'execute'
      case 'search': return 'search'
      case 'fetch': return 'fetch'
      default: break
    }
  }
  if (/read|view|cat|list|ls/u.test(lower)) return 'read'
  if (/write|create/u.test(lower)) return 'write'
  if (/edit|patch|replace/u.test(lower)) return 'edit'
  if (/delete|remove|rm/u.test(lower)) return 'delete'
  if (/bash|shell|exec|run|terminal/u.test(lower)) return 'execute'
  if (/search|grep|find|glob/u.test(lower)) return 'search'
  if (/fetch|http|web/u.test(lower)) return 'fetch'
  return 'other'
}

export function dshToolLocationsToAap(view: ToolCallView | undefined): ToolItem['locations'] {
  const raw = record(view).locations
  if (!Array.isArray(raw)) return undefined
  const locations: NonNullable<ToolItem['locations']> = []
  for (const entry of raw) {
    const item = record(entry)
    if (typeof item.path !== 'string' || !item.path) continue
    const line = typeof item.line === 'number' && Number.isInteger(item.line) && item.line > 0 ? item.line : undefined
    locations.push({ path: item.path, ...(line ? { start_line: line } : {}) })
  }
  return locations.length > 0 ? locations : undefined
}

export function dshToolDiffsToAap(view: ToolResultView | ToolCallView | undefined): ToolItem['diffs'] {
  const raw = record(view).diffs
  if (!Array.isArray(raw)) return undefined
  const diffs: NonNullable<ToolItem['diffs']> = []
  for (const entry of raw) {
    const item = record(entry)
    if (typeof item.path !== 'string' || !item.path || typeof item.newText !== 'string') continue
    diffs.push({
      path: item.path,
      ...(typeof item.oldText === 'string' ? { old_text: item.oldText } : {}),
      new_text: item.newText,
    })
  }
  return diffs.length > 0 ? diffs : undefined
}

export function dshBlocksToAapParts(
  blocks: readonly unknown[],
  options?: {
    readonly resolveAttachmentPath?: ResolveDshAttachmentPath | undefined
    readonly coalesceText?: boolean
    readonly fallbackAttachmentPath?: (kind: 'image' | 'file', attachment: Fields) => string | undefined
    readonly onMissingPath?: (kind: 'image' | 'file', attachment: Fields) => ContentPart | undefined
  },
): ContentPart[] {
  const parts: ContentPart[] = []
  const coalesceText = options?.coalesceText ?? true
  let text = ''
  const flush = () => {
    if (text) {
      parts.push({ type: 'text', text })
      text = ''
    }
  }

  for (const raw of blocks) {
    const block = record(raw)
    if (block.type === 'text' && typeof block.text === 'string') {
      if (coalesceText) {
        text += block.text
      } else if (block.text) {
        parts.push({ type: 'text', text: block.text })
      }
    } else if (block.type === 'image' || block.type === 'file') {
      if (coalesceText) flush()
      const attachment = record(block.attachment)
      const directPath = typeof attachment.path === 'string' && attachment.path
        ? attachment.path
        : typeof attachment.filePath === 'string' && attachment.filePath
          ? attachment.filePath
          : undefined
      const resolvedPath = options?.resolveAttachmentPath?.(block.type, attachment)
        ?? directPath
        ?? options?.fallbackAttachmentPath?.(block.type, attachment)

      if (!resolvedPath) {
        const missingPart = options?.onMissingPath?.(block.type, attachment)
        if (missingPart) parts.push(missingPart)
        continue
      }

      const mediaType = typeof attachment.mediaType === 'string' && attachment.mediaType
        ? attachment.mediaType
        : typeof attachment.mimeType === 'string' && attachment.mimeType
          ? attachment.mimeType
          : undefined
      const name = typeof attachment.name === 'string' && attachment.name ? attachment.name : undefined
      const sizeBytes = typeof attachment.bytes === 'number' && Number.isInteger(attachment.bytes) && attachment.bytes >= 0
        ? attachment.bytes
        : typeof attachment.size === 'number' && Number.isInteger(attachment.size) && attachment.size >= 0
          ? attachment.size
          : typeof attachment.byteLength === 'number' && Number.isInteger(attachment.byteLength) && attachment.byteLength >= 0
            ? attachment.byteLength
            : undefined

      parts.push({
        type: 'attachment',
        path: resolvedPath,
        ...(mediaType ? { media_type: mediaType } : {}),
        ...(name ? { name } : {}),
        ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
      })
    }
  }

  if (coalesceText) flush()
  return parts
}

export const PLAN_REVIEW_TITLE = '批准这个计划并退出计划模式？'
/** DSH's plan review declines with this label; a review that names another keeps it. */
export const KEEP_PLANNING = 'Keep planning'

export function localizedText(text: unknown): string | undefined {
  const value = record(text)
  for (const key of ['zh-CN', 'zh', 'en']) {
    if (typeof value[key] === 'string' && value[key]) return value[key] as string
  }
  return undefined
}

export function formatSearchResultView(view: Extract<ToolResultView, { card: 'search' }>): string {
  const lines = view.shape === 'paths'
    ? view.paths
    : view.files.flatMap(file => file.matches.map(match => `${file.path}:${match.lineNumber}: ${match.line}`))
  return `${lines.join('\n')}${view.truncated ? `\n…（共 ${view.total} 项，只列出一部分）` : ''}`
}
