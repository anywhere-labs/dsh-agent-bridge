/**
 * Pure permission preset and plan-mode mapping between DSH host sessions
 * and external AAP v0.1 Connector agents.
 */

import type { Selection, SelectionValue } from '@anywhere-labs/aap'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {
  OrchesAgentCatalogSummary,
  OrchesAgentEffortOption,
  OrchesAgentModelOption,
} from '../management-contract.js'
import {
  findModelSelection,
  findPermissionSelection,
  findPlanToggleSelection,
  findReasoningEffortSelection,
  isFullAccessPermissionPreset,
  matchPermissionOption,
} from '../shared/aap-semantics.js'

export {
  findModelSelection,
  findPermissionSelection,
  findReasoningEffortSelection,
  isFullAccessPermissionPreset,
}

export const CONNECTOR_PROVIDER_ID = 'connector'
export const DEFAULT_CONTEXT_WINDOW = 200_000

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

export interface DesiredAapPermissionState {
  readonly dshPermissionPreset?: string
  readonly planActive?: boolean
}

export interface DesiredAapSelections extends DesiredAapPermissionState {
  readonly modelId?: string
  readonly reasoningEffort?: string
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
    const planToggle = findPlanToggleSelection(selections)
    if (planToggle && planToggle.value !== desired.planActive) {
      patch[planToggle.id] = desired.planActive
    }
  }

  if (desired.dshPermissionPreset !== undefined || desired.planActive !== undefined) {
    const permSel = findPermissionSelection(selections)
    if (permSel?.options?.length) {
      const matched = matchPermissionOption(permSel.options, desired.dshPermissionPreset, desired.planActive, permSel.ext)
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
