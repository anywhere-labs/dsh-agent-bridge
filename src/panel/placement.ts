/** Browser store for toggling where Agent Bridge appears outside the Plugins page (sidebar & conversation view). */
import { PLACEMENT_PATH, type PlacementSettings } from '../management-contract.js'

export type { PlacementSettings }

export interface BridgePlacement {
  getSnapshot(): PlacementSettings | undefined
  subscribe(listener: () => void): () => void
  load(): Promise<void>
  clear(): void
  set(change: Partial<PlacementSettings>): Promise<void>
}

function isPlacementSettings(value: unknown): value is PlacementSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.sidebar === 'boolean' && typeof record.conversation === 'boolean'
}

export function createBridgePlacement(): BridgePlacement {
  let snapshot: PlacementSettings | undefined
  let loading: Promise<void> | undefined
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const clear = (): void => {
    if (snapshot === undefined) return
    snapshot = undefined
    notify()
  }

  const publish = (next: PlacementSettings): void => {
    if (snapshot?.sidebar === next.sidebar && snapshot?.conversation === next.conversation) return
    snapshot = next
    notify()
  }

  const load = (): Promise<void> => {
    loading ??= (async () => {
      const response = await fetch(PLACEMENT_PATH, { cache: 'no-store' })
      if (!response.ok) {
        if (response.status === 404) clear()
        throw new Error('placement-unavailable')
      }
      const body: unknown = await response.json()
      if (!isPlacementSettings(body)) throw new Error('placement-unavailable')
      publish(body)
    })().finally(() => { loading = undefined })
    return loading
  }

  const set = async (change: Partial<PlacementSettings>): Promise<void> => {
    const response = await fetch(PLACEMENT_PATH, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(change),
    })
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `HTTP ${response.status}`
      throw new Error(message)
    }
    if (!isPlacementSettings(body)) throw new Error('placement-unavailable')
    publish(body)
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load,
    clear,
    set,
  }
}
