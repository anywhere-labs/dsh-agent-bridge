/** Machine-local Router port preference (`router.json`), independent of auto-start settings. */
import { createJsonStore } from './json-store.js'
import { DEFAULT_ROUTER_SETTINGS, type RouterSettings } from './management-contract.js'

export function validRouterPort(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && (value === 0 || (value >= 1024 && value <= 65535))
}

export function parseRouterSettings(value: unknown): RouterSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid router settings')
  const port = (value as Record<string, unknown>).port
  if (!validRouterPort(port)) {
    throw new Error('Invalid router port: enter 0 for automatic or 1024–65535')
  }
  return { port }
}

const routerStore = createJsonStore<RouterSettings>({
  filename: 'router.json',
  defaults: () => ({ ...DEFAULT_ROUTER_SETTINGS }),
  parse: parseRouterSettings,
  repairHint: 'Cannot read router settings; save Listen port in the panel to repair router.json',
})

export const readRouterSettings = routerStore.read

export async function writeRouterSettings(home: string, value: unknown): Promise<void> {
  await routerStore.write(home, value)
}
