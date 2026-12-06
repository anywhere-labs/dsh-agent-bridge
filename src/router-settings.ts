/** Machine-local Router port preference (`router.json`), independent of auto-start settings. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_ROUTER_SETTINGS, type RouterSettings } from './management-contract.js'
import { writePrivateJson } from './startup-settings.js'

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

export async function readRouterSettings(home: string): Promise<RouterSettings> {
  try {
    return parseRouterSettings(JSON.parse(await readFile(join(home, 'router.json'), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_ROUTER_SETTINGS }
    throw new Error('Cannot read router settings; save Listen port in the panel to repair router.json', { cause: error })
  }
}

export async function writeRouterSettings(home: string, value: unknown): Promise<void> {
  await writePrivateJson(home, 'router.json', parseRouterSettings(value))
}
