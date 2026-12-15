/** ACP session configuration options built from DSH's catalogs. Pure. */

import type { SessionConfigOption, SessionConfigSelectGroup, SessionConfigSelectOption } from '@agentclientprotocol/sdk'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import { localizePermissionPreset, selectionLabels, type SelectionLabels } from '../host/locale.js'
import {
  carriedEffort, catalogEntry, DEFAULT_EFFORT, findModel, modelValue, OPTION, parseModelValue, switchValue,
  visibleReasoningEfforts, type Choice, type ConfigState, type Switch,
} from '../host/options.js'

export {
  carriedEffort, catalogEntry, DEFAULT_EFFORT, findModel, modelValue, OPTION, parseModelValue, switchValue,
  visibleReasoningEfforts, type Choice, type ConfigState, type Switch,
}

function choice(item: Choice): SessionConfigSelectOption {
  return { value: item.id, name: item.name, ...(item.description ? { description: item.description } : {}) }
}

function modelOptions(catalog: ModelCatalog | undefined, current: ModelSelection | undefined): SessionConfigSelectGroup[] | SessionConfigSelectOption[] {
  const routable = new Set(catalog?.routableProviders ?? [])
  const groups = (catalog?.groups ?? []).filter(group => !routable.size || routable.has(group.id))
    .map(group => ({ group: group.id, name: group.name, options: group.models.map(model => ({
      value: modelValue({ provider: group.id, model: model.id }), name: model.name,
      ...(model.description ? { description: model.description } : {}),
    })) }))
    .filter(group => group.options.length)
  if (current && !groups.some(group => group.options.some(option => option.value === modelValue(current)))) {
    groups.push({ group: current.provider, name: current.provider, options: [{ value: modelValue(current), name: current.model }] })
  }
  return groups.length === 1 ? groups[0]!.options : groups
}

export function configOptions(state: ConfigState): SessionConfigOption[] {
  const locale = state.locale ?? 'zh'
  const labels = selectionLabels(locale)
  const options: SessionConfigOption[] = []
  const model = state.model ?? state.catalog?.default
  if (model) {
    options.push({ id: OPTION.model, name: labels.model, category: 'model', type: 'select',
      currentValue: modelValue(model), options: modelOptions(state.catalog, model) })
    const entry = catalogEntry(state.catalog, model)
    const reasoning = entry?.reasoning
    const visibleEfforts = visibleReasoningEfforts(model.provider, entry)
    if (visibleEfforts.length) {
      const efforts = visibleEfforts.map(effort => choice({ id: effort.id, name: effort.name, ...(effort.description ? { description: effort.description } : {}) }))
      const current = model.reasoningEffort ?? reasoning?.defaultEffort ?? DEFAULT_EFFORT
      const list = reasoning?.defaultEffort ? efforts : [{ value: DEFAULT_EFFORT, name: labels.effortDefault }, ...efforts]
      if (!list.some(option => option.value === current)) {
        const raw = reasoning?.efforts.find(effort => effort.id === current)
        list.push(raw
          ? choice({ id: raw.id, name: raw.name, ...(raw.description ? { description: raw.description } : {}) })
          : { value: current, name: current })
      }
      options.push({ id: OPTION.effort, name: labels.effort, category: 'thought_level', type: 'select', currentValue: current, options: list })
    }
  }
  if (state.permission?.choices.length) {
    const list = state.permission.choices.map(choice)
    if (!list.some(option => option.value === state.permission!.current)) {
      list.push(choice(localizePermissionPreset(state.permission.current, undefined, undefined, locale)))
    }
    options.push({ id: OPTION.permission, name: labels.permission, category: 'mode', type: 'select', currentValue: state.permission.current, options: list })
  }
  if (state.preset?.choices.length) {
    options.push({ id: OPTION.preset, name: labels.preset, description: labels.presetLockedReason, type: 'select',
      currentValue: state.preset.current, options: state.preset.choices.map(choice) })
  }
  if (state.plan) options.push(switchOption(OPTION.plan, labels.plan, undefined, state.plan, labels))
  if (state.team) {
    options.push(switchOption(OPTION.team, labels.team, labels.teamDescription, state.team, labels))
  }
  return options
}

function switchOption(id: string, name: string, description: string | undefined, state: Switch, labels: SelectionLabels): SessionConfigOption {
  return state.booleanOptions
    ? { id, name, ...(description ? { description } : {}), type: 'boolean', currentValue: state.active }
    : { id, name, ...(description ? { description } : {}), type: 'select', currentValue: state.active ? 'on' : 'off',
      options: [{ value: 'off', name: labels.off }, { value: 'on', name: labels.on }] }
}
