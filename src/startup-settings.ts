/** Machine-local launch preferences survive Host shutdown; atomic owner-only files. */
import { normalizeCliWebOptions } from './cli-web-options.js'
import { createJsonStore, writePrivateJson } from './json-store.js'
import { DEFAULT_STARTUP, type CliWebStartupOptions, type StartupSettings } from './management-contract.js'

export { writePrivateJson }

export function parseStartup(value: unknown): StartupSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid startup settings')
  const s = value as Record<string, unknown>
  if (typeof s.enabled !== 'boolean' || (s.mode !== 'desktop' && s.mode !== 'cli')
    || typeof s.timeoutSeconds !== 'number' || !Number.isInteger(s.timeoutSeconds) || s.timeoutSeconds < 1 || s.timeoutSeconds > 600
    || typeof s.profile !== 'string' || (s.profile !== '' && !/^[\w-]{1,80}$/u.test(s.profile))) {
    throw new Error('Invalid startup settings: timeout must be 1–600 seconds; profile must be a simple name')
  }
  if (s.mode === 'cli' && (!s.profile || s.profile.toLowerCase() === 'desktop')) throw new Error('Select a CLI Profile; desktop is reserved for the Desktop app')
  if (s.defaultApp !== undefined && (typeof s.defaultApp !== 'string' || !/^[a-f0-9]{24}$/u.test(s.defaultApp))) throw new Error('Invalid default application')
  const applications: NonNullable<StartupSettings['applications']> = {}
  if (s.applications !== undefined) {
    if (!s.applications || typeof s.applications !== 'object' || Array.isArray(s.applications)) throw new Error('Invalid application settings')
    for (const [id, raw] of Object.entries(s.applications)) {
      if (!/^[a-f0-9]{24}$/u.test(id) || !raw || typeof raw !== 'object') throw new Error('Invalid application settings')
      const entry = raw as Record<string, unknown>
      const parsed = parseStartup({ enabled: true, timeoutSeconds: 90, mode: entry.mode, profile: entry.profile })
      if (typeof entry.dshHome !== 'string' || !entry.dshHome) throw new Error('Missing application data directory')
      applications[id] = { mode: parsed.mode, profile: parsed.profile, dshHome: entry.dshHome }
    }
  }
  const cliWeb: Record<string, CliWebStartupOptions> = {}
  if (s.cliWeb !== undefined) {
    if (!s.cliWeb || typeof s.cliWeb !== 'object' || Array.isArray(s.cliWeb)) throw new Error('Invalid CLI web startup options')
    for (const [id, raw] of Object.entries(s.cliWeb)) {
      if (!/^[a-f0-9]{24}$/u.test(id)) throw new Error('Invalid application ID in CLI web startup options')
      const normalized = normalizeCliWebOptions(raw)
      if (normalized) cliWeb[id] = normalized
    }
  }
  return {
    enabled: s.enabled,
    mode: s.mode,
    timeoutSeconds: s.timeoutSeconds,
    profile: s.profile,
    ...(typeof s.defaultApp === 'string' ? { defaultApp: s.defaultApp } : {}),
    ...(s.applications === undefined ? {} : { applications }),
    ...(Object.keys(cliWeb).length > 0 ? { cliWeb } : {}),
  }
}

const startupStore = createJsonStore<StartupSettings>({
  filename: 'startup.json',
  defaults: () => ({ ...DEFAULT_STARTUP }),
  parse: parseStartup,
  repairHint: 'Cannot read ACP startup settings; repair startup.json in the ACP directory',
})

export const readStartup = startupStore.read

export async function writeStartup(home: string, value: unknown): Promise<void> {
  await startupStore.write(home, value)
}
