/** Machine-local UI entry visibility preferences (`placement.json`) for sidebar and conversation views. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_PLACEMENT_SETTINGS, type PlacementSettings } from './management-contract.js'
import { writePrivateJson } from './startup-settings.js'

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

export async function readPlacementSettings(home: string): Promise<PlacementSettings> {
  try {
    return parsePlacementSettings(JSON.parse(await readFile(join(home, 'placement.json'), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_PLACEMENT_SETTINGS }
    throw new Error('Cannot read placement settings; save Display preferences in the panel to repair placement.json', { cause: error })
  }
}

export async function writePlacementSettings(home: string, patch: unknown): Promise<PlacementSettings> {
  const current = await readPlacementSettings(home).catch(() => ({ ...DEFAULT_PLACEMENT_SETTINGS }))
  const next = parsePlacementSettings(patch, current)
  await writePrivateJson(home, 'placement.json', next)
  return next
}
