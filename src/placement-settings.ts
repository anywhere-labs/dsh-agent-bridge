/** Machine-local UI entry visibility preferences (`placement.json`) for sidebar and conversation views. */
import { createJsonStore } from './json-store.js'
import { DEFAULT_PLACEMENT_SETTINGS, type PlacementSettings } from './management-contract.js'

export function parsePlacementSettings(
  value: unknown,
  base: PlacementSettings = DEFAULT_PLACEMENT_SETTINGS,
): PlacementSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid placement settings')
  }
  const record = value as Record<string, unknown>
  if (record.sidebar !== undefined && typeof record.sidebar !== 'boolean') {
    throw new Error('Invalid placement settings: sidebar must be a boolean')
  }
  if (record.conversation !== undefined && typeof record.conversation !== 'boolean') {
    throw new Error('Invalid placement settings: conversation must be a boolean')
  }
  return {
    sidebar: record.sidebar ?? base.sidebar,
    conversation: record.conversation ?? base.conversation,
  }
}

const placementStore = createJsonStore<PlacementSettings>({
  filename: 'placement.json',
  defaults: () => ({ ...DEFAULT_PLACEMENT_SETTINGS }),
  parse: raw => parsePlacementSettings(raw),
  repairHint: 'Cannot read placement settings; save Display preferences in the panel to repair placement.json',
})

export const readPlacementSettings = placementStore.read

export async function writePlacementSettings(home: string, patch: unknown): Promise<PlacementSettings> {
  return await placementStore.patch(home, patch, parsePlacementSettings)
}
