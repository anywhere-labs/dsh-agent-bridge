/** Machine-local panel UI complexity mode (`ui-settings.json`: simple vs. detailed). */
import { createJsonStore } from './json-store.js'
import { DEFAULT_UI_SETTINGS, type UiMode, type UiSettings } from './management-contract.js'

export function parseUiSettings(
  value: unknown,
  base: UiSettings = DEFAULT_UI_SETTINGS,
): UiSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid UI settings')
  }
  const record = value as Record<string, unknown>
  let mode: UiMode = base.mode
  if (record.mode !== undefined) {
    if (record.mode === 'simple' || record.mode === 'detailed') {
      mode = record.mode
    } else if (record.mode === 'developer') {
      // Migrate legacy v1.2 preview key seamlessly to `'detailed'`.
      mode = 'detailed'
    } else {
      throw new Error('Invalid UI settings: mode must be simple or detailed')
    }
  }
  return { mode }
}

const uiStore = createJsonStore<UiSettings>({
  filename: 'ui-settings.json',
  defaults: () => ({ ...DEFAULT_UI_SETTINGS }),
  parse: raw => parseUiSettings(raw),
  repairHint: 'Cannot read UI mode settings; save interface mode in the panel to repair ui-settings.json',
})

export const readUiSettings = uiStore.read

export async function writeUiSettings(home: string, patch: unknown): Promise<UiSettings> {
  return await uiStore.patch(home, patch, parseUiSettings)
}
