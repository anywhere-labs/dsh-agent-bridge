/**
 * Pure permission preset and plan-mode mapping between DSH host sessions
 * and external AAP v0.1 Connector agents.
 */

import type { Selection, SelectionOption, SelectionValue } from '@anywhere-labs/aap'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {
  OrchesAgentCatalogSummary,
  OrchesAgentEffortOption,
  OrchesAgentModelOption,
} from '../management-contract.js'

export const CONNECTOR_PROVIDER_ID = 'connector'
export const DEFAULT_CONTEXT_WINDOW = 200_000

const FULL_ACCESS_PRESET_RE = /^(?:danger-full-access|bypass|bypasspermissions|yolo|full[_-]?access|turbo|never|unrestricted)$/iu
const PERMISSION_MODE_VALUE_RE = /^(?:bypassPermissions|bypass|turbo|yolo|danger-full-access|acceptEdits|accept-edits|dontAsk|request-review|default|auto|read-only|workspace-write|ask)$/iu

/**
 * Resolve the effective DSH permission preset (`workspace-write`, `auto`, `danger-full-access`, etc.).
 * Prefers `rootAgent` so mid-session permission changes in the main conversation immediately govern child subagents.
 */
export function resolveEffectivePermissionPreset(
  ctx: Context,
  dshSessionId: string,
  rootAgent?: Agent,
): string | undefined {
  const presets = ctx.get('permissionPresets')
  if (!presets) return undefined
  const target = rootAgent ?? ctx.get('agents')?.get(dshSessionId as Agent['id'])
  if (!target) return undefined
  try {
    return presets.current(target.session)
  } catch {
    return undefined
  }
}

export function isFullAccessPermissionPreset(preset: string | undefined): boolean {
  return typeof preset === 'string' && FULL_ACCESS_PRESET_RE.test(preset.trim())
}

export function isFullAccessPermission(
  ctx: Context,
  dshSessionId: string,
  rootAgent?: Agent,
): boolean {
  return isFullAccessPermissionPreset(resolveEffectivePermissionPreset(ctx, dshSessionId, rootAgent))
}

export function resolvePlanActive(
  ctx: Context,
  dshSessionId: string,
  rootAgent?: Agent,
): boolean {
  const agent = ctx.get('agents')?.get(dshSessionId as Agent['id']) ?? rootAgent
  if (!agent) return false
  const agentPresets = ctx.get('agentPresets') as { serviceFor?(target: Agent, name: string): unknown } | undefined
  let service: unknown
  try {
    service = agentPresets?.serviceFor?.(agent, 'planMode')
  } catch {
    service = undefined
  }
  service ??= (ctx as unknown as { get(name: string): unknown }).get('planMode')
  if (typeof service !== 'object' || service === null) return false
  const reader = service as { get?: (session: Agent['session']) => unknown }
  if (typeof reader.get !== 'function') return false
  try {
    return Boolean(reader.get(agent.session))
  } catch {
    return false
  }
}

export function findPermissionSelection(selections: readonly Selection[]): Selection | undefined {
  const direct = selections.find(s => s.kind === 'single' && s.role === 'permission')
  if (direct) return direct

  return selections.find((s) => {
    if (s.kind !== 'single' || s.role !== 'mode') return false
    const idLabel = `${s.id} ${s.label}`
    if (/permission|approval|sandbox|权限/iu.test(idLabel)) return true
    return (s.options ?? []).some(opt =>
      opt.tone === 'danger' || PERMISSION_MODE_VALUE_RE.test(opt.value),
    )
  })
}

function matchPermissionOption(
  options: readonly SelectionOption[],
  dshPermissionPreset: string | undefined,
  planActive: boolean | undefined,
): SelectionOption | undefined {
  if (planActive) {
    const planOpt = options.find(o => /^plan$/iu.test(o.value))
      ?? options.find(o => /\bplan\b/iu.test(`${o.value} ${o.label}`))
    if (planOpt) return planOpt
  }
  if (!dshPermissionPreset) return undefined

  const normalized = dshPermissionPreset.trim().toLowerCase()
  if (isFullAccessPermissionPreset(normalized)) {
    return options.find(o =>
      /^(?:bypassPermissions|bypass|turbo|danger-full-access|yolo|full[_-]?access|never)$/iu.test(o.value),
    )
      ?? options.find(o => o.tone === 'danger')
      ?? options.find(o => /bypass|turbo|yolo|full.?access|unrestricted/iu.test(`${o.value} ${o.label}`))
  }

  if (normalized === 'auto') {
    return options.find(o => /^(?:auto|acceptEdits|accept-edits|approve-for-me)$/iu.test(o.value))
      ?? options.find(o => o.tone === 'warning' && !/dontask|deny|reject/iu.test(`${o.value} ${o.label}`))
  }

  if (normalized === 'read-only' || normalized === 'plan') {
    return options.find(o => /^(?:plan|read[_-]?only|request[_-]?review)$/iu.test(o.value))
      ?? options.find(o => /read.?only|request.?review|plan/iu.test(`${o.value} ${o.label}`))
  }

  // Default / workspace-write / ask
  return options.find(o => /^(?:default|ask|workspace-write)$/iu.test(o.value))
    ?? options.find(o => o.tone !== 'danger' && !/\bplan\b/iu.test(o.value))
}

export interface DesiredAapPermissionState {
  readonly dshPermissionPreset?: string
  readonly planActive?: boolean
}

export interface DesiredAapSelections extends DesiredAapPermissionState {
  readonly modelId?: string
  readonly reasoningEffort?: string
}

export function findModelSelection(selections: readonly Selection[]): Selection | undefined {
  return selections.find(s => s.kind === 'single' && s.role === 'model')
    ?? selections.find(s => s.kind === 'single' && s.role !== 'permission' && /^(?:model|model_id)$/iu.test(s.id))
}

export function findReasoningEffortSelection(selections: readonly Selection[]): Selection | undefined {
  return selections.find(s => s.kind === 'single' && (s.role === 'reasoning' || s.role === 'effort'))
    ?? selections.find((s) => {
      if (s.kind !== 'single' || s.role === 'permission' || s.role === 'model') return false
      return /^(?:reasoning|reasoning_effort|effort|thinking|thinking_level)$/iu.test(s.id)
        || /reasoning|effort|thinking|思考|推理/iu.test(`${s.id} ${s.label}`)
    })
}

export function extractOrchesAgentCatalog(
  agentId: string,
  inspected: { readonly selections?: readonly Selection[] },
  options?: { fetchedAt?: string; error?: string },
): OrchesAgentCatalogSummary {
  const selections = inspected.selections ?? []
  const modelSel = findModelSelection(selections)
  const effortSel = findReasoningEffortSelection(selections)

  const models: OrchesAgentModelOption[] = (modelSel?.options ?? []).map(opt => ({
    id: opt.value,
    label: opt.label || opt.value,
    ...(opt.description ? { description: opt.description } : {}),
  }))

  const efforts: OrchesAgentEffortOption[] = (effortSel?.options ?? []).map(opt => ({
    value: opt.value,
    label: opt.label || opt.value,
    ...(opt.description ? { description: opt.description } : {}),
  }))

  const currentModel = typeof modelSel?.value === 'string' && modelSel.value.trim()
    ? modelSel.value.trim()
    : undefined
  const currentEffort = typeof effortSel?.value === 'string' && effortSel.value.trim()
    ? effortSel.value.trim()
    : undefined

  return {
    agentId,
    fetchedAt: options?.fetchedAt ?? new Date().toISOString(),
    models,
    efforts,
    ...(currentModel ? { currentModel } : {}),
    ...(currentEffort ? { currentEffort } : {}),
    ...(options?.error ? { error: options.error } : {}),
  }
}

function matchSelectionOptionValue(
  selection: Selection,
  desiredValue: string,
): string | undefined {
  const trimmed = desiredValue.trim()
  if (!trimmed) return undefined
  const options = selection.options
  if (!options?.length) return trimmed
  const lower = trimmed.toLowerCase()
  const matched = options.find(opt => opt.value === trimmed)
    ?? options.find(opt => opt.value.toLowerCase() === lower)
    ?? options.find(opt => opt.label.toLowerCase() === lower)
  return matched?.value
}

/**
 * Compute minimal `selections` updates needed to keep an external AAP session's
 * permission mode and plan state aligned with the DSH session.
 */
export function buildAapPermissionPatch(
  selections: readonly Selection[],
  desired: DesiredAapPermissionState,
): Record<string, SelectionValue> {
  const patch: Record<string, SelectionValue> = {}

  if (desired.planActive !== undefined) {
    const planToggle = selections.find(s => s.kind === 'toggle' && (s.role === 'plan' || s.id === 'plan_mode'))
    if (planToggle && planToggle.value !== desired.planActive) {
      patch[planToggle.id] = desired.planActive
    }
  }

  if (desired.dshPermissionPreset !== undefined || desired.planActive !== undefined) {
    const permSel = findPermissionSelection(selections)
    if (permSel?.options?.length) {
      const matched = matchPermissionOption(permSel.options, desired.dshPermissionPreset, desired.planActive)
      if (matched && matched.value !== permSel.value) {
        patch[permSel.id] = matched.value
      }
    }
  }

  return patch
}

/**
 * Compute minimal `selections` updates needed to align permission mode, plan state,
 * model, and reasoning effort on an external AAP session.
 */
export function buildAapSelectionPatch(
  selections: readonly Selection[],
  desired: DesiredAapSelections,
): Record<string, SelectionValue> {
  const patch = buildAapPermissionPatch(selections, desired)

  if (desired.modelId) {
    const modelSel = findModelSelection(selections)
    if (modelSel) {
      const matched = matchSelectionOptionValue(modelSel, desired.modelId)
      if (matched && matched !== modelSel.value) {
        patch[modelSel.id] = matched
      }
    }
  }

  if (desired.reasoningEffort) {
    const effortSel = findReasoningEffortSelection(selections)
    if (effortSel) {
      const matched = matchSelectionOptionValue(effortSel, desired.reasoningEffort)
      if (matched && matched !== effortSel.value) {
        patch[effortSel.id] = matched
      }
    }
  }

  return patch
}
