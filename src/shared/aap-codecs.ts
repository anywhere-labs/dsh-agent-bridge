/**
 * Shared pure codecs and formatting helpers for AAP v0.1 domain objects
 * (`ContentPart`, `ToolItem`, `UsageSummary`, MIME / Base64 / File URI helpers).
 *
 * Strictly zero `@deepseek-ai/*` and zero `@agentclientprotocol/*` runtime or type
 * imports so both DSH-host modules and standalone `aap-acp/` depend cleanly on it.
 */

import type { ContentPart, ToolItem, ToolKind as AapToolKind, UsageSummary } from '@anywhere-labs/aap'
import { basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_MAX_CLIP_CHARS = 200_000
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/u

export function clipText(text: string, max = DEFAULT_MAX_CLIP_CHARS, style: 'zh' | 'en' = 'zh'): string {
  if (text.length <= max) return text
  const excess = text.length - max
  return style === 'en'
    ? `${text.slice(0, max)}\n… (truncated ${excess} chars)`
    : `${text.slice(0, max)}\n…（已截断 ${excess} 个字符）`
}

export function safeCodeFence(text: string, language = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map(match => match[0].length))
  const ticks = '`'.repeat(longest + 1)
  return `${ticks}${language}\n${text}\n${ticks}`
}

export interface RenderAapPartsOptions {
  readonly joiner?: string
  readonly lineRangeStyle?: 'hash' | 'colon' | 'none'
  readonly fallbackLabelToBasename?: boolean
  readonly snippetStyle?: 'safe-fence' | 'triple-backtick' | 'padded-triple-backtick'
  readonly includeSnippetSourcePath?: boolean
  readonly attachmentLabel?: (part: Extract<ContentPart, { type: 'attachment' }>) => string
}

export function formatAapFileRef(
  part: Extract<ContentPart, { type: 'file_ref' }>,
  options?: Pick<RenderAapPartsOptions, 'lineRangeStyle' | 'fallbackLabelToBasename'>,
): string {
  const fallbackToBasename = options?.fallbackLabelToBasename ?? true
  const label = part.label || (fallbackToBasename ? basename(part.path) : part.path)
  const style = options?.lineRangeStyle ?? 'hash'
  let range = ''
  if (style === 'hash' && part.start_line) {
    range = part.end_line && part.end_line !== part.start_line
      ? `#L${part.start_line}-L${part.end_line}`
      : `#L${part.start_line}`
  } else if (style === 'colon' && part.start_line) {
    range = part.end_line && part.end_line !== part.start_line
      ? `:${part.start_line}-${part.end_line}`
      : `:${part.start_line}`
  }
  return `[${label}${style === 'colon' ? range : ''}](${part.path}${style === 'hash' ? range : ''})`
}

export function formatAapSnippet(
  part: Extract<ContentPart, { type: 'snippet' }>,
  options?: Pick<RenderAapPartsOptions, 'snippetStyle' | 'includeSnippetSourcePath'>,
): string {
  const lang = part.language ?? ''
  const style = options?.snippetStyle ?? 'safe-fence'
  const header = options?.includeSnippetSourcePath && part.source_path
    ? `<!-- ${part.source_path} -->\n`
    : ''
  if (style === 'padded-triple-backtick') {
    return `${header}\n\`\`\`${lang}\n${part.text}\n\`\`\`\n`
  }
  if (style === 'triple-backtick') {
    return `${header}\`\`\`${lang}\n${part.text}\n\`\`\``
  }
  return `${header}${safeCodeFence(part.text, lang)}`
}

export function renderAapPartsToText(
  parts: readonly ContentPart[],
  options?: RenderAapPartsOptions,
): string {
  const segments: string[] = []
  const attachmentLabel = options?.attachmentLabel
    ?? ((part: Extract<ContentPart, { type: 'attachment' }>) => `[附件 ${part.name || basename(part.path)}]`)

  for (const part of parts) {
    switch (part.type) {
      case 'text':
        if (part.text) segments.push(part.text)
        break
      case 'file_ref':
        segments.push(formatAapFileRef(part, options))
        break
      case 'snippet':
        segments.push(formatAapSnippet(part, options))
        break
      case 'attachment':
        segments.push(attachmentLabel(part))
        break
    }
  }
  return segments.join(options?.joiner ?? '\n')
}

export type NormalizedToolKind = 'read' | 'edit' | 'delete' | 'search' | 'execute' | 'fetch' | 'other'

export function normalizeAapToolKind(kind: AapToolKind): NormalizedToolKind {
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

export interface StandardFileLocation {
  path: string
  line?: number
}

export interface StandardFileDiff {
  path: string
  oldText: string | null
  newText: string
}

export function aapLocationsToStandard(
  locations: ToolItem['locations'],
): StandardFileLocation[] | undefined {
  if (!locations || locations.length === 0) return undefined
  return locations.map(loc => ({
    path: loc.path,
    ...(typeof loc.start_line === 'number' && loc.start_line > 0 ? { line: loc.start_line } : {}),
  }))
}

export function aapDiffsToStandard(
  diffs: ToolItem['diffs'],
): StandardFileDiff[] | undefined {
  if (!diffs || diffs.length === 0) return undefined
  return diffs.map(diff => ({
    path: diff.path,
    oldText: diff.old_text ?? null,
    newText: diff.new_text,
  }))
}

export interface StandardTokenCounts {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

export function aapUsageToTokenCounts(
  usage: UsageSummary | undefined,
  options?: { readonly fallbackToContextUsed?: boolean },
): StandardTokenCounts | undefined {
  if (!usage) return undefined
  const hasContextFallback = Boolean(options?.fallbackToContextUsed && usage.context_used_tokens !== undefined)
  if (usage.input_tokens === undefined && usage.output_tokens === undefined && !hasContextFallback) {
    return undefined
  }
  const inputTokens = usage.input_tokens ?? (options?.fallbackToContextUsed ? usage.context_used_tokens : undefined) ?? 0
  const outputTokens = usage.output_tokens ?? 0
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  }
}

export const EXT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
}

export const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
}

export function inferMediaType(path: string, declared?: string): string | undefined {
  if (declared && declared.trim()) return declared.trim()
  const ext = extname(path).toLowerCase()
  return EXT_MEDIA_TYPES[ext]
}

export function isBase64(data: string): boolean {
  return data.length > 0 && data.length % 4 === 0 && BASE64_CHARS.test(data)
}

export function displayFileUri(uri: string): string {
  if (!uri.startsWith('file:')) return uri
  try {
    return fileURLToPath(uri)
  } catch {
    return uri
  }
}

export function uriLeafName(uri: string, fallback = ''): string {
  const path = uri.split(/[?#]/u)[0] ?? uri
  const name = path.slice(path.lastIndexOf('/') + 1)
  try {
    return decodeURIComponent(name) || fallback
  } catch {
    return name || fallback
  }
}
