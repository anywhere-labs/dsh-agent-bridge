/** Machine-local streaming output optimization preference (`stream.json`). */
import { createJsonStore } from './json-store.js'
import { DEFAULT_STREAM_SETTINGS, type StreamSettings } from './management-contract.js'

export function parseStreamSettings(
  value: unknown,
  base: StreamSettings = DEFAULT_STREAM_SETTINGS,
): StreamSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid stream settings')
  }
  const record = value as Record<string, unknown>
  if (record.optimizeLargeOutput !== undefined && typeof record.optimizeLargeOutput !== 'boolean') {
    throw new Error('Invalid stream settings: optimizeLargeOutput must be a boolean')
  }
  return {
    optimizeLargeOutput: record.optimizeLargeOutput ?? base.optimizeLargeOutput,
  }
}

const streamStore = createJsonStore<StreamSettings>({
  filename: 'stream.json',
  defaults: () => ({ ...DEFAULT_STREAM_SETTINGS }),
  parse: raw => parseStreamSettings(raw),
  repairHint: 'Cannot read stream settings; toggle Streaming optimization in the panel to repair stream.json',
})

export const readStreamSettings = streamStore.read

export async function writeStreamSettings(home: string, patch: unknown): Promise<StreamSettings> {
  return await streamStore.patch(home, patch, parseStreamSettings)
}
