/** Build AAP v0.1 Selections and Commands from DSH catalogs and session state. Pure. */

import type { Command, Selection, SelectionOption, SelectionValue } from '@anywhere-labs/aap'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import {
  localizeAgentPreset, localizePermissionPreset, selectionLabels, type DshLocale,
} from '../host/locale.js'
import {
  carriedEffort, catalogEntry, DEFAULT_EFFORT, findModel, modelValue, OPTION, switchValue, visibleReasoningEfforts,
  type Choice,
} from '../host/options.js'
import { record, type HostCommand } from '../host/types.js'
import { permissionToneForId } from '../shared/aap-semantics.js'

export interface AapSelectionState {
  locale?: DshLocale | undefined
  catalog?: ModelCatalog | undefined
  model?: ModelSelection | undefined
  permission?: { choices: readonly Choice[], current: string } | undefined
  preset?: { choices: readonly Choice[], current: string, locked?: boolean } | undefined
  plan?: { active: boolean } | undefined
  team?: { active: boolean } | undefined
}

function modelSelectionOptions(catalog: ModelCatalog | undefined, current: ModelSelection | undefined): SelectionOption[] {
  const routable = new Set(catalog?.routableProviders ?? [])
  const options: SelectionOption[] = []
  for (const group of catalog?.groups ?? []) {
    if (routable.size > 0 && !routable.has(group.id)) continue
    for (const model of group.models) {
      const value = modelValue({ provider: group.id, model: model.id })
      const badgeObj = record(model.badge)
      const badgeLabel = typeof model.badge === 'string'
        ? model.badge
        : typeof badgeObj.text === 'string'
          ? badgeObj.text
          : typeof badgeObj.label === 'string'
            ? badgeObj.label
            : undefined
      options.push({
        value,
        label: model.name,
        short_label: model.name,
        group: group.name,
        ...(model.description ? { description: model.description } : {}),
        ...(badgeLabel ? { badges: [badgeLabel] } : {}),
      })
    }
  }
  if (current) {
    const currentVal = modelValue(current)
    if (!options.some(option => option.value === currentVal)) {
      options.push({ value: currentVal, label: current.model, short_label: current.model, group: current.provider })
    }
  }
  return options
}

/** Build declarative AAP Selections matching DSH's model, effort, permission, preset, plan and team controls. */
export function buildSelections(state: AapSelectionState): Selection[] {
  const locale = state.locale ?? 'zh'
  const labels = selectionLabels(locale)
  const selections: Selection[] = []
  const model = state.model ?? state.catalog?.default
  if (model) {
    const currentModelVal = modelValue(model)
    selections.push({
      id: OPTION.model,
      kind: 'single',
      role: 'model',
      label: labels.model,
      placement: 'primary',
      value: currentModelVal,
      options: modelSelectionOptions(state.catalog, model),
    })

    const entry = catalogEntry(state.catalog, model)
    const reasoning = entry?.reasoning
    const visibleEfforts = visibleReasoningEfforts(model.provider, entry)
    if (visibleEfforts.length) {
      const current = model.reasoningEffort ?? reasoning?.defaultEffort ?? DEFAULT_EFFORT
      const options: SelectionOption[] = reasoning?.defaultEffort
        ? []
        : [{ value: DEFAULT_EFFORT, label: labels.effortDefault, short_label: labels.effortDefault }]
      for (const effort of visibleEfforts) {
        options.push({
          value: effort.id,
          label: effort.name,
          short_label: effort.name,
          ...(effort.description ? { description: effort.description } : {}),
        })
      }
      if (!options.some(option => option.value === current)) {
        const raw = reasoning?.efforts.find(effort => effort.id === current)
        options.push(raw
          ? { value: raw.id, label: raw.name, short_label: raw.name, ...(raw.description ? { description: raw.description } : {}) }
          : { value: current, label: current, short_label: current })
      }
      selections.push({
        id: OPTION.effort,
        kind: 'single',
        role: 'effort',
        label: labels.effort,
        placement: 'primary',
        value: current,
        options,
      })
    }
  }

  if (state.permission?.choices.length) {
    const current = state.permission.current
    const options: SelectionOption[] = state.permission.choices.map(item => ({
      value: item.id,
      label: item.name,
      short_label: item.name,
      ...(item.description ? { description: item.description } : {}),
      ...(permissionToneForId(item.id) ? { tone: permissionToneForId(item.id) } : {}),
    }))
    if (!options.some(option => option.value === current)) {
      const fallback = localizePermissionPreset(current, undefined, undefined, locale)
      options.push({
        value: current,
        label: fallback.name,
        short_label: fallback.name,
        ...(fallback.description ? { description: fallback.description } : {}),
        ...(permissionToneForId(current) ? { tone: permissionToneForId(current) } : {}),
      })
    }
    const tone = permissionToneForId(current)
    selections.push({
      id: OPTION.permission,
      kind: 'single',
      role: 'permission',
      label: labels.permission,
      placement: 'primary',
      ...(tone ? { tone } : {}),
      value: current,
      options,
    })
  }

  if (state.preset?.choices.length) {
    const current = state.preset.current
    const locked = Boolean(state.preset.locked)
    const sourceChoices = locked
      ? state.preset.choices.filter(item => item.id === current)
      : state.preset.choices
    const options: SelectionOption[] = sourceChoices.map(item => ({
      value: item.id,
      label: item.name,
      short_label: item.name,
      ...(item.description ? { description: item.description } : {}),
    }))
    if (!options.some(option => option.value === current)) {
      const fallback = localizeAgentPreset({ id: current }, locale)
      options.push({
        value: current,
        label: fallback.name,
        short_label: fallback.name,
        ...(fallback.description ? { description: fallback.description } : {}),
      })
    }
    selections.push({
      id: OPTION.preset,
      kind: 'single',
      role: 'mode',
      label: labels.preset,
      placement: 'overflow',
      ...(locked ? { disabled: true, disabled_reason: labels.presetLockedReason } : {}),
      value: current,
      options,
    })
  }

  if (state.plan !== undefined) {
    selections.push({
      id: OPTION.plan,
      kind: 'toggle',
      role: 'mode',
      label: labels.plan,
      placement: 'primary',
      value: state.plan.active,
    })
  }

  if (state.team !== undefined) {
    selections.push({
      id: OPTION.team,
      kind: 'toggle',
      role: 'toolset',
      label: labels.team,
      placement: 'overflow',
      value: state.team.active,
    })
  }

  return selections
}

/**
 * Apply draft selection overrides (used by `agents.inspect_context` and `sessions.create`)
 * and cascade-resolve model -> reasoning effort so the returned model & options stay consistent.
 */
export function resolveDraftState(
  base: AapSelectionState,
  draft: Readonly<Record<string, SelectionValue>> | undefined,
): AapSelectionState {
  if (!draft) return base
  let model = base.model ?? base.catalog?.default
  const modelDraft = draft[OPTION.model]
  if (typeof modelDraft === 'string') {
    const found = findModel(base.catalog, modelDraft)
    if (found) {
      const effort = carriedEffort(found.entry, model?.reasoningEffort, found.provider)
      model = { provider: found.provider, model: found.entry.id, ...(effort ? { reasoningEffort: effort } : {}) }
    }
  }
  const effortDraft = draft[OPTION.effort]
  if (typeof effortDraft === 'string' && model) {
    const entry = catalogEntry(base.catalog, model)
    if (effortDraft === DEFAULT_EFFORT) {
      model = { provider: model.provider, model: model.model }
    } else if (!entry?.reasoning?.efforts.length || entry.reasoning.efforts.some(e => e.id === effortDraft)) {
      model = { provider: model.provider, model: model.model, reasoningEffort: effortDraft }
    }
  }

  let permission = base.permission
  const permissionDraft = draft[OPTION.permission]
  if (typeof permissionDraft === 'string' && permission?.choices.some(c => c.id === permissionDraft)) {
    permission = { ...permission, current: permissionDraft }
  }

  let preset = base.preset
  const presetDraft = draft[OPTION.preset]
  if (typeof presetDraft === 'string' && preset && !preset.locked && preset.choices.some(c => c.id === presetDraft)) {
    preset = { ...preset, current: presetDraft }
  }

  let plan = base.plan
  const planDraft = switchValue(draft[OPTION.plan])
  if (planDraft !== undefined && plan !== undefined) {
    plan = { active: planDraft }
  }

  let team = base.team
  const teamDraft = switchValue(draft[OPTION.team])
  if (teamDraft !== undefined && team !== undefined) {
    team = { active: teamDraft }
  }

  return {
    ...base,
    model,
    permission,
    preset,
    plan,
    team,
  }
}

/** Convert DSH commands and user-invocable skills into AAP Commands. */
export function buildCommands(commands: readonly HostCommand[]): Command[] {
  return commands.map(command => ({
    id: command.name,
    name: command.name,
    title: command.name,
    ...(command.description ? { description: command.description } : {}),
    source: command.source === 'skill' ? 'project' : 'builtin',
    execution: command.source === 'skill' ? 'turn' : 'action',
    args: command.inputHint
      ? { mode: 'optional', placeholder: command.inputHint }
      : { mode: 'optional' },
  }))
}
