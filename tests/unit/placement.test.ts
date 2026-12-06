import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_PLACEMENT_SETTINGS, PLACEMENT_PATH, type PlacementSettings,
} from '../../src/management-contract.js'
import {
  parsePlacementSettings, readPlacementSettings, writePlacementSettings,
} from '../../src/placement-settings.js'
import { BRIDGE_PANEL_ID, BRIDGE_VIEW_ID, registerBridgeEntrySlots } from '../../src/panel/entry-registry.js'
import { createBridgePlacement } from '../../src/panel/placement.js'

test('placement-settings defaults missing file, merges partial patches, and rejects non-booleans', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-placement-'))
  try {
    assert.deepEqual(await readPlacementSettings(dir), { ...DEFAULT_PLACEMENT_SETTINGS })
    assert.deepEqual(
      parsePlacementSettings({ sidebar: false }, { sidebar: true, conversation: true }),
      { sidebar: false, conversation: true },
    )
    assert.throws(() => parsePlacementSettings({ sidebar: 'yes' }), /sidebar must be a boolean/u)
    assert.throws(() => parsePlacementSettings({ conversation: 1 }), /conversation must be a boolean/u)
    assert.throws(() => parsePlacementSettings(['bad']), /Invalid placement settings/u)

    const saved = await writePlacementSettings(dir, { conversation: false })
    assert.deepEqual(saved, { sidebar: true, conversation: false })
    assert.deepEqual(await readPlacementSettings(dir), { sidebar: true, conversation: false })

    const updated = await writePlacementSettings(dir, { sidebar: false })
    assert.deepEqual(updated, { sidebar: false, conversation: false })

    await writeFile(join(dir, 'placement.json'), '{not-json')
    await assert.rejects(readPlacementSettings(dir), /Cannot read placement settings/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createBridgePlacement loads, publishes updates, and surfaces errors', async t => {
  let calls = 0
  let current: PlacementSettings = { sidebar: true, conversation: true }
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    assert.equal(url, PLACEMENT_PATH)
    calls++
    if (calls === 1) return new Response('unavailable', { status: 503 })
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Partial<PlacementSettings>
      if (body.sidebar === false && body.conversation === false) {
        return Response.json({ error: 'Invalid test failure' }, { status: 400 })
      }
      current = { ...current, ...body }
      return Response.json(current)
    }
    return Response.json(current)
  })

  const placement = createBridgePlacement()
  const notifications: Array<PlacementSettings | undefined> = []
  const off = placement.subscribe(() => { notifications.push(placement.getSnapshot()) })

  await assert.rejects(placement.load(), /placement-unavailable/u)
  assert.equal(placement.getSnapshot(), undefined)

  await placement.load()
  assert.deepEqual(placement.getSnapshot(), { sidebar: true, conversation: true })
  assert.deepEqual(notifications, [{ sidebar: true, conversation: true }])

  await placement.set({ conversation: false })
  assert.deepEqual(placement.getSnapshot(), { sidebar: true, conversation: false })
  assert.deepEqual(notifications.at(-1), { sidebar: true, conversation: false })

  await assert.rejects(placement.set({ sidebar: false, conversation: false }), /Invalid test failure/u)
  off()
})

test('registerBridgeEntries registers main and dynamically toggles sidebar.panellist and conversation.view', async t => {
  let current: PlacementSettings = { sidebar: true, conversation: false }
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') {
      current = { ...current, ...(JSON.parse(String(init.body)) as Partial<PlacementSettings>) }
    }
    return Response.json(current)
  })

  interface Entry {
    slot: string
    options: Record<string, unknown>
    disposed: boolean
  }
  const active: Entry[] = []
  const cleanups: Array<() => void> = []
  const fakeCtx = {
    slots: {
      register: (options: Record<string, unknown>, _component: unknown) => {
        const entry: Entry = { slot: String(options.name), options, disposed: false }
        active.push(entry)
        return () => {
          entry.disposed = true
          const idx = active.indexOf(entry)
          if (idx >= 0) active.splice(idx, 1)
        }
      },
      inject: (_slot: string, fn: () => () => void) => fn(),
    },
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn()
      if (cleanup) cleanups.push(cleanup)
      return cleanup ?? (() => {})
    },
  }

  const placement = createBridgePlacement()
  const Dummy = () => null
  registerBridgeEntrySlots(fakeCtx as never, {
    label: () => 'Agent Bridge',
    placement,
    components: { Glyph: Dummy, Page: Dummy as never, View: Dummy as never },
  })

  assert.equal(active.some(e => e.slot === 'main' && e.options.key === BRIDGE_PANEL_ID), true)
  assert.equal(active.some(e => e.slot === 'sidebar.panellist'), false)
  assert.equal(active.some(e => e.slot === 'conversation.view'), false)

  await placement.load()
  const sidebarEntry = active.find(e => e.slot === 'sidebar.panellist')
  assert.ok(sidebarEntry)
  assert.equal(sidebarEntry.options.id, BRIDGE_PANEL_ID)
  assert.equal(sidebarEntry.options.order, 25)
  assert.equal(active.some(e => e.slot === 'conversation.view'), false)

  await placement.set({ sidebar: false, conversation: true })
  assert.equal(active.some(e => e.slot === 'sidebar.panellist'), false)
  assert.equal(active.some(e => e.slot === 'main' && e.options.key === BRIDGE_PANEL_ID), true)
  const viewEntry = active.find(e => e.slot === 'conversation.view')
  assert.ok(viewEntry)
  assert.equal(viewEntry.options.id, BRIDGE_VIEW_ID)
  assert.equal(viewEntry.options.order, 55)

  for (const cleanup of cleanups) cleanup()
  assert.equal(active.some(e => e.slot === 'sidebar.panellist'), false)
  assert.equal(active.some(e => e.slot === 'conversation.view'), false)
})
