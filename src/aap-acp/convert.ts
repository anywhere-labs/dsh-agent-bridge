/**
 * Pure conversions between ACP v1 and AAP v0.1 (`@anywhere-labs/aap`).
 * Used by the reverse adapter (`AapAcpConnection` / `AapAcpSession`) so any
 * Connector-hosted AAP agent can be driven by external ACP clients.
 */

import {
  RequestError, type AvailableCommand, type ContentBlock as AcpContent, type PlanEntry, type PromptResponse,
  type SessionConfigOption, type SessionConfigSelectGroup, type SessionConfigSelectOption,
  type SessionUpdate, type ToolCallContent, type ToolCallLocation, type ToolKind as AcpToolKind,
  type Usage,
} from '@agentclientprotocol/sdk'
import {
  AapError, type ChecklistEntry, type Command, type ContentPart, type FormField, type Interaction,
  type InteractionAction, type Selection, type SelectionValue, type ToolItem, type ToolKind as AapToolKind,
  type Turn, type UsageSummary,
} from '@anywhere-labs/aap'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_TEXT = 200_000
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/u

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
}

function clip(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…（已截断 ${text.length - max} 个字符）`
}

function isBase64(data: string): boolean {
  return data.length > 0 && data.length % 4 === 0 && BASE64_CHARS.test(data)
}

function displayUri(uri: string): string {
  if (!uri.startsWith('file:')) return uri
  try { return fileURLToPath(uri) } catch { return uri }
}

function uriLeaf(uri: string): string {
  const path = uri.split(/[?#]/u)[0] ?? uri
  const name = path.slice(path.lastIndexOf('/') + 1)
  try { return decodeURIComponent(name) || '' } catch { return name || '' }
}

function sanitizeLeaf(name: string): string {
  const leaf = basename(name).replace(/[^A-Za-z0-9._-]/gu, '_')
  return leaf && leaf !== '.' && leaf !== '..' ? leaf : 'attachment'
}

export function aapErrorToRequestError(error: unknown): RequestError {
  if (error instanceof RequestError) return error
  if (error instanceof AapError) {
    switch (error.code) {
      case 'invalid_argument':
        return RequestError.invalidParams(undefined, error.message)
      case 'not_found':
        return RequestError.resourceNotFound(error.message)
      case 'unsupported_capability':
        return RequestError.methodNotFound(error.message)
      default:
        return RequestError.internalError(undefined, error.message)
    }
  }
  return RequestError.internalError(undefined, error instanceof Error ? error.message : String(error))
}

export interface MaterializePromptOptions {
  /** Lazily created private directory where base64 images/blobs are written for AAP `attachment` parts. */
  ensureTempDir: () => Promise<string>
}

async function writeTempAttachment(
  ensureTempDir: () => Promise<string>,
  base64: string,
  mimeType: string | undefined,
  hintName: string | undefined,
): Promise<{ path: string; sizeBytes: number }> {
  if (!isBase64(base64)) {
    throw RequestError.invalidParams(undefined, '附件数据必须是标准 base64。')
  }
  const dir = await ensureTempDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const ext = (mimeType && MIME_EXTENSIONS[mimeType.toLowerCase()]) || ''
  const rawName = hintName ? sanitizeLeaf(hintName) : `attachment${ext}`
  const fileName = `${randomUUID().slice(0, 8)}-${rawName.includes('.') || !ext ? rawName : `${rawName}${ext}`}`
  const path = join(dir, fileName)
  const buf = Buffer.from(base64, 'base64')
  await writeFile(path, buf, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(path, 0o600).catch(() => undefined)
  return { path, sizeBytes: buf.byteLength }
}

/** Convert ACP `ContentBlock[]` into AAP `ContentPart[]`, materializing base64 images/blobs to private files. */
export async function materializeAcpPrompt(
  blocks: readonly AcpContent[],
  options: MaterializePromptOptions,
): Promise<ContentPart[]> {
  const parts: ContentPart[] = []
  let textBuf = ''
  const flushText = () => {
    if (textBuf) {
      parts.push({ type: 'text', text: textBuf })
      textBuf = ''
    }
  }

  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        textBuf += block.text
        break
      case 'resource_link': {
        if (block.uri.startsWith('file:')) {
          flushText()
          const path = displayUri(block.uri)
          const label = block.title || block.name
          parts.push({ type: 'file_ref', path, ...(label ? { label } : {}) })
        } else {
          textBuf += `[${block.title || block.name}](${block.uri})`
        }
        break
      }
      case 'resource': {
        const resource = block.resource
        if ('text' in resource && typeof resource.text === 'string') {
          flushText()
          const sourcePath = resource.uri.startsWith('file:') ? displayUri(resource.uri) : undefined
          parts.push({
            type: 'snippet',
            text: resource.text,
            ...(sourcePath ? { source_path: sourcePath } : {}),
          })
        } else if ('blob' in resource && typeof resource.blob === 'string') {
          flushText()
          const mimeType = typeof resource.mimeType === 'string' && resource.mimeType ? resource.mimeType : undefined
          const name = resource.uri ? uriLeaf(resource.uri) : undefined
          const { path, sizeBytes } = await writeTempAttachment(options.ensureTempDir, resource.blob, mimeType, name || undefined)
          parts.push({
            type: 'attachment',
            path,
            ...(mimeType ? { media_type: mimeType } : {}),
            ...(name ? { name } : {}),
            size_bytes: sizeBytes,
          })
        } else {
          throw RequestError.invalidParams(undefined, '不支持这种嵌入资源，请改为文件链接。')
        }
        break
      }
      case 'image': {
        flushText()
        const mimeType = typeof block.mimeType === 'string' && block.mimeType ? block.mimeType : undefined
        const name = block.uri ? uriLeaf(block.uri) : undefined
        const { path, sizeBytes } = await writeTempAttachment(options.ensureTempDir, block.data, mimeType, name || undefined)
        parts.push({
          type: 'attachment',
          path,
          ...(mimeType ? { media_type: mimeType } : {}),
          ...(name ? { name } : {}),
          size_bytes: sizeBytes,
        })
        break
      }
      case 'audio':
        throw RequestError.invalidParams(undefined, '当前 Agent 不支持音频输入。')
      default:
        throw RequestError.invalidParams(undefined, `不支持的输入内容：${String((block as { type?: unknown }).type)}`)
    }
  }
  flushText()

  const hasContent = parts.some(part => part.type !== 'text' || part.text.trim().length > 0)
  if (!hasContent) {
    throw RequestError.invalidParams(undefined, '消息不能为空。')
  }
  return parts
}

function fence(text: string, language = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map(match => match[0].length))
  const ticks = '`'.repeat(longest + 1)
  return `${ticks}${language}\n${text}\n${ticks}`
}

/** Render AAP `ContentPart[]` into readable text for ACP message/thought/user chunks. */
export function aapPartsToText(parts: readonly ContentPart[]): string {
  const segments: string[] = []
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        if (part.text) segments.push(part.text)
        break
      case 'file_ref': {
        const label = part.label || basename(part.path)
        const range = part.start_line
          ? (part.end_line && part.end_line !== part.start_line ? `#L${part.start_line}-L${part.end_line}` : `#L${part.start_line}`)
          : ''
        segments.push(`[${label}](${part.path}${range})`)
        break
      }
      case 'snippet':
        segments.push(fence(part.text, part.language ?? ''))
        break
      case 'attachment':
        segments.push(`[附件 ${part.name || basename(part.path)}]`)
        break
    }
  }
  return segments.join('\n')
}

function selectionCategory(role: string): 'model' | 'thought_level' | 'mode' | undefined {
  switch (role.toLowerCase()) {
    case 'model':
      return 'model'
    case 'reasoning':
    case 'reasoning_effort':
    case 'thought_level':
    case 'effort':
      return 'thought_level'
    case 'mode':
    case 'permission':
    case 'permissions':
      return 'mode'
    default:
      return undefined
  }
}

export function aapSelectionsToAcpConfig(
  selections: readonly Selection[],
  booleanOptions: boolean,
): SessionConfigOption[] {
  const result: SessionConfigOption[] = []
  for (const sel of selections) {
    const category = selectionCategory(sel.role)
    if (sel.kind === 'toggle') {
      const active = Boolean(sel.value)
      if (booleanOptions) {
        result.push({
          id: sel.id,
          name: sel.label,
          ...(category ? { category } : {}),
          type: 'boolean',
          currentValue: active,
        })
      } else {
        result.push({
          id: sel.id,
          name: sel.label,
          ...(category ? { category } : {}),
          type: 'select',
          currentValue: active ? 'on' : 'off',
          options: [
            { value: 'off', name: '关闭' },
            { value: 'on', name: '开启' },
          ],
        })
      }
      continue
    }
    if (sel.kind !== 'single') continue

    const rawOptions = sel.options ?? []
    const currentValue = typeof sel.value === 'string'
      ? sel.value
      : (rawOptions[0]?.value ?? '')
    if (!rawOptions.length && !currentValue) continue

    const entries = [...rawOptions]
    if (currentValue && !entries.some(opt => opt.value === currentValue)) {
      entries.push({ value: currentValue, label: currentValue })
    }

    const hasGroups = entries.some(opt => typeof opt.group === 'string' && opt.group.length > 0)
    let options: SessionConfigSelectOption[] | SessionConfigSelectGroup[]
    if (!hasGroups) {
      options = entries.map(opt => ({
        value: opt.value,
        name: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }))
    } else {
      const groups = new Map<string, SessionConfigSelectOption[]>()
      for (const opt of entries) {
        const groupName = opt.group && opt.group.length > 0 ? opt.group : '其他'
        let list = groups.get(groupName)
        if (!list) {
          list = []
          groups.set(groupName, list)
        }
        list.push({
          value: opt.value,
          name: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
        })
      }
      options = [...groups.entries()].map(([group, opts]) => ({
        group,
        name: group,
        options: opts,
      }))
    }

    result.push({
      id: sel.id,
      name: sel.label,
      ...(category ? { category } : {}),
      type: 'select',
      currentValue,
      options,
    })
  }
  return result
}

export function acpValueToAapSelectionValue(selection: Selection, rawValue: unknown): SelectionValue {
  if (selection.kind === 'toggle') {
    if (typeof rawValue === 'boolean') return rawValue
    if (rawValue === 'on' || rawValue === 'true') return true
    if (rawValue === 'off' || rawValue === 'false') return false
    throw RequestError.invalidParams(undefined, `配置项 ${selection.id} 需要布尔值或 on/off。`)
  }
  if (selection.kind === 'single') {
    if (typeof rawValue !== 'string') {
      throw RequestError.invalidParams(undefined, `配置项 ${selection.id} 需要字符串值。`)
    }
    return rawValue
  }
  throw RequestError.invalidParams(undefined, `不支持通过 ACP 修改配置项 ${selection.id}。`)
}

export function aapCommandsToAcp(commands: readonly Command[]): AvailableCommand[] {
  const result: AvailableCommand[] = []
  for (const cmd of commands) {
    if (cmd.disabled) continue
    const name = cmd.name.replace(/^\/+/u, '')
    if (!name) continue
    const description = cmd.description || cmd.title || `/${name}`
    result.push({
      name,
      description,
      ...(cmd.args && cmd.args.mode !== 'none'
        ? { input: { hint: cmd.args.placeholder || '参数' } }
        : {}),
    })
  }
  return result
}

export function aapToolKindToAcp(kind: AapToolKind): AcpToolKind {
  switch (kind) {
    case 'write':
      return 'edit'
    case 'mcp':
      return 'other'
    default:
      return kind
  }
}

function toolContent(item: ToolItem): ToolCallContent[] | undefined {
  const content: ToolCallContent[] = []
  if (item.diffs?.length) {
    for (const diff of item.diffs) {
      content.push({
        type: 'diff',
        path: diff.path,
        oldText: diff.old_text ?? null,
        newText: diff.new_text,
      })
    }
  }
  if (item.output !== undefined) {
    const text = typeof item.output === 'string' ? item.output : JSON.stringify(item.output, null, 2)
    if (text) {
      content.push({ type: 'content', content: { type: 'text', text: clip(text) } })
    }
  }
  return content.length > 0 ? content : undefined
}

function toolLocations(item: ToolItem): ToolCallLocation[] | undefined {
  if (!item.locations?.length) return undefined
  return item.locations.map(loc => ({
    path: loc.path,
    ...(loc.start_line ? { line: loc.start_line } : {}),
  }))
}

export function aapToolFingerprint(item: ToolItem): string {
  return JSON.stringify({
    title: item.title,
    kind: item.kind,
    status: item.status,
    locations: item.locations ?? null,
    diffs: item.diffs ?? null,
    input: item.input ?? null,
    output: item.output ?? null,
  })
}

export function aapToolCallUpdate(item: ToolItem, initial: boolean): SessionUpdate {
  const kind = aapToolKindToAcp(item.kind)
  const content = toolContent(item)
  const locations = toolLocations(item)
  if (initial) {
    return {
      sessionUpdate: 'tool_call',
      toolCallId: item.id,
      title: item.title,
      kind,
      status: item.status,
      ...(content ? { content } : {}),
      ...(locations ? { locations } : {}),
      ...(item.input !== undefined ? { rawInput: item.input } : {}),
      ...(item.output !== undefined ? { rawOutput: item.output } : {}),
    }
  }
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: item.id,
    title: item.title,
    kind,
    status: item.status,
    ...(content ? { content } : {}),
    ...(locations ? { locations } : {}),
    ...(item.input !== undefined ? { rawInput: item.input } : {}),
    ...(item.output !== undefined ? { rawOutput: item.output } : {}),
  }
}

export function aapChecklistToAcpPlan(entries: readonly ChecklistEntry[]): PlanEntry[] {
  return entries.map(entry => ({
    content: entry.text,
    priority: 'medium',
    status: entry.status === 'skipped' ? 'completed' : entry.status,
  }))
}

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once'

export function inferPermissionKind(action: Extract<InteractionAction, { kind: 'button' }>): PermissionOptionKind {
  const text = `${action.id} ${action.label}`
  if (action.tone === 'danger' || /\b(reject|deny|decline|cancel|refuse|abort|no)\b|拒绝|取消|不同意/iu.test(text)) {
    return 'reject_once'
  }
  if (/\b(always|remember|session|forever)\b|总是|始终|永久/iu.test(text)) {
    return 'allow_always'
  }
  return 'allow_once'
}

export function interactionToPermissionParams(
  sessionId: string,
  interaction: Interaction,
): Record<string, unknown> | undefined {
  const buttons = interaction.actions.filter(
    (action): action is Extract<InteractionAction, { kind: 'button' }> => action.kind === 'button',
  )
  if (buttons.length === 0) return undefined
  if (interaction.role !== 'permission' && buttons.length !== interaction.actions.length) return undefined

  const extToolCall = interaction.ext?.['acp/tool_call']
  const toolCall: Record<string, unknown> = extToolCall && typeof extToolCall === 'object' && !Array.isArray(extToolCall)
    ? {
        ...(extToolCall as Record<string, unknown>),
        toolCallId: typeof (extToolCall as { toolCallId?: unknown }).toolCallId === 'string'
          && (extToolCall as { toolCallId: string }).toolCallId
          ? (extToolCall as { toolCallId: string }).toolCallId
          : (interaction.item_id ?? interaction.id),
      }
    : {
        toolCallId: interaction.item_id ?? interaction.id,
        title: interaction.title,
        ...(interaction.summary
          ? { content: [{ type: 'content', content: { type: 'text', text: interaction.summary } }] }
          : {}),
      }

  return {
    sessionId,
    toolCall,
    options: buttons.map(action => ({
      optionId: action.id,
      name: action.label,
      kind: inferPermissionKind(action),
    })),
  }
}

function formFieldSchema(field: FormField): Record<string, unknown> {
  const base = {
    title: field.label,
    ...(field.description ? { description: field.description } : {}),
  }
  switch (field.input.type) {
    case 'text':
      return {
        ...base,
        type: 'string',
        ...(field.input.default_value !== undefined ? { default: field.input.default_value } : {}),
      }
    case 'single_select':
      return {
        ...base,
        type: 'string',
        oneOf: field.input.options.map(opt => ({
          const: opt.value,
          title: opt.description ? `${opt.label}（${opt.description}）` : opt.label,
        })),
      }
    case 'multi_select':
      return {
        ...base,
        type: 'array',
        items: {
          anyOf: field.input.options.map(opt => ({
            const: opt.value,
            title: opt.description ? `${opt.label}（${opt.description}）` : opt.label,
          })),
        },
      }
  }
}

export interface ElicitationPromptPlan {
  actionId: string
  params: Record<string, unknown>
  extractInput(content: Record<string, unknown>): unknown
}

export function interactionToElicitation(
  sessionId: string,
  interaction: Interaction,
): ElicitationPromptPlan | undefined {
  const message = [interaction.title, interaction.summary].filter(Boolean).join('\n\n')
  const formAction = interaction.actions.find(
    (action): action is Extract<InteractionAction, { kind: 'form' }> => action.kind === 'form',
  )
  if (formAction) {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const field of formAction.fields) {
      properties[field.id] = formFieldSchema(field)
      if (field.required) required.push(field.id)
    }
    return {
      actionId: formAction.id,
      params: {
        sessionId,
        mode: 'form',
        message,
        requestedSchema: { type: 'object', properties, required },
      },
      extractInput: (content) => content,
    }
  }

  const textAction = interaction.actions.find(
    (action): action is Extract<InteractionAction, { kind: 'text_input' }> => action.kind === 'text_input',
  )
  if (textAction) {
    return {
      actionId: textAction.id,
      params: {
        sessionId,
        mode: 'form',
        message,
        requestedSchema: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              title: textAction.label,
              ...(textAction.placeholder ? { description: textAction.placeholder } : {}),
              ...(textAction.initial_value !== undefined ? { default: textAction.initial_value } : {}),
            },
          },
          required: ['text'],
        },
      },
      extractInput: (content) => (typeof content.text === 'string' ? content.text : ''),
    }
  }

  return undefined
}

export function usageSummaryToAcp(usage: UsageSummary | undefined): Usage | undefined {
  if (!usage) return undefined
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return undefined
  const inputTokens = usage.input_tokens ?? 0
  const outputTokens = usage.output_tokens ?? 0
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  }
}

export type TurnStopResult = { response: PromptResponse } | { error: RequestError }

export function turnStopResult(
  turn: Turn,
  cancelRequested: boolean,
  usage?: Usage,
): TurnStopResult {
  const withUsage = usage ? { usage } : {}
  switch (turn.status) {
    case 'completed':
      return { response: { stopReason: cancelRequested ? 'cancelled' : 'end_turn', ...withUsage } }
    case 'interrupted':
      return { response: { stopReason: 'cancelled', ...withUsage } }
    case 'error':
      if (cancelRequested) {
        return { response: { stopReason: 'cancelled', ...withUsage } }
      }
      return { error: RequestError.internalError(undefined, turn.error?.message || 'Agent 执行失败。') }
    default:
      return { response: { stopReason: cancelRequested ? 'cancelled' : 'end_turn', ...withUsage } }
  }
}
